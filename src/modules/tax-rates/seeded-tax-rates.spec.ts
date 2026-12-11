import {
  SEEDED_TAX_RATES,
  seededTaxRatesService,
} from './testing/seeded-tax-rates';
import { mapGermanTaxRate } from './tax-rates.service';

/**
 * Das Saatgut der Migration `CreateTaxRates` (gespiegelt in
 * `testing/seeded-tax-rates.ts`, `tax-rates.db.spec.ts` vergleicht beides
 * mit der Datenbank). Dieselben Saetze prueft openeos-web — aendert sich
 * ein Satz, muessen beide Repos mitgehen.
 */
const CHECKED = new Date('2026-12-03T12:00:00Z');

const EXPECTED_RATES: Record<string, number[]> = {
  AT: [20, 10, 0],
  BE: [21, 12, 6, 0],
  BG: [20, 0],
  CH: [8.1, 2.6, 0],
  CZ: [21, 12, 0],
  DE: [19, 7, 0],
  DK: [25, 0],
  EE: [24, 0],
  ES: [21, 10, 0],
  FI: [25.5, 13.5, 0],
  FR: [20, 10, 5.5, 0],
  HU: [27, 18, 5, 0],
  IT: [22, 10, 0],
  LT: [21, 0],
  LU: [17, 3, 0],
  NL: [21, 9, 0],
  PL: [23, 8, 0],
  SE: [25, 12, 6, 0],
  SI: [22, 9.5, 0],
  SK: [23, 19, 5, 0],
};

const taxable = (country: string | undefined) => ({
  country,
  settings: { vatExempt: false },
});

describe('seeded tax rates', () => {
  const service = seededTaxRatesService();

  it('match the reviewed list', async () => {
    const countries = [...new Set(SEEDED_TAX_RATES.map((r) => r.country))];
    expect(countries.sort()).toEqual(Object.keys(EXPECTED_RATES).sort());
    for (const [country, rates] of Object.entries(EXPECTED_RATES)) {
      const options = await service.allowedFor(taxable(country), CHECKED);
      expect({ country, rates: options.map((o) => o.rate) }).toEqual({
        country,
        rates,
      });
    }
  });

  it('every country: standard first, reduced rates descending, 0 last', async () => {
    for (const country of Object.keys(EXPECTED_RATES)) {
      const options = await service.allowedFor(taxable(country), CHECKED);
      expect(options[0].labelKey).toBe('standard');
      // Die Schweiz kennt keinen 0-%-Satz: `exempt` druckt keinen Satz.
      expect(options[options.length - 1]).toEqual({
        rate: 0,
        labelKey: country === 'CH' ? 'exempt' : 'zeroNotTaxable',
      });
      const rates = options.map((option) => option.rate);
      expect([...rates].sort((a, b) => b - a)).toEqual(rates);
      for (const option of options.slice(1, -1)) {
        expect(option.labelKey).toBe('reduced');
      }
      // Zwei Nachkommastellen passen in die Spalten (decimal(5,2)).
      for (const rate of rates) {
        expect(Math.round(rate * 100) / 100).toBe(rate);
      }
    }
  });

  it('no exotic rates: the CH special rate (accommodation) is not seeded', () => {
    expect(SEEDED_TAX_RATES.some((r) => r.labelKey === 'special')).toBe(false);
  });

  it('offers the Dutch rates to a VAT-liable organization in NL', async () => {
    const rates = async (country: string) =>
      (await service.allowedFor(taxable(country), CHECKED)).map((o) => o.rate);
    expect(await rates('NL')).toEqual([21, 9, 0]);
    expect(await rates('nl')).toEqual([21, 9, 0]);
    // Dezimalstellen bleiben (CH).
    expect(await rates('CH')).toEqual([8.1, 2.6, 0]);
  });

  it('exempt organizations and unknown countries get only 0', async () => {
    const zero = [{ rate: 0, labelKey: 'zero' }];
    expect(
      await service.allowedFor(
        { country: 'NL', settings: { vatExempt: true } },
        CHECKED,
      ),
    ).toEqual(zero);
    expect(
      await service.allowedFor({ country: 'NL', settings: {} }, CHECKED),
    ).toEqual(zero);
    expect(await service.allowedFor(taxable('US'), CHECKED)).toEqual(zero);
    expect(await service.allowedFor(taxable(undefined), CHECKED)).toEqual(zero);
  });

  it('time-limited and later rates: EE 24 from 2025-07-01, FI 13.5 from 2026-01-01, SE 6 from 2026-04-01 until 2027-12-31', async () => {
    const rates = async (country: string, at: string) =>
      (await service.allowedFor(taxable(country), new Date(at))).map(
        (o) => o.rate,
      );
    expect(await rates('EE', '2025-06-30T12:00:00Z')).toEqual([0]);
    expect(await rates('EE', '2025-07-01T12:00:00Z')).toEqual([24, 0]);
    expect(await rates('FI', '2025-12-31T12:00:00Z')).toEqual([25.5, 0]);
    expect(await rates('FI', '2026-01-01T12:00:00Z')).toEqual([25.5, 13.5, 0]);
    expect(await rates('SE', '2026-03-31T12:00:00Z')).toEqual([25, 12, 0]);
    expect(await rates('SE', '2027-12-31T12:00:00Z')).toEqual([25, 12, 6, 0]);
    expect(await rates('SE', '2028-01-01T12:00:00Z')).toEqual([25, 12, 0]);
  });

  it('pfand rates and defaults', async () => {
    expect(await service.pfandVatRates({ country: 'DE' }, CHECKED)).toEqual([
      19, 7, 0,
    ]);
    expect(await service.pfandVatRates({ country: 'NL' }, CHECKED)).toEqual([
      21, 9, 0,
    ]);
    expect(await service.pfandVatRates({ country: 'US' }, CHECKED)).toEqual([
      0,
    ]);
    expect(await service.pfandVatRates({ country: null }, CHECKED)).toEqual([
      0,
    ]);
    expect(await service.defaultPfandVatRate({ country: 'DE' }, CHECKED)).toBe(
      19,
    );
    expect(await service.defaultPfandVatRate({ country: 'NL' }, CHECKED)).toBe(
      21,
    );
    expect(await service.defaultPfandVatRate({ country: 'US' }, CHECKED)).toBe(
      0,
    );
  });

  it('standard rate and shop service fee', async () => {
    expect(await service.countryStandardRate({ country: 'DE' }, CHECKED)).toBe(
      19,
    );
    expect(await service.countryStandardRate({ country: 'NL' }, CHECKED)).toBe(
      21,
    );
    // Bestand ohne Land: wie bisher 19 %; unbekanntes Land: 0.
    expect(await service.countryStandardRate({ country: null }, CHECKED)).toBe(
      19,
    );
    expect(await service.countryStandardRate({ country: 'US' }, CHECKED)).toBe(
      0,
    );
  });

  it('mapGermanTaxRate keeps rates the country has and maps 19/7 otherwise', async () => {
    const allowed = (country: string, vatExempt = false) =>
      service.allowedFor({ country, settings: { vatExempt } }, CHECKED);
    expect(mapGermanTaxRate(19, await allowed('DE'))).toBe(19);
    expect(mapGermanTaxRate(7, await allowed('DE'))).toBe(7);
    expect(mapGermanTaxRate(19, await allowed('NL'))).toBe(21);
    expect(mapGermanTaxRate(7, await allowed('NL'))).toBe(9);
    expect(mapGermanTaxRate(7, await allowed('CH'))).toBe(2.6);
    expect(mapGermanTaxRate(7, await allowed('DK'))).toBe(25);
    expect(mapGermanTaxRate(7, await allowed('BE'))).toBe(12);
    expect(mapGermanTaxRate(0, await allowed('NL'))).toBe(0);
    expect(mapGermanTaxRate(19, await allowed('NL', true))).toBe(0);
    expect(mapGermanTaxRate(19, await allowed('US'))).toBe(0);
  });
});
