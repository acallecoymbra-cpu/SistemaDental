import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Límites por cuenta y por nombre buscado (auditoría 2026-12-22). Solo hashes (HMAC):
 * - `login_origin_failure.account_hash`: usuario escrito, exista o no. El bloqueo de 5 fallos se
 *   cuenta por usuario y origen (AUD-12) e igual para usuarios inexistentes (AUD-10).
 * - `public_lookup_attempt.name_hash`: nombre buscado, para frenar a quien prueba celulares
 *   cambiando de IP (AUD-03).
 */
export class AddAttemptScopes1766300000000 implements MigrationInterface {
  name = 'AddAttemptScopes1766300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE login_origin_failure ADD COLUMN account_hash varchar(64) NULL',
    );
    await queryRunner.query(
      'CREATE INDEX login_origin_failure_account_idx ON login_origin_failure (account_hash, attempted_at)',
    );
    await queryRunner.query(
      'ALTER TABLE public_lookup_attempt ADD COLUMN name_hash varchar(64) NULL',
    );
    await queryRunner.query(
      'CREATE INDEX public_lookup_attempt_name_idx ON public_lookup_attempt (name_hash, attempted_at)',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Los índices se borran con su columna.
    await queryRunner.query('ALTER TABLE public_lookup_attempt DROP COLUMN name_hash');
    await queryRunner.query('ALTER TABLE login_origin_failure DROP COLUMN account_hash');
  }
}
