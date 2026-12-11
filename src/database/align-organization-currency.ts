import type { Logger } from '@nestjs/common';
import type { QueryRunner } from 'typeorm';

/**
 * Codes des Waehrungsregisters (`common/currency/currencies.ts`) zum
 * Zeitpunkt der Migration. Bewusst fest eingetragen: eine Migration darf
 * sich nicht aendern, wenn das Register waechst.
 */
const REGISTRY_CODES = ['EUR', 'CHF'];

interface Candidate {
  id: string;
  current: string;
  expected: string;
  moved: boolean;
}

/**
 * Gleicht `settings.currency` an das Land an (CH -> CHF, sonst EUR), aber
 * nur zwischen Registerwaehrungen. Organisationen mit Waehrung ausserhalb
 * des Registers und solche mit gebuchtem Geld werden nur geloggt.
 */
export async function alignOrganizationCurrency(
  queryRunner: QueryRunner,
  logger: Pick<Logger, 'log' | 'warn'>,
): Promise<void> {
  // Massgeblich ist die wirksame Waehrung: ohne `settings.currency` gilt
  // EUR. Geldbewegung wie `OrganizationsService.hasMoneyMovement`.
  const candidates = (await queryRunner.query(
    `SELECT o."id",
            coalesce(o."settings"->>'currency', 'EUR') AS "current",
            CASE upper(coalesce(o."country", '')) WHEN 'CH' THEN 'CHF' ELSE 'EUR' END AS "expected",
            (
              EXISTS (
                SELECT 1 FROM payments p
                  JOIN orders ord ON ord.id = p.order_id
                 WHERE ord.organization_id = o.id
                   AND p.payment_method NOT IN ('test_cash', 'test_card')
              )
              OR EXISTS (
                SELECT 1 FROM token_transactions t
                 WHERE t.organization_id = o.id AND t.is_test = false
              )
              OR EXISTS (
                SELECT 1 FROM pfand_returns pr
                 WHERE pr.organization_id = o.id AND pr.is_test = false
              )
              OR EXISTS (
                SELECT 1 FROM cashbook_entries c WHERE c.organization_id = o.id
              )
            ) AS "moved"
       FROM "organizations" o
      WHERE coalesce(o."settings"->>'currency', 'EUR') <>
            CASE upper(coalesce(o."country", '')) WHEN 'CH' THEN 'CHF' ELSE 'EUR' END
        AND coalesce(o."settings"->>'currencyOverride', 'false') <> 'true'`,
  )) as Candidate[];

  const changed: string[] = [];
  const skipped: string[] = [];
  const unknown: string[] = [];
  for (const row of candidates) {
    const label = `${row.id} (${row.current}, erwartet ${row.expected})`;
    if (
      !REGISTRY_CODES.includes(row.current) ||
      !REGISTRY_CODES.includes(row.expected)
    ) {
      unknown.push(label);
      continue;
    }
    if (row.moved) {
      skipped.push(label);
      continue;
    }
    await queryRunner.query(
      `UPDATE "organizations"
          SET "settings" = jsonb_set(
                COALESCE("settings", '{}'::jsonb), '{currency}', to_jsonb($2::text)
              )
        WHERE "id" = $1`,
      [row.id, row.expected],
    );
    changed.push(`${row.id} (${row.current} -> ${row.expected})`);
  }
  logger.log(
    `Aligned currency of ${changed.length} organizations: ${changed.join(', ')}`,
  );
  if (skipped.length > 0) {
    logger.warn(
      `Currency of ${skipped.length} organizations needs a manual decision ` +
        `(money already booked): ${skipped.join(', ')}`,
    );
  }
  if (unknown.length > 0) {
    logger.warn(
      `Currency of ${unknown.length} organizations is not in the registry ` +
        `(EUR, CHF) and was left unchanged: ${unknown.join(', ')}`,
    );
  }
}
