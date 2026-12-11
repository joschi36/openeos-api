import type { Repository } from 'typeorm';

import type { TaxRate } from '../../../database/entities/tax-rate.entity';
import { TaxRatesService } from '../tax-rates.service';

type SeedRow = [string, number, TaxRate['labelKey'], string, string | null];

/**
 * Nur fuer Tests: der echte `TaxRatesService` ueber den Zeilen der
 * Migration `CreateTaxRates1845010000000` (ohne Datenbank). So pruefen
 * Specs die echte Logik (Gueltigkeit, steuerbefreit, ohne Land) statt
 * eines Mocks, der die Antwort schon kennt. Muss der Migration Zeile fuer
 * Zeile entsprechen (`tax-rates.db.spec.ts` vergleicht beides).
 */
const ROWS: SeedRow[] = [
  ['DE', 19, 'standard', '2007-01-01', null],
  ['DE', 7, 'reduced', '2007-01-01', null],
  ['DE', 0, 'zeroNotTaxable', '2007-01-01', null],
  ['AT', 20, 'standard', '2024-01-01', null],
  ['AT', 10, 'reduced', '2024-01-01', null],
  ['AT', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['BE', 21, 'standard', '2024-01-01', null],
  ['BE', 12, 'reduced', '2024-01-01', null],
  ['BE', 6, 'reduced', '2024-01-01', null],
  ['BE', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['BG', 20, 'standard', '2024-01-01', null],
  ['BG', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['CH', 8.1, 'standard', '2024-01-01', null],
  ['CH', 2.6, 'reduced', '2024-01-01', null],
  ['CH', 0, 'exempt', '2024-01-01', null],
  ['CZ', 21, 'standard', '2024-01-01', null],
  ['CZ', 12, 'reduced', '2024-01-01', null],
  ['CZ', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['DK', 25, 'standard', '2024-01-01', null],
  ['DK', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['EE', 24, 'standard', '2025-07-01', null],
  ['EE', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['ES', 21, 'standard', '2024-01-01', null],
  ['ES', 10, 'reduced', '2024-01-01', null],
  ['ES', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['FI', 25.5, 'standard', '2024-09-01', null],
  ['FI', 13.5, 'reduced', '2026-01-01', null],
  ['FI', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['FR', 20, 'standard', '2024-01-01', null],
  ['FR', 10, 'reduced', '2024-01-01', null],
  ['FR', 5.5, 'reduced', '2024-01-01', null],
  ['FR', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['HU', 27, 'standard', '2024-01-01', null],
  ['HU', 18, 'reduced', '2024-01-01', null],
  ['HU', 5, 'reduced', '2024-01-01', null],
  ['HU', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['IT', 22, 'standard', '2024-01-01', null],
  ['IT', 10, 'reduced', '2024-01-01', null],
  ['IT', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['LT', 21, 'standard', '2024-01-01', null],
  ['LT', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['LU', 17, 'standard', '2024-01-01', null],
  ['LU', 3, 'reduced', '2024-01-01', null],
  ['LU', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['NL', 21, 'standard', '2024-01-01', null],
  ['NL', 9, 'reduced', '2024-01-01', null],
  ['NL', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['PL', 23, 'standard', '2024-01-01', null],
  ['PL', 8, 'reduced', '2024-01-01', null],
  ['PL', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['SE', 25, 'standard', '2024-01-01', null],
  ['SE', 12, 'reduced', '2024-01-01', null],
  ['SE', 6, 'reduced', '2026-04-01', '2028-01-01'],
  ['SE', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['SI', 22, 'standard', '2024-01-01', null],
  ['SI', 9.5, 'reduced', '2024-01-01', null],
  ['SI', 0, 'zeroNotTaxable', '2024-01-01', null],
  ['SK', 23, 'standard', '2025-01-01', null],
  ['SK', 19, 'reduced', '2025-01-01', null],
  ['SK', 5, 'reduced', '2025-01-01', null],
  ['SK', 0, 'zeroNotTaxable', '2024-01-01', null],
];

export const SEEDED_TAX_RATES: readonly TaxRate[] = ROWS.map(
  ([country, rate, labelKey, validFrom, validTo]) =>
    ({ country, rate, labelKey, validFrom, validTo }) as TaxRate,
);

export function seededTaxRatesService(): TaxRatesService {
  const find = ({ where }: { where: { country: string } }) =>
    Promise.resolve(
      SEEDED_TAX_RATES.filter((r) => r.country === where.country),
    );
  return new TaxRatesService({ find } as unknown as Repository<TaxRate>);
}
