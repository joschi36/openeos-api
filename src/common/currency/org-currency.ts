import { CurrencyDefinition, currencyOf } from './currencies';

export function orgCurrency(
  org: { settings?: { currency?: string } | null } | null | undefined,
): CurrencyDefinition {
  return currencyOf(org?.settings?.currency);
}
