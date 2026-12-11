import type { Organization } from '../../database/entities/organization.entity';
import { seededTaxRatesService } from '../tax-rates/testing/seeded-tax-rates';
import { emptyComposition, type Composition } from './refund-calc';
import { RefundsService } from './refunds.service';

/*
 * Trinkgeld-Erstattung ohne Ware: Satz = Normalsatz des Landes der
 * Organisation (echte TaxRatesService-Logik), ohne bzw. mit unbekanntem
 * Land wie bisher 19 % — auch nicht 0 fuer Kleinunternehmer.
 */
describe('RefundsService tip fallback rate', () => {
  type Fallback = (
    this: unknown,
    part: Composition,
    composition: Composition,
    organization: Partial<Organization> | null,
  ) => Promise<number>;
  const fallback = (
    RefundsService.prototype as unknown as { tipFallbackRate: Fallback }
  ).tipFallbackRate;
  const self = { taxRates: seededTaxRatesService() };
  const tipOnly = (): Composition => ({ ...emptyComposition(), tip: 300 });
  const rate = (org: Partial<Organization> | null) =>
    fallback.call(self, tipOnly(), tipOnly(), org);

  it('uses the standard rate of the country (DE 19, CH 8.1)', async () => {
    expect(
      await rate({ country: 'DE', settings: { vatExempt: false } } as never),
    ).toBe(19);
    expect(
      await rate({ country: 'CH', settings: { vatExempt: false } } as never),
    ).toBe(8.1);
  });

  it('VAT-liable org without country and exempt DE org: 19 as before', async () => {
    expect(
      await rate({ country: null, settings: { vatExempt: false } } as never),
    ).toBe(19);
    expect(
      await rate({ country: 'DE', settings: { vatExempt: true } } as never),
    ).toBe(19);
  });

  it('without the service (hand-built tests): 19', async () => {
    expect(
      await fallback.call({}, tipOnly(), tipOnly(), { country: 'CH' } as never),
    ).toBe(19);
  });
});
