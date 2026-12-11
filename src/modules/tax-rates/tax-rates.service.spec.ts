import type { Repository } from 'typeorm';

import type { TaxRate } from '../../database/entities/tax-rate.entity';
import { TaxRatesService } from './tax-rates.service';

const row = (
  country: string,
  rate: number,
  labelKey: TaxRate['labelKey'],
  validFrom: string,
  validTo: string | null = null,
) => ({ country, rate, labelKey, validFrom, validTo }) as TaxRate;

/**
 * Kuenstliche Zeilen fuer die Mechanik (Gueltigkeit, Zeitzone, Reihenfolge),
 * mit einem befristeten Sondersatz, bewusst in „falscher“ Reihenfolge. Das
 * echte Saatgut prueft `seeded-tax-rates.spec.ts`.
 */
const SEED = [
  row('CH', 0, 'exempt', '2024-01-01'),
  row('CH', 3.8, 'special', '2024-01-01', '2028-01-01'),
  row('CH', 2.6, 'reduced', '2024-01-01'),
  row('CH', 8.1, 'standard', '2024-01-01'),
  row('DE', 0, 'zeroNotTaxable', '2007-01-01'),
  row('DE', 7, 'reduced', '2007-01-01'),
  row('DE', 19, 'standard', '2007-01-01'),
];

function service() {
  const find = jest.fn(({ where }: { where: { country: string } }) =>
    Promise.resolve(SEED.filter((r) => r.country === where.country)),
  );
  return {
    find,
    service: new TaxRatesService({ find } as unknown as Repository<TaxRate>),
  };
}

const taxable = (country: string, timezone?: string) => ({
  country,
  settings: { vatExempt: false, ...(timezone ? { timezone } : {}) },
});
const NOW = new Date('2026-12-05T12:00:00Z');

describe('TaxRatesService', () => {
  it('DE taxable: identical to the former constant, in order', async () => {
    expect(await service().service.allowedFor(taxable('DE'), NOW)).toEqual([
      { rate: 19, labelKey: 'standard' },
      { rate: 7, labelKey: 'reduced' },
      { rate: 0, labelKey: 'zeroNotTaxable' },
    ]);
  });

  it('vatExempt !== false gives only zero, any country, without a query', async () => {
    const { service: s, find } = service();
    const zero = [{ rate: 0, labelKey: 'zero' }];
    expect(await s.allowedFor({ country: 'DE', settings: {} }, NOW)).toEqual(
      zero,
    );
    expect(
      await s.allowedFor({ country: 'CH', settings: { vatExempt: true } }, NOW),
    ).toEqual(zero);
    expect(await s.allowedFor({ country: 'CH' }, NOW)).toEqual(zero);
    expect(find).not.toHaveBeenCalled();
  });

  it('CH taxable on 2026-12-05', async () => {
    expect(await service().service.allowedFor(taxable('CH'), NOW)).toEqual([
      { rate: 8.1, labelKey: 'standard' },
      { rate: 2.6, labelKey: 'reduced' },
      { rate: 3.8, labelKey: 'special' },
      { rate: 0, labelKey: 'exempt' },
    ]);
  });

  it('CH special rate ends at 2028-01-01 Zurich local time', async () => {
    const org = taxable('CH', 'Europe/Zurich');
    const { service: s } = service();
    const before = await s.allowedFor(org, new Date('2027-12-31T22:30:00Z'));
    expect(before.map((o) => o.labelKey)).toContain('special');
    const after = await s.allowedFor(
      org,
      new Date('2028-01-01T00:10:00+01:00'),
    );
    expect(after.map((o) => o.labelKey)).not.toContain('special');
  });

  it('the org time zone decides the day, default Europe/Berlin', async () => {
    const { service: s } = service();
    // 2027-12-31 23:30 in Berlin = 22:30Z, still before the end
    const berlin = await s.allowedFor(
      taxable('CH'),
      new Date('2027-12-31T22:30:00Z'),
    );
    expect(berlin.map((o) => o.labelKey)).toContain('special');
    // Same instant is already 2028-01-01 in Auckland
    const auckland = await s.allowedFor(
      taxable('CH', 'Pacific/Auckland'),
      new Date('2027-12-31T22:30:00Z'),
    );
    expect(auckland.map((o) => o.labelKey)).not.toContain('special');
  });

  it('unknown country taxable gives zero', async () => {
    expect(await service().service.allowedFor(taxable('US'), NOW)).toEqual([
      { rate: 0, labelKey: 'zero' },
    ]);
    expect(
      await service().service.allowedFor({ settings: { vatExempt: false } }),
    ).toEqual([{ rate: 0, labelKey: 'zero' }]);
  });

  it('countryRates: rates of the country today, ignoring vatExempt', async () => {
    const { service: s } = service();
    expect(
      (await s.countryRates({ country: 'DE', settings: {} }, NOW)).map(
        (o) => o.rate,
      ),
    ).toEqual([19, 7, 0]);
    expect(
      (await s.countryRates({ country: 'ch' }, NOW)).map((o) => o.labelKey),
    ).toEqual(['standard', 'reduced', 'special', 'exempt']);
    expect(await s.countryRates({ country: 'US' }, NOW)).toEqual([]);
    expect(await s.countryRates({}, NOW)).toEqual([]);
  });

  it('countryStandardRate: standard row of the country, ignoring vatExempt; legacy 19 without country, 0 for an unknown country', async () => {
    const { service: s } = service();
    expect(await s.countryStandardRate(taxable('DE'), NOW)).toBe(19);
    // Kleinunternehmer: der Satz wird trotzdem festgehalten.
    expect(await s.countryStandardRate({ country: 'DE' }, NOW)).toBe(19);
    expect(await s.countryStandardRate(taxable('CH'), NOW)).toBe(8.1);
    expect(
      await s.countryStandardRate(
        { country: 'CH', settings: { vatExempt: true } },
        NOW,
      ),
    ).toBe(8.1);
    // Ohne Land (Bestand aus der Zeit, als es nur Deutschland gab): 19.
    expect(
      await s.countryStandardRate({ settings: { vatExempt: false } }),
    ).toBe(19);
    // Unbekanntes Land: kein ungeprueftes 19 %.
    expect(await s.countryStandardRate(taxable('US'), NOW)).toBe(0);
  });

  it('pfandVatRates / defaultPfandVatRate: rates of the country, else only 0; CH none', async () => {
    const { service: s } = service();
    expect(await s.pfandVatRates({ country: 'DE' }, NOW)).toEqual([19, 7, 0]);
    expect(await s.pfandVatRates({ country: 'US' }, NOW)).toEqual([0]);
    expect(await s.pfandVatRates({}, NOW)).toEqual([0]);
    expect(await s.defaultPfandVatRate({ country: 'DE' }, NOW)).toBe(19);
    expect(await s.defaultPfandVatRate({ country: 'US' }, NOW)).toBe(0);
    expect(await s.defaultPfandVatRate({}, NOW)).toBe(0);
    // Schweiz: Pfand ist kein Entgelt (Art. 18 Abs. 2 lit. h MWSTG).
    expect(await s.defaultPfandVatRate(taxable('CH'), NOW)).toBe(0);
  });
});
