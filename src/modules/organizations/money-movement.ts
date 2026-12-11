import type { EntityManager } from 'typeorm';

/** Was die Abfrage braucht: DataSource oder EntityManager. */
export type MoneyMovementQueryable = Pick<EntityManager, 'query'>;

/**
 * Gab es in der Organisation schon Geldbewegung (nicht-test Zahlung,
 * Wertmarken-Buchung, Pfand-Rueckgabe oder Kassenbucheintrag)? Danach ist
 * die Waehrung gesperrt: fuer den Verein ganz, fuer den Super-Admin nur mit
 * ausdruecklicher Bestaetigung (`confirmMoneyMoved`).
 */
export async function hasMoneyMovement(
  db: MoneyMovementQueryable,
  organizationId: string,
): Promise<boolean> {
  const rows = await db.query<{ moved: boolean }[]>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM payments p
           JOIN orders o ON o.id = p.order_id
          WHERE o.organization_id = $1
            AND p.payment_method NOT IN ('test_cash', 'test_card')
       )
       OR EXISTS (
         SELECT 1 FROM token_transactions
          WHERE organization_id = $1 AND is_test = false
       )
       OR EXISTS (
         SELECT 1 FROM pfand_returns
          WHERE organization_id = $1 AND is_test = false
       )
       OR EXISTS (
         SELECT 1 FROM cashbook_entries WHERE organization_id = $1
       )
     ) AS moved`,
    [organizationId],
  );
  return rows[0]?.moved === true;
}
