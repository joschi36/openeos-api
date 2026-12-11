import { MigrationInterface, QueryRunner } from 'typeorm';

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
 *   Organisation, damit dieselbe Belastung nie zweimal gebucht wird.
 *
 * `down` entfernt Spalte und Index: Enum-Werte lassen sich in PostgreSQL
 * nicht entfernen.
 */
export class AddPaymentTotalMismatchReview1845050000000 implements MigrationInterface {
  name = 'AddPaymentTotalMismatchReview1845050000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ALTER TYPE ADD VALUE cannot run inside a transaction in PostgreSQL
    await queryRunner.commitTransaction();
    for (const value of ['payment_total_mismatch', 'payment_review_resolved']) {
      await queryRunner.query(
        `ALTER TYPE "admin_action" ADD VALUE IF NOT EXISTS '${value}'`,
      );
    }
    await queryRunner.startTransaction();
    await queryRunner.query(
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_payments_provider_transaction_id" ON payments (provider_transaction_id) WHERE provider_transaction_id IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_payments_provider_transaction_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE orders DROP COLUMN IF EXISTS metadata`,
    );
  }
}
