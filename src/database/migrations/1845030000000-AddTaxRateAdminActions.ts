import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Neue Admin-Protokoll-Aktionen fuer die Pflege der Steuersaetze:
 * `tax_rate_created`, `tax_rate_closed` (Super-Admin) und
 * `tax_rate_succeeded` (Job, der Artikel auf den Nachfolgesatz setzt).
 * `down` tut nichts: Enum-Werte lassen sich in PostgreSQL nicht entfernen.
 */
export class AddTaxRateAdminActions1845030000000 implements MigrationInterface {
  name = 'AddTaxRateAdminActions1845030000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ALTER TYPE ADD VALUE cannot run inside a transaction in PostgreSQL
    await queryRunner.commitTransaction();
    for (const value of [
      'tax_rate_created',
      'tax_rate_closed',
      'tax_rate_succeeded',
    ]) {
      await queryRunner.query(
        `ALTER TYPE "admin_action" ADD VALUE IF NOT EXISTS '${value}'`,
      );
    }
    await queryRunner.startTransaction();
  }

  public async down(): Promise<void> {
    // Bewusst leer, siehe Kopfkommentar.
  }
}
