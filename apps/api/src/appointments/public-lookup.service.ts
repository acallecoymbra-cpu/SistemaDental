import { HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import {
  LOOKUP_BLOCK_MINUTES,
  LOOKUP_MAX_FAILURES,
  LOOKUP_WINDOW_MINUTES,
  firstWordKey,
  nameKey,
  type AppointmentStatus,
  type PublicAppointmentSummary,
  type PublicLookupRequest,
} from '@sistema-dental/contracts';
import { DataSource, EntityManager } from 'typeorm';
import { AuditService, RequestContext } from '../audit/audit.service';
import { lookupKeyOf, lookupParams, patientLookupSql } from '../patients/patient-lookup';

/** Un solo mensaje para «no existe», «datos mal escritos» y «sin consultas»: no revela nada. */
const NOT_FOUND = 'No encontramos consultas con esos datos. Revisa tu nombre y tu celular.';
export const BLOCKED = `Demasiados intentos. Espera ${LOOKUP_BLOCK_MINUTES} minutos o escríbenos por WhatsApp.`;
const RESULT_LIMIT = 50;
const RETENTION_HOURS = 24;

/**
 * Tope por nombre buscado, desde cualquier origen (AUD-03): frena a quien prueba celulares de una
 * persona cambiando de IP. Es alto a propósito: nadie se equivoca tantas veces de buena fe.
 */
export const LOOKUP_NAME_MAX_FAILURES = 30;
export const LOOKUP_NAME_WINDOW_MINUTES = 60;

/** Quién intenta (hash del origen) y a quién busca (hash del nombre, si se pudo leer). */
export interface AttemptScope {
  origin: string;
  name: string | null;
}

interface Row {
  starts_at: Date;
  ends_at: Date;
  treatment_name: string;
  status: AppointmentStatus;
  deposit_cents: string;
  has_proof: boolean;
}

/**
 * «Mis consultas» (T-09, CU-03, V-27). Sin cuenta: se identifica con primer nombre + primer
 * apellido + celular con su país (el de la persona o, si es menor, el de su apoderado). Muestra solo lo mínimo de cada consulta.
 *
 * Protección contra adivinar datos: 5 intentos sin resultado en 10 minutos desde el mismo
 * origen bloquean 15 minutos. El origen se guarda como hash. Mientras dura el bloqueo no se
 * consulta nada ni se extiende. Todo corre bajo un candado por origen para que varios
 * intentos simultáneos no se salten el límite. Además hay un tope por nombre buscado, sea cual
 * sea el origen (`LOOKUP_NAME_MAX_FAILURES`).
 */
@Injectable()
export class PublicLookupService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  async lookup(
    input: PublicLookupRequest,
    ctx: RequestContext,
  ): Promise<PublicAppointmentSummary[]> {
    const scope = this.scopeOf(this.originOf(ctx), input.firstName, input.firstSurname);
    // Se decide dentro de la transacción, pero el error se lanza DESPUÉS de confirmarla: si se
    // lanzara adentro, se desharía el registro del intento fallido y el límite nunca se alcanzaría.
    const outcome = await this.dataSource.transaction(
      async (manager): Promise<'blocked' | 'not_found' | PublicAppointmentSummary[]> => {
        if (await this.lockAndCheckBlocked(manager, scope)) {
          return 'blocked';
        }

        const rows = await this.find(manager, input);
        if (rows.length > 0) {
          await this.registerAttempt(manager, scope, true);
          return rows.map(toSummary);
        }
        await this.registerFailure(manager, scope, ctx);
        return 'not_found';
      },
    );
    if (outcome === 'blocked') {
      throw new HttpException(BLOCKED, HttpStatus.TOO_MANY_REQUESTS);
    }
    if (outcome === 'not_found') {
      throw new NotFoundException(NOT_FOUND);
    }
    return outcome;
  }

  /** Origen del intento (hash de la IP o de su bloque IPv6). Lo comparten «Mis consultas» y la reserva de quien vuelve. */
  originOf(ctx: RequestContext): string {
    return this.audit.originHash(ctx.ip);
  }

  /** Origen de una reserva por WhatsApp (V-36): hash del número que escribe, que Meta autentica. */
  originOfWhatsapp(dialCode: string, phone: string): string {
    return this.audit.hashValue(`whatsapp:${dialCode}${phone}`);
  }

  /** Suma al origen el nombre buscado: primer nombre + primer apellido, sin tildes ni mayúsculas. */
  scopeOf(origin: string, names: string, firstSurname: string): AttemptScope {
    const first = firstWordKey(names);
    const surname = nameKey(firstSurname);
    return {
      origin,
      name: first && surname ? this.audit.hashValue(`nombre:${first}|${surname}`) : null,
    };
  }

  /**
   * Toma los candados del origen y del nombre hasta el final de la transacción `manager` y dice
   * si alguno está bloqueado. Lo usa también la reserva «ya estoy registrado» (RF-09 compartido).
   */
  async lockAndCheckBlocked(manager: EntityManager, scope: AttemptScope): Promise<boolean> {
    // Siempre en este orden (origen y luego nombre) para que dos peticiones no se esperen entre sí.
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [scope.origin]);
    if (scope.name) {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [scope.name]);
    }
    const [blocked] = await manager.query<{ until: Date | null }[]>(
      `SELECT max(blocked_until) AS until FROM public_lookup_attempt
        WHERE origin_hash = $1 AND blocked_until > now()`,
      [scope.origin],
    );
    return (
      Boolean(blocked?.until) ||
      (await this.nameFailures(manager, scope)) >= LOOKUP_NAME_MAX_FAILURES
    );
  }

  private async nameFailures(manager: EntityManager, scope: AttemptScope): Promise<number> {
    if (!scope.name) {
      return 0;
    }
    const [recent] = await manager.query<{ failures: string }[]>(
      `SELECT count(*) AS failures FROM public_lookup_attempt
        WHERE name_hash = $1 AND successful = false
          AND attempted_at >= now() - make_interval(mins => $2::int)`,
      [scope.name, LOOKUP_NAME_WINDOW_MINUTES],
    );
    return Number(recent?.failures ?? 0);
  }

  /** Regla de V-27 (`patient-lookup.ts`). Datos que no sirven para buscar = sin resultados. */
  private async find(manager: EntityManager, input: PublicLookupRequest): Promise<Row[]> {
    const key = lookupKeyOf(input);
    if (!key) {
      return [];
    }
    return manager.query<Row[]>(
      `SELECT a.starts_at, a.ends_at, a.status, a.deposit_cents, t.name AS treatment_name,
              EXISTS (SELECT 1 FROM payment_proof pp WHERE pp.appointment_id = a.id) AS has_proof
         FROM appointment a
         JOIN patient p ON p.id = a.patient_id
         JOIN treatment t ON t.id = a.treatment_id
        WHERE ${patientLookupSql('p', 1)}
        ORDER BY a.starts_at DESC
        LIMIT ${RESULT_LIMIT}`,
      lookupParams(key),
    );
  }

  private async registerAttempt(
    manager: EntityManager,
    scope: AttemptScope,
    successful: boolean,
    blockedUntilNow = false,
  ): Promise<void> {
    await manager.query(
      `DELETE FROM public_lookup_attempt
        WHERE attempted_at < now() - make_interval(hours => $1::int)`,
      [RETENTION_HOURS],
    );
    await manager.query(
      `INSERT INTO public_lookup_attempt (origin_hash, name_hash, successful, blocked_until)
       VALUES ($1, $2, $3, CASE WHEN $4::boolean
                                THEN now() + make_interval(mins => $5::int) END)`,
      [scope.origin, scope.name, successful, blockedUntilNow, LOOKUP_BLOCK_MINUTES],
    );
  }

  /** Registra un intento fallido y, si llega al límite, bloquea el origen (y lo audita). */
  async registerFailure(
    manager: EntityManager,
    scope: AttemptScope,
    ctx: RequestContext,
  ): Promise<void> {
    const [recent] = await manager.query<{ failures: string }[]>(
      `SELECT count(*) AS failures FROM public_lookup_attempt
        WHERE origin_hash = $1 AND successful = false
          AND attempted_at >= now() - make_interval(mins => $2::int)`,
      [scope.origin, LOOKUP_WINDOW_MINUTES],
    );
    // Con este intento ya suman los fallos de la ventana.
    const reachesLimit = Number(recent?.failures ?? 0) + 1 >= LOOKUP_MAX_FAILURES;
    await this.registerAttempt(manager, scope, false, reachesLimit);
    const nameReachesLimit = (await this.nameFailures(manager, scope)) === LOOKUP_NAME_MAX_FAILURES;
    if (reachesLimit || nameReachesLimit) {
      await this.audit.record(
        {
          actorKind: 'anonymous',
          entityType: 'public_lookup',
          action: 'public_lookup_blocked',
        },
        ctx,
        manager,
      );
    }
  }
}

function toSummary(row: Row): PublicAppointmentSummary {
  return {
    startsAt: new Date(row.starts_at).toISOString(),
    endsAt: new Date(row.ends_at).toISOString(),
    treatmentName: row.treatment_name,
    status: row.status,
    depositCents: Number(row.deposit_cents),
    paymentReceived: row.has_proof,
  };
}
