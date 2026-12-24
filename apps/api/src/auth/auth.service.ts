import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import {
  LOGIN_LOCK_MINUTES,
  LOGIN_MAX_FAILED_ATTEMPTS,
  SESSION_IDLE_MINUTES,
  SESSION_MAX_HOURS,
} from '@sistema-dental/contracts';
import { DataSource, EntityManager } from 'typeorm';
import { AuditService, RequestContext } from '../audit/audit.service';
import { DentistUser } from '../users/dentist-user.entity';
import { AuthSession } from './auth-session.entity';
import type { AuthContext } from './auth.types';
import { dummyPasswordHash, hashPassword, verifyPassword } from './passwords';
import { buildToken, hashSecret, newSecret, parseToken, secretMatches } from './session-token';

const MINUTE = 60_000;
/** Cada cuánto se actualiza last_activity_at como máximo (evita una escritura por petición). */
const ACTIVITY_WRITE_INTERVAL_MS = MINUTE;
/** Días que se guardan las sesiones vencidas o cerradas antes de borrarlas. */
export const SESSION_RETENTION_DAYS = 30;

/** Límite por origen del login (R-1): fallos en la ventana que bloquean ese origen. */
export const LOGIN_ORIGIN_MAX_FAILURES = 10;
export const LOGIN_ORIGIN_WINDOW_MINUTES = 15;
const LOGIN_ORIGIN_RETENTION_HOURS = 24;
/**
 * Fallos sobre un mismo usuario, sumando todos los orígenes, que lo bloquean para los orígenes no
 * conocidos. El bloqueo de 5 es por usuario y origen (AUD-12); este frena a quien reparte los
 * intentos entre muchas IP: hacen falta 20 conexiones distintas para alcanzarlo.
 */
export const LOGIN_ACCOUNT_MAX_FAILURES = 100;
/** Días que un origen con login exitoso no queda sujeto al bloqueo de la cuenta. */
export const KNOWN_ORIGIN_DAYS = 30;

export const ORIGIN_BLOCKED = `Demasiados intentos desde esta conexión. Intente nuevamente en ${LOGIN_ORIGIN_WINDOW_MINUTES} minutos.`;
export const INVALID_CREDENTIALS = 'Usuario o contraseña incorrectos.';
export const ACCOUNT_LOCKED = `Cuenta bloqueada por ${LOGIN_MAX_FAILED_ATTEMPTS} intentos fallidos. Intente nuevamente en ${LOGIN_LOCK_MINUTES} minutos.`;
export const WRONG_CURRENT_PASSWORD = 'La contraseña actual no es correcta.';
export const SESSION_INVALID = 'Sesión no válida o vencida. Inicie sesión nuevamente.';

export interface LoginResult {
  token: string;
  user: DentistUser;
}

/** Login, sesiones y cambio de contraseña del dentista (RF-13, TASK-101). */
@Injectable()
export class AuthService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  private now(): Date {
    return new Date();
  }

  async login(username: string, password: string, ctx: RequestContext): Promise<LoginResult> {
    // Los fallos se confirman en la BD (intentos, bloqueo, auditoría) y el error se lanza
    // DESPUÉS de la transacción; si se lanzara dentro, el rollback borraría el conteo.
    const outcome = await this.loginTransaction(username, password, ctx);
    if (outcome.kind === 'invalid') {
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    if (outcome.kind === 'locked') {
      throw new HttpException(ACCOUNT_LOCKED, HttpStatus.TOO_MANY_REQUESTS);
    }
    if (outcome.kind === 'origin_blocked') {
      throw new HttpException(ORIGIN_BLOCKED, HttpStatus.TOO_MANY_REQUESTS);
    }
    return outcome.result;
  }

  /**
   * Login con tres defensas (R-1 de la revisión F7; AUD-10 y AUD-12 de la auditoría 2026-12-22):
   * - Límite por origen (hash de la IP): LOGIN_ORIGIN_MAX_FAILURES fallos en
   *   LOGIN_ORIGIN_WINDOW_MINUTES bloquean ese origen, sea cual sea la cuenta.
   * - Bloqueo del usuario en ese origen (RF-13: 5 fallos → 15 min). Un tercero solo se bloquea a
   *   sí mismo. Cuenta igual si el usuario no existe: la respuesta no lo revela.
   * - Tope del usuario entre todos los orígenes (LOGIN_ACCOUNT_MAX_FAILURES).
   * Los dos últimos, y el bloqueo de la cuenta por el cambio de contraseña, NO se aplican desde un
   * origen en el que el dentista inició sesión en los últimos KNOWN_ORIGIN_DAYS días.
   */
  private loginTransaction(
    username: string,
    password: string,
    ctx: RequestContext,
  ): Promise<
    | { kind: 'ok'; result: LoginResult }
    | { kind: 'invalid' }
    | { kind: 'locked' }
    | { kind: 'origin_blocked' }
  > {
    return this.dataSource.transaction(async (manager) => {
      const origin = this.audit.originHash(ctx.ip);
      const account = this.accountHash(username);
      // Candado por origen: varios intentos simultáneos no se saltan el límite.
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`login:${origin}`]);
      const [recent] = await manager.query<{ failures: string }[]>(
        `SELECT count(*) AS failures FROM login_origin_failure
          WHERE origin_hash = $1 AND attempted_at >= now() - make_interval(mins => $2::int)`,
        [origin, LOGIN_ORIGIN_WINDOW_MINUTES],
      );
      if (Number(recent?.failures ?? 0) >= LOGIN_ORIGIN_MAX_FAILURES) {
        return { kind: 'origin_blocked' as const };
      }
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`login:${account}`]);
      const failures = await this.accountFailures(manager, account, origin);

      const user = await manager
        .getRepository(DentistUser)
        .createQueryBuilder('u')
        .addSelect('u.passwordHash')
        .where('lower(u.username) = lower(:username)', { username })
        .setLock('pessimistic_write')
        .getOne();

      const now = this.now();
      const accountLocked = Boolean(user?.active && user.lockedUntil && user.lockedUntil > now);
      const known = await manager.query<unknown[]>(
        `SELECT 1 FROM dentist_known_origin
          WHERE user_id = $1::uuid AND origin_hash = $2
            AND last_success_at >= now() - make_interval(days => $3::int)`,
        [user?.active ? user.id : null, origin, KNOWN_ORIGIN_DAYS],
      );
      if (
        known.length === 0 &&
        (accountLocked || failures.locksOrigin || failures.everywhere >= LOGIN_ACCOUNT_MAX_FAILURES)
      ) {
        await this.audit.record(
          {
            actorKind: 'anonymous',
            entityType: 'dentist_user',
            entityId: user?.active ? user.id : null,
            action: 'login_blocked',
          },
          ctx,
          manager,
        );
        return { kind: 'locked' as const };
      }

      if (!user || !user.active) {
        await verifyPassword(await dummyPasswordHash(), password);
        await this.registerOriginFailure(manager, origin, account, ctx);
        await this.audit.record(
          { actorKind: 'anonymous', entityType: 'dentist_user', action: 'login_failed' },
          ctx,
          manager,
        );
        return { kind: 'invalid' as const };
      }

      if (!(await verifyPassword(user.passwordHash, password))) {
        await this.registerOriginFailure(manager, origin, account, ctx);
        const attempts = failures.recentHere + 1;
        const locks = known.length === 0 && attempts >= LOGIN_MAX_FAILED_ATTEMPTS;
        await this.audit.record(
          {
            actorKind: 'anonymous',
            entityType: 'dentist_user',
            entityId: user.id,
            action: locks ? 'account_locked' : 'login_failed',
            after: { failedAttempts: attempts },
          },
          ctx,
          manager,
        );
        // El error no distingue usuario inexistente de contraseña incorrecta.
        return { kind: 'invalid' as const };
      }

      // Si la cuenta sigue bloqueada para otros orígenes, el éxito desde un origen conocido no
      // la desbloquea (un atacante no gana intentos porque el dentista entró).
      await manager.update(DentistUser, user.id, {
        failedAttempts: 0,
        lockedUntil: accountLocked ? user.lockedUntil : null,
      });
      await this.forgetAccountFailures(manager, account, origin);
      await manager.query(
        `INSERT INTO dentist_known_origin (user_id, origin_hash) VALUES ($1, $2)
         ON CONFLICT (user_id, origin_hash) DO UPDATE SET last_success_at = now()`,
        [user.id, origin],
      );
      // F7 · API4: sin limpieza la tabla de sesiones solo crece. Se borran las vencidas o
      // cerradas hace más de SESSION_RETENTION_DAYS (la auditoría conserva los eventos).
      await manager.query(
        `DELETE FROM auth_session
          WHERE expires_at < now() - make_interval(days => $1::int)
             OR revoked_at < now() - make_interval(days => $1::int)`,
        [SESSION_RETENTION_DAYS],
      );
      const secret = newSecret();
      const session = await manager.getRepository(AuthSession).save({
        userId: user.id,
        secretHash: hashSecret(secret),
        lastActivityAt: now,
        expiresAt: new Date(now.getTime() + SESSION_MAX_HOURS * 60 * MINUTE),
        revokedAt: null,
      });
      await this.audit.record(
        {
          actorKind: 'dentist',
          actorUserId: user.id,
          entityType: 'auth_session',
          entityId: session.id,
          action: 'login_succeeded',
        },
        ctx,
        manager,
      );
      return { kind: 'ok' as const, result: { token: buildToken(session.id, secret), user } };
    });
  }

  /** Hash del usuario escrito, exista o no, con la misma comparación sin mayúsculas del login. */
  private accountHash(username: string): string {
    return this.audit.hashValue(`usuario:${username.toLowerCase()}`);
  }

  /**
   * Fallos sobre un usuario. `locksOrigin`: hubo LOGIN_MAX_FAILED_ATTEMPTS desde este origen y el
   * último fue hace menos de LOGIN_LOCK_MINUTES (los intentos bloqueados no se registran, así que
   * el bloqueo dura completo y no se alarga).
   */
  private async accountFailures(
    manager: EntityManager,
    account: string,
    origin: string,
  ): Promise<{ locksOrigin: boolean; recentHere: number; everywhere: number }> {
    const [row] = await manager.query<{ streak: string; recent: string; everywhere: string }[]>(
      `WITH here AS (
         SELECT attempted_at, max(attempted_at) OVER () AS last FROM login_origin_failure
          WHERE account_hash = $1 AND origin_hash = $2
       )
       SELECT (SELECT count(*) FROM here
                WHERE last >= now() - make_interval(mins => $3::int)
                  AND attempted_at >= last - make_interval(mins => $3::int)) AS streak,
              (SELECT count(*) FROM here
                WHERE attempted_at >= now() - make_interval(mins => $3::int)) AS recent,
              (SELECT count(*) FROM login_origin_failure
                WHERE account_hash = $1
                  AND attempted_at >= now() - make_interval(mins => $3::int)) AS everywhere`,
      [account, origin, LOGIN_LOCK_MINUTES],
    );
    return {
      locksOrigin: Number(row?.streak ?? 0) >= LOGIN_MAX_FAILED_ATTEMPTS,
      recentHere: Number(row?.recent ?? 0),
      everywhere: Number(row?.everywhere ?? 0),
    };
  }

  /** Al acertar, reinicia la cuenta de fallos de este usuario aquí; el límite por origen sigue. */
  private async forgetAccountFailures(
    manager: EntityManager,
    account: string,
    origin: string,
  ): Promise<void> {
    await manager.query(
      `UPDATE login_origin_failure SET account_hash = NULL
        WHERE account_hash = $1 AND origin_hash = $2`,
      [account, origin],
    );
  }

  /** Registra un login fallido del origen; al llegar al límite lo audita una vez. */
  private async registerOriginFailure(
    manager: EntityManager,
    origin: string,
    account: string,
    ctx: RequestContext,
  ): Promise<void> {
    await manager.query(
      `DELETE FROM login_origin_failure
        WHERE attempted_at < now() - make_interval(hours => $1::int)`,
      [LOGIN_ORIGIN_RETENTION_HOURS],
    );
    await manager.query(
      'INSERT INTO login_origin_failure (origin_hash, account_hash) VALUES ($1, $2)',
      [origin, account],
    );
    const [recent] = await manager.query<{ failures: string }[]>(
      `SELECT count(*) AS failures FROM login_origin_failure
        WHERE origin_hash = $1 AND attempted_at >= now() - make_interval(mins => $2::int)`,
      [origin, LOGIN_ORIGIN_WINDOW_MINUTES],
    );
    if (Number(recent?.failures ?? 0) === LOGIN_ORIGIN_MAX_FAILURES) {
      await this.audit.record(
        { actorKind: 'anonymous', entityType: 'login_origin', action: 'login_origin_blocked' },
        ctx,
        manager,
      );
    }
  }

  /** Valida el token de la cookie; cierra la sesión si venció por tiempo o inactividad. */
  async authenticate(token: unknown, ctx: RequestContext): Promise<AuthContext> {
    const parsed = parseToken(token);
    if (!parsed) {
      throw new UnauthorizedException(SESSION_INVALID);
    }
    const sessions = this.dataSource.getRepository(AuthSession);
    const session = await sessions.findOneBy({ id: parsed.sessionId });
    if (!session || session.revokedAt || !secretMatches(parsed.secret, session.secretHash)) {
      throw new UnauthorizedException(SESSION_INVALID);
    }

    const now = this.now();
    const idleLimit = new Date(now.getTime() - SESSION_IDLE_MINUTES * MINUTE);
    if (session.expiresAt <= now || session.lastActivityAt <= idleLimit) {
      await sessions.update(session.id, { revokedAt: now });
      await this.audit.record(
        {
          actorKind: 'system',
          actorUserId: session.userId,
          entityType: 'auth_session',
          entityId: session.id,
          action: session.expiresAt <= now ? 'session_expired' : 'session_idle_timeout',
        },
        ctx,
      );
      throw new UnauthorizedException(SESSION_INVALID);
    }

    const user = await this.dataSource.getRepository(DentistUser).findOneBy({ id: session.userId });
    if (!user || !user.active) {
      throw new UnauthorizedException(SESSION_INVALID);
    }

    if (now.getTime() - session.lastActivityAt.getTime() >= ACTIVITY_WRITE_INTERVAL_MS) {
      await sessions.update(session.id, { lastActivityAt: now });
    }
    return { sessionId: session.id, user };
  }

  async logout(auth: AuthContext, ctx: RequestContext): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await manager.update(AuthSession, auth.sessionId, { revokedAt: this.now() });
      await this.audit.record(
        {
          actorKind: 'dentist',
          actorUserId: auth.user.id,
          entityType: 'auth_session',
          entityId: auth.sessionId,
          action: 'logout',
        },
        ctx,
        manager,
      );
    });
  }

  /**
   * Cambia la contraseña, cierra las demás sesiones del dentista y olvida sus otras conexiones.
   *
   * Verificar la contraseña actual es otro camino para adivinarla (F7 · API2): comparte el
   * contador del login en ese origen. Al llegar al tope se bloquea la cuenta y se cierran TODAS
   * las sesiones, incluida la que intenta (quien la robó no sigue adentro). Como en el login,
   * el error se lanza después de confirmar la transacción para no deshacer el conteo.
   */
  async changePassword(
    auth: AuthContext,
    currentPassword: string,
    newPassword: string,
    ctx: RequestContext,
  ): Promise<void> {
    if (currentPassword === newPassword) {
      throw new BadRequestException('La nueva contraseña debe ser distinta de la actual.');
    }
    const outcome = await this.changePasswordTransaction(auth, currentPassword, newPassword, ctx);
    if (outcome === 'invalid') {
      throw new BadRequestException(WRONG_CURRENT_PASSWORD);
    }
    if (outcome === 'locked') {
      throw new HttpException(ACCOUNT_LOCKED, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private changePasswordTransaction(
    auth: AuthContext,
    currentPassword: string,
    newPassword: string,
    ctx: RequestContext,
  ): Promise<'ok' | 'invalid' | 'locked'> {
    return this.dataSource.transaction(async (manager) => {
      const user = await manager
        .getRepository(DentistUser)
        .createQueryBuilder('u')
        .addSelect('u.passwordHash')
        .where('u.id = :id', { id: auth.user.id })
        .setLock('pessimistic_write')
        .getOneOrFail();

      const now = this.now();
      if (user.lockedUntil && user.lockedUntil > now) {
        return 'locked' as const;
      }
      const origin = this.audit.originHash(ctx.ip);
      const account = this.accountHash(user.username);

      if (!(await verifyPassword(user.passwordHash, currentPassword))) {
        const { recentHere } = await this.accountFailures(manager, account, origin);
        const attempts = user.failedAttempts + recentHere + 1;
        const locks = attempts >= LOGIN_MAX_FAILED_ATTEMPTS;
        await manager.update(DentistUser, user.id, {
          failedAttempts: locks ? 0 : user.failedAttempts + 1,
          lockedUntil: locks ? new Date(now.getTime() + LOGIN_LOCK_MINUTES * MINUTE) : null,
        });
        if (locks) {
          // Probable sesión robada: el bloqueo vale en todas partes, también en orígenes conocidos.
          await manager.query('DELETE FROM dentist_known_origin WHERE user_id = $1', [user.id]);
          await manager
            .createQueryBuilder()
            .update(AuthSession)
            .set({ revokedAt: now })
            .where('user_id = :userId AND revoked_at IS NULL', { userId: user.id })
            .execute();
        }
        await this.audit.record(
          {
            actorKind: 'dentist',
            actorUserId: user.id,
            entityType: 'dentist_user',
            entityId: user.id,
            action: locks ? 'account_locked' : 'password_change_failed',
            after: { failedAttempts: attempts },
          },
          ctx,
          manager,
        );
        return locks ? ('locked' as const) : ('invalid' as const);
      }

      await manager.update(DentistUser, user.id, {
        passwordHash: await hashPassword(newPassword),
        mustChangePassword: false,
        failedAttempts: 0,
        lockedUntil: null,
      });
      await this.forgetAccountFailures(manager, account, origin);
      // Quien entró con la contraseña anterior pierde la confianza de su conexión (AUD-11).
      await manager.query(
        'DELETE FROM dentist_known_origin WHERE user_id = $1 AND origin_hash <> $2',
        [user.id, origin],
      );
      await manager
        .createQueryBuilder()
        .update(AuthSession)
        .set({ revokedAt: this.now() })
        .where('user_id = :userId AND id <> :sessionId AND revoked_at IS NULL', {
          userId: user.id,
          sessionId: auth.sessionId,
        })
        .execute();
      await this.audit.record(
        {
          actorKind: 'dentist',
          actorUserId: user.id,
          entityType: 'dentist_user',
          entityId: user.id,
          action: 'password_changed',
        },
        ctx,
        manager,
      );
      return 'ok' as const;
    });
  }
}
