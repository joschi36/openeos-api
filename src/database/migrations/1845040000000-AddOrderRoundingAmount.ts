import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `orders.rounding_amount`: Rundungszeile der Bestellung (Design §3).
 * CHF-Bestellungen werden vor dem Trinkgeld auf 0.05 gerundet; die
 * Differenz steht hier und ist Teil von `total`. EUR (Schritt 0,01) hat
 * immer 0 — Bestand bekommt den Standardwert.
 */
export class AddOrderRoundingAmount1845040000000 implements MigrationInterface {
  name = 'AddOrderRoundingAmount1845040000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS rounding_amount numeric(10,2) NOT NULL DEFAULT 0`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE orders DROP COLUMN IF EXISTS rounding_amount`,
    );
  }
}
