import type { QueryRunner } from 'typeorm';

/*
 * Indizes auf grossen, laufend beschriebenen Tabellen (`payments`,
 * `token_transactions`) entstehen ohne Schreibsperre: `CREATE INDEX
 * CONCURRENTLY`. Das geht nicht in einer Transaktion. Die Migrationen laufen
 * ohne `migrationsTransactionMode` in einer gemeinsamen Transaktion (Modus
 * `all`), in dem TypeORM ein `transaction = false` je Migration ablehnt
 * (ForbiddenTransactionModeOverrideError). Daher wie fuer `ALTER TYPE`:
 * Transaktion abschliessen, Index bauen, neue Transaktion beginnen. Die
 * Aufrufer stehen in einer laufenden Transaktion und bleiben es.
 */

/**
 * `CREATE INDEX CONCURRENTLY IF NOT EXISTS "<name>" <definition>` ausserhalb
 * der Transaktion. Ein abgebrochener Aufbau hinterlaesst einen ungueltigen
 * Index (INVALID); den entfernt ein neuer Lauf vorher.
 */
export async function createIndexConcurrently(
  queryRunner: QueryRunner,
  name: string,
  definition: string,
): Promise<void> {
  await queryRunner.commitTransaction();
  const invalid = (await queryRunner.query(
    `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = $1 AND NOT i.indisvalid`,
    [name],
  )) as unknown[];
  if (invalid.length > 0) {
    await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
  }
  await queryRunner.query(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ${definition}`,
  );
  await queryRunner.startTransaction();
}

/** `DROP INDEX CONCURRENTLY IF EXISTS` ausserhalb der Transaktion. */
export async function dropIndexConcurrently(
  queryRunner: QueryRunner,
  name: string,
): Promise<void> {
  await queryRunner.commitTransaction();
  await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
  await queryRunner.startTransaction();
}
