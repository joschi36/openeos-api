import {
  assertOnStep,
  type CurrencyDefinition,
  isOnStep,
  notOnStepMessage,
} from '../../common/currency';
import type { ParsedProductRow } from './product-csv';

/** Aufpreise aller Optionen (`options.groups[].options[].priceModifier`). */
function optionPriceModifiers(options: unknown): number[] {
  const groups = (options as { groups?: unknown } | null | undefined)?.groups;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group: { options?: unknown } | null) =>
    Array.isArray(group?.options)
      ? (group.options as { priceModifier?: unknown }[])
          .map((option) => Number(option?.priceModifier ?? 0))
          .filter((value) => Number.isFinite(value))
      : [],
  );
}

/**
 * Preis und Aufpreise der Optionen (Varianten) auf dem Schritt der
 * Waehrung (CHF 0.05, Design §3) — nur was gesendet wird, also beim
 * Aendern ohne Preis bleibt ein alter Preis stehen.
 */
export function assertProductAmountsOnStep(
  dto: { price?: unknown; options?: unknown },
  currency: CurrencyDefinition,
): void {
  if (dto.price !== undefined && dto.price !== null) {
    assertOnStep(Number(dto.price), currency, 'price');
  }
  for (const modifier of optionPriceModifiers(dto.options)) {
    assertOnStep(modifier, currency, 'priceModifier');
  }
}

/** Wie oben fuer eine CSV-Zeile: Fehlertext der Zeile oder null. */
export function csvRowStepProblem(
  row: Pick<ParsedProductRow, 'price' | 'pfand' | 'options'>,
  currency: CurrencyDefinition,
): string | null {
  const step = currency.roundingStep;
  if (!isOnStep(row.price, step)) return notOnStepMessage('Preis', currency);
  if (row.pfand !== null && !isOnStep(row.pfand, step)) {
    return notOnStepMessage('Pfand', currency);
  }
  if (optionPriceModifiers(row.options).some((m) => !isOnStep(m, step))) {
    return notOnStepMessage('Extras', currency);
  }
  return null;
}
