import { MigrationInterface, QueryRunner } from 'typeorm';
import {
  createIndexConcurrently,
  dropIndexConcurrently,
} from '../concurrent-index';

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
 * - Index auf `TRIM(payments.provider_transaction_id)` (nur Zeilen mit
 *   ID): eine Transaktions-ID von Karte/SumUp wird in der ganzen
 *   Organisation gesucht, ohne Leerzeichen am Rand (aeltere Zeilen und die
 *   Verwaltung speichern sie ungekuerzt), damit dieselbe Belastung nie
 *   zweimal gebucht wird. Nicht eindeutig: eine Sammelzahlung schreibt die
 *   ID an jede ihrer Zahlungen (eindeutig ist `payment_transactions`,
 *   1845060000000).
 *
 * Der Index entsteht mit `CREATE INDEX CONCURRENTLY` ausserhalb der
 * Transaktion (`concurrent-index.ts`): ein normales `CREATE INDEX` sperrt
 * `payments` fuer Schreibzugriffe, laufende Kassen koennten waehrend des
 * Deploys nicht buchen.
 *
 * `down` entfernt Spalte und Index (ebenfalls CONCURRENTLY): Enum-Werte
 * lassen sich in PostgreSQL nicht entfernen.
 */
export class AddPaymentTotalMismatchReview1845050000000 implements MigrationInterface {
  name = 'AddPaymentTotalMismatchReview1845050000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ALTER TYPE ADD VALUE laeuft nicht in einer Transaktion.
    await queryRunner.commitTransaction();
    for (const value of ['payment_total_mismatch', 'payment_review_resolved']) {
      await queryRunner.query(
        `ALTER TYPE "admin_action" ADD VALUE IF NOT EXISTS '${value}'`,
      );
    }
    await queryRunner.startTransaction();
    await createIndexConcurrently(
      queryRunner,
      INDEX,
      `ON payments ((TRIM(provider_transaction_id))) WHERE provider_transaction_id IS NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await dropIndexConcurrently(queryRunner, INDEX);
    await queryRunner.query(
      `ALTER TABLE orders DROP COLUMN IF EXISTS metadata`,
    );
  }
}
