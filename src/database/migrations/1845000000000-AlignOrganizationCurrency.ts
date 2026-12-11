import { Logger } from '@nestjs/common';
import { MigrationInterface, QueryRunner } from 'typeorm';

import { alignOrganizationCurrency } from '../align-organization-currency';

/**
 * Die Waehrung einer Organisation folgt ihrem Land: `settings.currency` ist
 * `CHF` fuer die Schweiz, sonst `EUR`. Bestandsorganisationen werden hier
 * angeglichen (die betroffenen IDs stehen mit alter und neuer Waehrung im
 * Log). Umgestellt wird nur, wenn die aktuelle und die erwartete Waehrung
 * beide im Register stehen (EUR, CHF), z. B. CH-Organisation auf EUR -> CHF
 * oder DE-Organisation auf CHF -> EUR. Steht eine andere Waehrung (DKK,
 * SEK, PLN, CZK, HUF, ...) in den Einstellungen, wird sie nie
 * ueberschrieben, nur geloggt: ein Betrag in DKK wuerde sonst als Euro
 * gelesen. Die Auswahl steht in `align-organization-currency.ts`.
 * Organisationen, bei denen schon Geld gebucht ist (nicht-test
 * Zahlungen, Wertmarken-Buchungen, Pfand-Rueckgaben, Kassenbuch), bleiben
 * unveraendert und stehen als "manuelle Entscheidung noetig" im Log. Der
 * Admin-Protokoll-Typ bekommt die Aktion `organization_currency_override`
 * (Super-Admin setzt die Waehrung abweichend vom Land).
 *
 * Zur manuellen Pruefung, nicht Teil der Migration (nur lesend): bereits
 * abgerechnete Rechnungen oder Stornos mit einer anderen Waehrung als EUR.
 *
 *   SELECT id, organization_id, currency FROM invoices
 *    WHERE currency <> 'EUR';
 *   SELECT id, organization_id, currency FROM event_billing_cancellations
 *    WHERE currency <> 'EUR';
 *
 * `down` tut nichts: die frueheren Werte sind nicht gespeichert, und eine
 * zum Land passende Waehrung ist auch nach dem Zurueckrollen richtig.
 */
export class AlignOrganizationCurrency1845000000000 implements MigrationInterface {
  name = 'AlignOrganizationCurrency1845000000000';

  private readonly logger = new Logger('AlignOrganizationCurrency');

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ALTER TYPE ADD VALUE cannot run inside a transaction in PostgreSQL
    await queryRunner.commitTransaction();
    await queryRunner.query(
      `ALTER TYPE "admin_action" ADD VALUE IF NOT EXISTS 'organization_currency_override'`,
    );
    await queryRunner.startTransaction();

    await alignOrganizationCurrency(queryRunner, this.logger);
  }

  public async down(): Promise<void> {
    // Bewusst leer, siehe Kopfkommentar.
  }
}
