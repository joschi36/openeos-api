import type { QueryRunner } from 'typeorm';

import { alignOrganizationCurrency } from './align-organization-currency';

describe('alignOrganizationCurrency', () => {
  it('aligns only EUR/CHF mismatches; leaves DKK and money-movement orgs alone', async () => {
    const updates: unknown[][] = [];
    const queryRunner = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        if (sql.startsWith('UPDATE')) {
          updates.push(params!);
          return Promise.resolve();
        }
        return Promise.resolve([
          { id: 'ch-eur', current: 'EUR', expected: 'CHF', moved: false },
          { id: 'de-chf', current: 'CHF', expected: 'EUR', moved: false },
          { id: 'dk-dkk', current: 'DKK', expected: 'EUR', moved: false },
          { id: 'se-sek', current: 'SEK', expected: 'EUR', moved: true },
          { id: 'ch-paid', current: 'EUR', expected: 'CHF', moved: true },
        ]);
      }),
    } as unknown as QueryRunner;
    const logger = { log: jest.fn(), warn: jest.fn() };

    await alignOrganizationCurrency(queryRunner, logger);

    expect(updates).toEqual([
      ['ch-eur', 'CHF'],
      ['de-chf', 'EUR'],
    ]);
    const warnings = logger.warn.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('\n');
    expect(warnings).toContain('dk-dkk');
    expect(warnings).toContain('se-sek');
    expect(warnings).toContain('ch-paid');
    expect(warnings).toMatch(/not in the registry[^]*dk-dkk/);
  });
});
