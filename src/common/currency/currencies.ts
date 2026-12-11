export interface CurrencyDefinition {
  code: string;
  minorUnits: number;
  symbol: string;
  short: string;
  ascii: string;
  roundingStep: number;
  format: {
    decimalSeparator: string;
    groupSeparator: string;
    symbolFirst: boolean;
  };
}

export const CURRENCIES: Readonly<Record<string, CurrencyDefinition>> =
  Object.freeze({
    EUR: {
      code: 'EUR',
      minorUnits: 2,
      symbol: '€',
      short: '€',
      ascii: 'EUR',
      roundingStep: 0.01,
      format: {
        decimalSeparator: ',',
        groupSeparator: '.',
        symbolFirst: false,
      },
    },
    CHF: {
      code: 'CHF',
      minorUnits: 2,
      symbol: 'CHF',
      short: 'Fr.',
      ascii: 'CHF',
      roundingStep: 0.05,
      format: { decimalSeparator: '.', groupSeparator: "'", symbolFirst: true },
    },
  });

/** Unbekannte/leere Codes fallen auf EUR zurück. */
export function currencyOf(
  code: string | null | undefined,
): CurrencyDefinition {
  return code && Object.hasOwn(CURRENCIES, code)
    ? CURRENCIES[code]
    : CURRENCIES.EUR;
}
