import { CH_VAT_RULES, DE_VAT_RULES, vatRulesFor } from './country-vat-rules';

describe('vatRulesFor (design §4a)', () => {
  it('DE keeps the German rules: Pfand and club tips are consideration, rates print', () => {
    expect(vatRulesFor('DE')).toEqual({
      pfandTaxable: true,
      tipsTaxable: true,
      exemptPrintsRate: true,
    });
  });

  it('CH: Pfand and tips outside VAT, exempt lines never print a rate', () => {
    expect(vatRulesFor('CH')).toEqual({
      pfandTaxable: false,
      tipsTaxable: false,
      exemptPrintsRate: false,
    });
    expect(vatRulesFor('ch')).toEqual(CH_VAT_RULES);
  });

  it('falls back to the German rules (no country, unknown country)', () => {
    expect(vatRulesFor(null)).toEqual(DE_VAT_RULES);
    expect(vatRulesFor(undefined)).toEqual(DE_VAT_RULES);
    expect(vatRulesFor('')).toEqual(DE_VAT_RULES);
    expect(vatRulesFor('AT')).toEqual(DE_VAT_RULES);
  });

  it('hands out copies (callers cannot change the shared rules)', () => {
    const rules = vatRulesFor('CH');
    rules.pfandTaxable = true;
    expect(vatRulesFor('CH').pfandTaxable).toBe(false);
  });
});
