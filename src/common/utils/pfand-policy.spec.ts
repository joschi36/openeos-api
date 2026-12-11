import { vatRulesFor } from '../vat/country-vat-rules';
import { pfandVatRate } from './pfand-policy';

describe('pfandVatRate (Snapshot des Pfand-Satzes)', () => {
  it('DE: rate of the Pfand type; without one the given standard rate', () => {
    expect(pfandVatRate({ vatRate: 7 }, vatRulesFor('DE'))).toBe(7);
    expect(pfandVatRate({ vatRate: '19.00' }, vatRulesFor('DE'))).toBe(19);
    expect(pfandVatRate({ vatRate: null }, vatRulesFor('DE'))).toBe(19);
    expect(pfandVatRate({ vatRate: null }, vatRulesFor('DE'), 7)).toBe(7);
  });

  it('CH: Pfand is not consideration — always 0, never NULL (legacy marker)', () => {
    expect(pfandVatRate({ vatRate: 8.1 }, vatRulesFor('CH'))).toBe(0);
    expect(pfandVatRate({ vatRate: null }, vatRulesFor('CH'), 8.1)).toBe(0);
  });
});
