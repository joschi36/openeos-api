import * as path from 'path';
import { DataSource } from 'typeorm';

import { alignOrganizationCurrency } from './align-organization-currency';

/**
 * Auswahl-SQL der Waehrungsangleichung gegen ein echtes Postgres.
 *
 *   TEST_ORDERS_DATABASE_URL=postgres://openeos:openeos@127.0.0.1:5544/openeos_tax_scratch pnpm test align-organization-currency.db
 */
const TEST_DB = process.env.TEST_ORDERS_DATABASE_URL;
const describeWithDb = TEST_DB ? describe : describe.skip;

describeWithDb('alignOrganizationCurrency against Postgres', () => {
  let ds: DataSource;
  const slugs = ['cur-ch-eur', 'cur-de-chf', 'cur-dk-dkk'];

  beforeAll(async () => {
    const name = new URL(TEST_DB!).pathname.replace(/^\//, '');
    if (!/_(test|scratch)$/.test(name)) {
      throw new Error(`Database "${name}" does not end in _test/_scratch`);
    }
    ds = new DataSource({
      type: 'postgres',
      url: TEST_DB,
      entities: [path.join(__dirname, 'entities/*.entity.ts')],
      migrations: [path.join(__dirname, 'migrations/*.ts')],
      migrationsRun: true,
      logging: false,
    });
    await ds.initialize();
  });

  afterAll(async () => {
    if (ds) {
      await ds.query(`DELETE FROM organizations WHERE slug = ANY($1)`, [slugs]);
      await ds.destroy();
    }
  });

  it('aligns CHF/EUR mismatches and leaves DKK untouched (logged only)', async () => {
    const insert = async (
      slug: string,
      country: string,
      currency: string,
    ): Promise<string> => {
      const rows = await ds.query<{ id: string }[]>(
        `INSERT INTO organizations (name, slug, country, support_pin, settings)
         VALUES ($1, $1, $2, '000000', jsonb_build_object('currency', $3::text))
         RETURNING id`,
        [slug, country, currency],
      );
      return rows[0].id;
    };
    const chEur = await insert('cur-ch-eur', 'CH', 'EUR');
    const deChf = await insert('cur-de-chf', 'DE', 'CHF');
    const dkDkk = await insert('cur-dk-dkk', 'DK', 'DKK');

    const logger = { log: jest.fn(), warn: jest.fn() };
    const queryRunner = ds.createQueryRunner();
    try {
      await alignOrganizationCurrency(queryRunner, logger);
    } finally {
      await queryRunner.release();
    }

    const currencyOf = async (id: string) =>
      (
        await ds.query<{ c: string }[]>(
          `SELECT settings->>'currency' AS c FROM organizations WHERE id = $1`,
          [id],
        )
      )[0].c;
    expect(await currencyOf(chEur)).toBe('CHF');
    expect(await currencyOf(deChf)).toBe('EUR');
    expect(await currencyOf(dkDkk)).toBe('DKK');
    expect(logger.warn.mock.calls.join('\n')).toContain(dkDkk);
  });
});
