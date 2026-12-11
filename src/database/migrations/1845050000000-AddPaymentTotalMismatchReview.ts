import { MigrationInterface, QueryRunner } from 'typeorm';

const INDEX = 'IDX_payments_provider_transaction_id';

/**
 * Vom Server genannter Zahlbetrag (Design §3): passt der Betrag einer schon
 * belasteten Karte nicht zum Zahlbetrag, wird gebucht wie belastet und zur
 * Pruefung markiert.
 *
 * - `admin_action` bekommt `payment_total_mismatch` (System-Eintrag im
 *   Protokoll der Organisation) und `payment_review_resolved` (Pruefung
 *   erledigt).
 * - `orders.metadata` (jsonb, Standard `{}`) traegt `reviewRequired`.
 * - Index auf `payments.provider_transaction_id` (nur Zeilen mit ID): die
 *   Sammelzahlung sucht eine Transaktions-ID von Karte/SumUp in der ganzen
 *   Organisation, damit dieselbe Belastung nie zweimal gebucht wird. Nicht
 *   eindeutig: eine Sammelzahlung schreibt die ID an jede ihrer Zahlungen
 *   (eindeutig ist `payment_transactions`, 1845060000000).
 *
 * Der Index entsteht mit `CREATE INDEX CONCURRENTLY`, damit laufende Kassen
 * waehrend des Deploys weiter buchen koennen (ein normales `CREATE INDEX`
 * sperrt `payments` fuer Schreibzugriffe, Finding 6 im Review von #224).
 * CONCURRENTLY geht nicht in einer Transaktion. Die Migrationen laufen
 * ohne `migrationsTransactionMode` in einer gemeinsamen Transaktion (Modus
 * `all`), in dem TypeORM ein `transaction = false` je Migration ablehnt
 * (ForbiddenTransactionModeOverrideError) — daher wie fuer `ALTER TYPE`:
 * Transaktion abschliessen, Index bauen, neue Transaktion beginnen. Ein
 * abgebrochener Aufbau hinterlaesst einen ungueltigen Index; den entfernt
 * ein neuer Lauf vorher.
 *
 * `down` entfernt Spalte und Index (ebenfalls CONCURRENTLY): Enum-Werte
 * lassen sich in PostgreSQL nicht entfernen.
 */
export class AddPaymentTotalMismatchReview1845050000000 implements MigrationInterface {
  name = 'AddPaymentTotalMismatchReview1845050000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ALTER TYPE ADD VALUE und CREATE INDEX CONCURRENTLY laufen nicht in
    // einer Transaktion.
    await queryRunner.commitTransaction();
    for (const value of ['payment_total_mismatch', 'payment_review_resolved']) {
      await queryRunner.query(
        `ALTER TYPE "admin_action" ADD VALUE IF NOT EXISTS '${value}'`,
      );
    }
    const invalid = (await queryRunner.query(
      `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relname = $1 AND NOT i.indisvalid`,
      [INDEX],
    )) as unknown[];
    if (invalid.length > 0) {
      await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX}"`);
    }
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${INDEX}" ON payments (provider_transaction_id) WHERE provider_transaction_id IS NOT NULL`,
    );
    await queryRunner.startTransaction();
    await queryRunner.query(
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.commitTransaction();
    await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX}"`);
    await queryRunner.startTransaction();
    await queryRunner.query(
      `ALTER TABLE orders DROP COLUMN IF EXISTS metadata`,
    );
  }
}
