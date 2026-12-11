import { INVALID_WHERE_VALUES_BEHAVIOR } from '../../config/where-values';
import * as path from 'path';
import { DataSource } from 'typeorm';

import { TaxRate } from '../../database/entities/tax-rate.entity';
import { TaxRatesAdminService } from './tax-rates-admin.service';
import { TaxRatesService } from './tax-rates.service';
import { SEEDED_TAX_RATES } from './testing/seeded-tax-rates';

/**
 * Migration, Saatgut und Abfrage der Steuersaetze gegen ein echtes Postgres.
 *
 *   TEST_ORDERS_DATABASE_URL=postgres://openeos:openeos@127.0.0.1:5544/openeos_tax_scratch pnpm test tax-rates.db
 */
const TEST_DB = process.env.TEST_ORDERS_DATABASE_URL;
const describeWithDb = TEST_DB ? describe : describe.skip;

describeWithDb('Steuersaetze against Postgres', () => {
  let ds: DataSource;
  let service: TaxRatesService;

  beforeAll(async () => {
    const name = new URL(TEST_DB!).pathname.replace(/^\//, '');
    if (!/_(test|scratch)$/.test(name)) {
      throw new Error(`Database "${name}" does not end in _test/_scratch`);
    }
    ds = new DataSource({
      invalidWhereValuesBehavior: INVALID_WHERE_VALUES_BEHAVIOR,
      type: 'postgres',
      url: TEST_DB,
      entities: [path.join(__dirname, '../../database/entities/*.entity.ts')],
      migrations: [path.join(__dirname, '../../database/migrations/*.ts')],
      migrationsRun: true,
      logging: false,
    });
    await ds.initialize();
    service = new TaxRatesService(ds.getRepository(TaxRate));
  });

  afterAll(async () => {
    await ds?.destroy();
  });

  const taxable = (country: string, timezone = 'Europe/Berlin') => ({
    country,
    settings: { vatExempt: false, timezone },
  });

  it('seeds Germany exactly like the former constant', async () => {
    expect(
      await service.allowedFor(taxable('DE'), new Date('2026-12-05T12:00:00Z')),
    ).toEqual([
      { rate: 19, labelKey: 'standard' },
      { rate: 7, labelKey: 'reduced' },
      { rate: 0, labelKey: 'zeroNotTaxable' },
    ]);
  });

  it('seeds exactly the rows of SEEDED_TAX_RATES (the unit-test mirror)', async () => {
    const rows: {
      country: string;
      rate: string;
      label_key: string;
      valid_from: string;
      valid_to: string | null;
    }[] = await ds.query(
      `SELECT country, rate, label_key,
              to_char(valid_from, 'YYYY-MM-DD') AS valid_from,
              to_char(valid_to, 'YYYY-MM-DD') AS valid_to
         FROM tax_rates WHERE country <> 'LI'`,
    );
    const key = (r: {
      country: string;
      rate: number;
      labelKey: string;
      validFrom: string;
      validTo: string | null;
    }) =>
      `${r.country}|${r.rate}|${r.labelKey}|${r.validFrom}|${r.validTo ?? ''}`;
    expect(
      rows
        .map((r) =>
          key({
            country: r.country,
            rate: Number(r.rate),
            labelKey: r.label_key,
            validFrom: r.valid_from,
            validTo: r.valid_to,
          }),
        )
        .sort(),
    ).toEqual(SEEDED_TAX_RATES.map((r) => key(r)).sort());
  });

  it('seeds Switzerland without the special rate (accommodation)', async () => {
    const ch = taxable('CH', 'Europe/Zurich');
    expect(
      await service.allowedFor(ch, new Date('2026-12-05T12:00:00Z')),
    ).toEqual([
      { rate: 8.1, labelKey: 'standard' },
      { rate: 2.6, labelKey: 'reduced' },
      { rate: 0, labelKey: 'exempt' },
    ]);
    expect(
      await service.allowedFor(ch, new Date('2023-12-31T12:00:00Z')),
    ).toEqual([{ rate: 0, labelKey: 'zero' }]);
  });

  it('two reduced rates per country, the higher first (BE)', async () => {
    expect(
      (
        await service.allowedFor(
          taxable('BE', 'Europe/Brussels'),
          new Date('2026-12-05T12:00:00Z'),
        )
      ).map((o) => o.rate),
    ).toEqual([21, 12, 6, 0]);
  });

  it('enforces the unique key (country, label_key, rate, valid_from)', async () => {
    await expect(
      ds.query(
        `INSERT INTO tax_rates (country, rate, label_key, valid_from)
         VALUES ('DE', 19, 'standard', '2007-01-01')`,
      ),
    ).rejects.toThrow();
  });

  describe('admin create and close', () => {
    const admin = { id: '00000000-0000-0000-0000-000000000001' } as never;
    const client = { ipAddress: '127.0.0.1' };
    let admins: TaxRatesAdminService;

    beforeAll(async () => {
      admins = new TaxRatesAdminService(ds);
      await ds.query(
        `INSERT INTO users (id, email, password_hash, first_name, last_name)
         VALUES ($1, 'tax-admin@example.org', 'x', 'Test', 'Admin')
         ON CONFLICT DO NOTHING`,
        [(admin as { id: string }).id],
      );
    });

    afterAll(async () => {
      await ds.query(`DELETE FROM tax_rates WHERE country = 'LI'`);
      await ds.query(
        `DELETE FROM admin_audit_logs WHERE resource_type = 'tax_rate'`,
      );
      await ds.query(`DELETE FROM users WHERE email = 'tax-admin@example.org'`);
    });

    it('creates a successor against the real null-handling and closes the open row', async () => {
      const first = await ds.query<{ id: string }[]>(
        `INSERT INTO tax_rates (country, rate, label_key, valid_from)
         VALUES ('LI', 8.1, 'standard', '2024-01-01') RETURNING id`,
      );
      const created = await admins.create(
        {
          country: 'LI',
          rate: 8.5,
          labelKey: 'standard',
          validFrom: '2099-01-01',
          replacesId: first[0].id,
        },
        admin,
        client,
      );
      const rows = await ds.getRepository(TaxRate).find({
        where: { country: 'LI', labelKey: 'standard' },
        order: { validFrom: 'ASC' },
      });
      expect(rows.map((r) => [Number(r.rate), r.validTo])).toEqual([
        [8.1, '2099-01-01'],
        [8.5, null],
      ]);
      expect(rows[1].replacesId).toBe(first[0].id);
      await expect(
        admins.create(
          {
            country: 'LI',
            rate: 9,
            labelKey: 'standard',
            validFrom: '2100-01-01',
          },
          admin,
          client,
        ),
      ).rejects.toMatchObject({ response: { reason: 'TAX_RATE_INVALID' } });
      const closed = await admins.close(
        created.id,
        { validTo: '2100-01-01' },
        admin,
        client,
      );
      expect(closed.validTo).toBe('2100-01-01');
    });
  });
});
