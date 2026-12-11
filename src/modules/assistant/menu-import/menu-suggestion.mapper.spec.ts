import { readFileSync } from 'fs';
import { join } from 'path';
import { validateExtraction } from './menu-extraction.schema';
import { mapExtraction } from './menu-suggestion.mapper';
import { seededTaxRatesService } from '../../tax-rates/testing/seeded-tax-rates';

const allowed = (country: string) =>
  seededTaxRatesService().allowedFor(
    { country, settings: { vatExempt: false } },
    new Date('2026-12-03T12:00:00Z'),
  );

const FIXTURES = join(__dirname, '../../../../test/fixtures/menu');

function load(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
}

describe('mapExtraction (golden)', () => {
  it('maps the text menu: keys, existing category/product, variants, deposit', () => {
    const extraction = validateExtraction(load('speisekarte.extraction.json'));
    const suggestion = mapExtraction({
      extraction,
      existingCategories: [
        { id: '11111111-1111-4111-8111-111111111111', name: 'Getränke' },
      ],
      existingProducts: [
        { id: '22222222-2222-4222-8222-222222222222', name: 'Radler 0,5 l' },
      ],
      vatExempt: false,
    });
    expect(suggestion).toEqual(load('speisekarte.expected.json'));
  });

  it('maps the drinks photo: fallback category, base price from variants, tax reset for exempt orgs', () => {
    const extraction = validateExtraction(load('getraenke.extraction.json'));
    const suggestion = mapExtraction({
      extraction,
      existingCategories: [],
      existingProducts: [],
      vatExempt: true,
    });
    expect(suggestion).toEqual(load('getraenke.expected.json'));
    // 2.50 + smallest modifier 0.50 → base 3.00, modifiers shifted to 0 / 1.00
    expect(suggestion.products[0]).toMatchObject({
      price: 3,
      variants: [
        { name: '0,3 l', priceModifier: 0 },
        { name: '0,5 l', priceModifier: 1 },
      ],
    });
    expect(suggestion.categories[1]).toEqual({ key: 'c2', name: 'Sonstiges' });
  });

  it('folds a single size into the name instead of a one-entry variant', () => {
    const suggestion = mapExtraction({
      extraction: validateExtraction({
        categories: [{ name: 'Getränke', position: 1 }],
        products: [
          {
            name: 'Hefeweizen',
            category: 'Getränke',
            price: 3,
            taxRate: 19,
            variants: [{ name: '0,5 l', priceModifier: 0.5 }],
            confidence: 'high',
          },
          {
            name: 'Radler 0,5 l',
            category: 'Getränke',
            price: 3.5,
            taxRate: 19,
            variants: [{ name: '0,5 l', priceModifier: 0 }],
            confidence: 'high',
          },
        ],
        warnings: [],
      }),
      existingCategories: [],
      existingProducts: [],
      vatExempt: false,
    });
    expect(suggestion.products[0]).toMatchObject({
      name: 'Hefeweizen 0,5 l',
      price: 3.5,
    });
    expect(suggestion.products[0].variants).toBeUndefined();
    expect(suggestion.products[1]).toMatchObject({ name: 'Radler 0,5 l' });
    expect(suggestion.products[1].variants).toBeUndefined();
  });

  it('marks duplicates and dedupes categories by normalized name', () => {
    const suggestion = mapExtraction({
      extraction: validateExtraction({
        categories: [
          { name: 'Getränke', position: 2 },
          { name: 'getraenke', position: 1 },
        ],
        products: [
          {
            name: 'Bier',
            category: 'Getränke',
            price: 3,
            taxRate: 19,
            confidence: 'high',
          },
          {
            name: 'bier',
            category: 'GETRÄNKE',
            price: 3.5,
            taxRate: 19,
            confidence: 'high',
          },
        ],
        warnings: [],
      }),
      existingCategories: [],
      existingProducts: [],
      vatExempt: false,
    });
    expect(suggestion.categories).toHaveLength(1);
    expect(suggestion.products[1]).toMatchObject({
      confidence: 'low',
      note: 'Steht mehrfach auf der Karte',
    });
  });

  it('maps the German rate suggestion onto the rates of the country (NL)', async () => {
    const extraction = validateExtraction({
      categories: [{ name: 'Essen', position: 1 }],
      products: [
        {
          name: 'Bier',
          category: 'Essen',
          price: 3,
          taxRate: 19,
          confidence: 'high',
        },
        {
          name: 'Frikandel',
          category: 'Essen',
          price: 3,
          taxRate: 7,
          confidence: 'high',
        },
        {
          name: 'Wasser',
          category: 'Essen',
          price: 1,
          taxRate: 0,
          confidence: 'high',
        },
      ],
      warnings: [],
    });
    const nl = mapExtraction({
      extraction,
      existingCategories: [],
      existingProducts: [],
      vatExempt: false,
      taxRates: await allowed('NL'),
    });
    expect(nl.products.map((p) => p.taxRate)).toEqual([21, 9, 0]);
    expect(nl.warnings.join(' ')).toContain('Sätze deines Landes');

    const de = mapExtraction({
      extraction,
      existingCategories: [],
      existingProducts: [],
      vatExempt: false,
      taxRates: await allowed('DE'),
    });
    expect(de.products.map((p) => p.taxRate)).toEqual([19, 7, 0]);
    expect(de.warnings.join(' ')).not.toContain('Sätze deines Landes');
  });
});
