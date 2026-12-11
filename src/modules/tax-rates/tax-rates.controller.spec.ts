import { NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import type { Organization } from '../../database/entities/organization.entity';
import { seededTaxRatesService } from './testing/seeded-tax-rates';
import { TaxRatesController, TaxRatesQueryDto } from './tax-rates.controller';

/*
 * GET /organizations/:id/tax-rates: ohne `scope` die waehlbaren Saetze
 * (steuerbefreit nur 0), mit `scope=country` die Saetze des Landes,
 * unabhaengig vom Steuerstatus (Web: Hinweis beim Wechsel zu
 * steuerpflichtig).
 */
describe('TaxRatesController', () => {
  const ORG = '7d0c7a52-4f43-4a3e-9f8e-0f2b8f3f1a11';

  function controller(org: Partial<Organization> | null) {
    const organizations = {
      findOne: jest.fn(() => Promise.resolve(org)),
    };
    return new TaxRatesController(
      seededTaxRatesService(),
      organizations as never,
    );
  }

  const rates = (data: { rate: number }[]) => data.map((o) => o.rate);

  it('default: the rates the organization may pick (exempt: only 0)', async () => {
    const liable = controller({
      country: 'DE',
      settings: { vatExempt: false },
    });
    expect(rates((await liable.list(ORG, {})).data)).toEqual([19, 7, 0]);
    const exempt = controller({ country: 'DE', settings: { vatExempt: true } });
    expect(rates((await exempt.list(ORG, {})).data)).toEqual([0]);
  });

  it('scope=country: the country rates regardless of vatExempt', async () => {
    for (const vatExempt of [true, false, undefined]) {
      const de = controller({ country: 'DE', settings: { vatExempt } });
      expect(rates((await de.list(ORG, { scope: 'country' })).data)).toEqual([
        19, 7, 0,
      ]);
    }
    const ch = controller({ country: 'CH', settings: { vatExempt: true } });
    expect((await ch.list(ORG, { scope: 'country' })).data).toEqual([
      { rate: 8.1, labelKey: 'standard' },
      { rate: 2.6, labelKey: 'reduced' },
      { rate: 0, labelKey: 'exempt' },
    ]);
  });

  it('scope=country without a country: empty', async () => {
    const none = controller({ country: null, settings: { vatExempt: true } });
    expect((await none.list(ORG, { scope: 'country' })).data).toEqual([]);
  });

  it('unknown organization: 404', async () => {
    await expect(
      controller(null).list(ORG, { scope: 'country' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('accepts only scope=country', async () => {
    const errors = async (query: Record<string, unknown>) =>
      (await validate(plainToInstance(TaxRatesQueryDto, query))).length;
    expect(await errors({})).toBe(0);
    expect(await errors({ scope: 'country' })).toBe(0);
    expect(await errors({ scope: 'all' })).toBeGreaterThan(0);
  });
});
