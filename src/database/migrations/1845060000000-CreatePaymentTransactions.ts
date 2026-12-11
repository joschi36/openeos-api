import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Eine Transaktions-ID einer Karten-/SumUp-Zahlung ist genau eine
 * Belastung und wird je Organisation nur einmal gebucht (Design §3,
 * Finding 5 im Review von #224). Auf `payments` laesst sich das nicht
 * eindeutig machen: dort gibt es keine `organization_id`, und eine
 * Sammelzahlung schreibt dieselbe ID an die Zahlung jeder Bestellung.
 *
 * Deshalb eine Zeile je Belastung in `payment_transactions`, angelegt in
 * der Transaktion der Buchung (Sammelzahlung, Bestellung mit Zahlung,
 * Einzel-/Teilzahlung, Markenverkauf). Eine zweite Zeile mit derselben
 * Organisation, demselben Anbieter und derselben ID scheitert am
 * Primaerschluessel → 409 PAYMENT_TRANSACTION_ALREADY_BOOKED. Buchungen von
 * vorher stehen hier nicht; sie findet weiterhin die Suche unter der
 * Advisory-Lock (`payment-transaction.ts`).
 *
 * Neue, leere Tabelle: keine Sperre auf `payments`.
 */
export class CreatePaymentTransactions1845060000000 implements MigrationInterface {
  name = 'CreatePaymentTransactions1845060000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS payment_transactions (
        organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        provider varchar(20) NOT NULL,
        provider_transaction_id varchar(255) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_payment_transactions"
          PRIMARY KEY (organization_id, provider, provider_transaction_id)
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS payment_transactions`);
  }
}
