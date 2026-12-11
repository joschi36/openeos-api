import type { DataSource } from 'typeorm';

import { AdminAuditLog } from '../../database/entities/admin-audit-log.entity';
import { Event } from '../../database/entities/event.entity';
import { Organization } from '../../database/entities/organization.entity';
import { PfandType } from '../../database/entities/pfand-type.entity';
import { Product } from '../../database/entities/product.entity';
import { TaxRate } from '../../database/entities/tax-rate.entity';
import { TokenType } from '../../database/entities/token-type.entity';
import { TaxRateSuccessionJob } from './tax-rate-succession.job';

const rate = (o: Partial<TaxRate>) =>
  ({ validTo: null, labelKey: 'standard', ...o }) as TaxRate;

const RATES = [
  rate({
    id: 'a',
    country: 'CH',
    rate: 8.1,
    validFrom: '2024-01-01',
    validTo: '2030-01-01',
  }),
  rate({
    id: 'b',
    country: 'CH',
    rate: 8.5,
    validFrom: '2030-01-01',
    replacesId: 'a',
  }),
  rate({
    id: 'c',
    country: 'CH',
    rate: 2.6,
    labelKey: 'reduced',
    validFrom: '2024-01-01',
  }),
  rate({
    id: 'd',
    country: 'DE',
    rate: 19,
    validFrom: '2007-01-01',
    validTo: '2031-01-01',
  }),
  rate({
    id: 'e',
    country: 'DE',
    rate: 20,
    validFrom: '2031-01-01',
    replacesId: 'd',
  }),
];

function setup(
  rates: TaxRate[] = RATES,
  extra: { products?: { id: string; eventId: string; taxRate: number }[] } = {},
) {
  const orgs = [
    { id: 'ch', country: 'CH', settings: { timezone: 'Europe/Zurich' } },
    { id: 'de', country: 'DE', settings: {} },
    { id: 'be', country: 'BE', settings: {} },
    { id: 'se', country: 'SE', settings: {} },
  ];
  const events = [
    { id: 'ev-ch', organizationId: 'ch' },
    { id: 'ev-de', organizationId: 'de' },
    { id: 'ev-be', organizationId: 'be' },
    { id: 'ev-se', organizationId: 'se' },
  ];
  const products = extra.products ?? [
    { id: 'p1', eventId: 'ev-ch', taxRate: 8.1 },
    { id: 'p2', eventId: 'ev-ch', taxRate: 2.6 },
    { id: 'p3', eventId: 'ev-de', taxRate: 19 },
  ];
  const pfand = [
    { id: 'f1', organizationId: 'ch', vatRate: 8.1 },
    { id: 'f2', organizationId: 'de', vatRate: 19 },
  ];
  const tokens = [
    { id: 't1', organizationId: 'ch', vatRate: 8.1 },
    { id: 't2', organizationId: 'ch', vatRate: null },
  ];
  const orderItems = [{ id: 'oi', taxRate: 8.1 }];
  const audit: Record<string, unknown>[] = [];

  const tables = new Map<unknown, Record<string, unknown>[]>([
    [Product, products],
    [PfandType, pfand],
    [TokenType, tokens],
  ]);
  const val = (v: unknown) =>
    v && typeof v === 'object' && 'value' in v
      ? (v as { value: unknown }).value
      : v;
  const manager = {
    find: jest.fn(
      (entity: unknown, { where }: { where: { organizationId: string } }) =>
        Promise.resolve(
          entity === Event
            ? events.filter((e) => e.organizationId === where.organizationId)
            : [],
        ),
    ),
    update: jest.fn(
      (
        entity: unknown,
        where: Record<string, unknown>,
        set: Record<string, unknown>,
      ) => {
        const hits = (tables.get(entity) ?? []).filter((r) =>
          Object.entries(where).every(([k, v]) => {
            if (v === null || v === undefined)
              throw new Error(`Null value in ${k}`);
            const x = val(v);
            if (Array.isArray(x)) return x.includes(r[k]);
            if (typeof x === 'string') return r[k] === x;
            return r[k] !== null && Number(r[k]) === Number(x);
          }),
        );
        hits.forEach((r) => Object.assign(r, set));
        return Promise.resolve({ affected: hits.length });
      },
    ),
    insert: jest.fn((entity: unknown, value: Record<string, unknown>) => {
      if (entity === AdminAuditLog) audit.push(value);
      return Promise.resolve();
    }),
  };
  const orgLookups: (string | undefined)[] = [];
  const dataSource = {
    transaction: (cb: (m: typeof manager) => Promise<unknown>) => cb(manager),
    getRepository: (entity: unknown) => ({
      find: ({ where }: { where?: { country?: string } } = {}) => {
        if (entity === Organization) orgLookups.push(where?.country);
        return Promise.resolve(
          entity === TaxRate
            ? rates
            : entity === Organization
              ? orgs.filter((o) => o.country === where?.country)
              : [],
        );
      },
    }),
  } as unknown as DataSource;
  const lock = {
    runExclusive: (_n: string, job: () => Promise<void>) => job(),
  };
  return {
    job: new TaxRateSuccessionJob(dataSource, lock as never),
    products,
    pfand,
    tokens,
    orderItems,
    audit,
    orgLookups,
  };
}

describe('TaxRateSuccessionJob', () => {
  it('does nothing before the successor valid_from — and loads no organization', async () => {
    const { job, products, audit, orgLookups } = setup();
    await job.run(new Date('2029-12-30T12:00:00Z'));
    expect(products[0].taxRate).toBe(8.1);
    expect(audit).toHaveLength(0);
    expect(orgLookups).toEqual([]);
  });

  it('the day before (UTC) already looks at CH, where it may be the new day; DE stays unloaded', async () => {
    const { job, products, orgLookups } = setup();
    await job.run(new Date('2029-12-31T12:00:00Z'));
    expect(orgLookups).toEqual(['CH']);
    // In Europe/Zurich ist es noch der 31.: nichts verschoben.
    expect(products[0].taxRate).toBe(8.1);
  });

  it('seeded rates only (no declared successor): no organization is loaded', async () => {
    const seedOnly = RATES.filter((r) => !r.replacesId).map((r) => ({
      ...r,
      validTo: null,
    })) as TaxRate[];
    const { job, orgLookups, audit } = setup(seedOnly);
    await job.run(new Date('2035-06-01T12:00:00Z'));
    expect(orgLookups).toEqual([]);
    expect(audit).toHaveLength(0);
  });

  it('moves CH rows at the org-local date, leaves DE and order items', async () => {
    const { job, products, pfand, tokens, orderItems, audit } = setup();
    // 23:30 UTC on 2029-12-31 is already 2030-01-01 in Europe/Zurich
    await job.run(new Date('2029-12-31T23:30:00Z'));
    expect(products.map((p) => p.taxRate)).toEqual([8.5, 2.6, 19]);
    expect(pfand.map((p) => p.vatRate)).toEqual([8.5, 19]);
    expect(tokens.map((t) => t.vatRate)).toEqual([8.5, null]);
    expect(orderItems[0].taxRate).toBe(8.1);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'tax_rate_succeeded',
      organizationId: 'ch',
      adminUserId: null,
      ipAddress: 'system',
      details: {
        changes: [
          {
            country: 'CH',
            labelKey: 'standard',
            from: 8.1,
            to: 8.5,
            products: 1,
            pfandTypes: 1,
            tokenTypes: 1,
          },
        ],
      },
    });
  });

  it('is idempotent', async () => {
    const { job, products, audit } = setup();
    const at = new Date('2030-01-02T00:00:00Z');
    await job.run(at);
    await job.run(at);
    expect(products.map((p) => p.taxRate)).toEqual([8.5, 2.6, 19]);
    expect(audit).toHaveLength(1);
  });

  it('A to B to A: ends on A and a second run changes nothing', async () => {
    const chain = [
      rate({
        id: '1',
        country: 'DE',
        rate: 19,
        validFrom: '2007-01-01',
        validTo: '2020-07-01',
      }),
      rate({
        id: '2',
        country: 'DE',
        rate: 16,
        validFrom: '2020-07-01',
        validTo: '2021-01-01',
        replacesId: '1',
      }),
      rate({
        id: '3',
        country: 'DE',
        rate: 19,
        validFrom: '2021-01-01',
        replacesId: '2',
      }),
    ];
    const products = [
      { id: 'a', eventId: 'ev-de', taxRate: 19 },
      { id: 'b', eventId: 'ev-de', taxRate: 16 },
    ];
    const { job, products: rows, audit } = setup(chain, { products });
    const at = new Date('2026-12-05T12:00:00Z');
    await job.run(at);
    await job.run(at);
    await job.run(at);
    expect(rows.map((p) => p.taxRate)).toEqual([19, 19]);
    expect(audit).toHaveLength(1);
  });

  it('never moves a rate that is currently valid under another label', async () => {
    const rates = [
      rate({
        id: '1',
        country: 'DE',
        rate: 7,
        labelKey: 'reduced',
        validFrom: '2007-01-01',
        validTo: '2020-01-01',
      }),
      rate({
        id: '2',
        country: 'DE',
        rate: 5,
        labelKey: 'reduced',
        validFrom: '2020-01-01',
        replacesId: '1',
      }),
      rate({
        id: '3',
        country: 'DE',
        rate: 7,
        labelKey: 'special',
        validFrom: '2020-01-01',
      }),
    ];
    const products = [{ id: 'a', eventId: 'ev-de', taxRate: 7 }];
    const { job, products: rows, audit } = setup(rates, { products });
    await job.run(new Date('2026-12-05T12:00:00Z'));
    expect(rows[0].taxRate).toBe(7);
    expect(audit).toHaveLength(0);
  });

  it('treats the first later row after a gap as successor (CH special 3.8)', async () => {
    const rates = [
      rate({
        id: '1',
        country: 'CH',
        rate: 3.8,
        labelKey: 'special',
        validFrom: '2024-01-01',
        validTo: '2028-01-01',
      }),
      rate({
        id: '2',
        country: 'CH',
        rate: 3.5,
        labelKey: 'special',
        validFrom: '2029-01-01',
        replacesId: '1',
      }),
    ];
    const products = [{ id: 'a', eventId: 'ev-ch', taxRate: 3.8 }];
    const { job, products: rows } = setup(rates, { products });
    await job.run(new Date('2029-06-01T12:00:00Z'));
    expect(rows[0].taxRate).toBe(3.5);
  });

  describe('declared successors only (BE/SE)', () => {
    const be = (o: Partial<TaxRate>) =>
      rate({ country: 'BE', labelKey: 'reduced', ...o });
    const se = (o: Partial<TaxRate>) =>
      rate({ country: 'SE', labelKey: 'reduced', ...o });

    it('BE: a parallel 6 next to 12 never moves anything', async () => {
      const rates = [
        be({ id: '1', rate: 12, validFrom: '2024-01-01' }),
        be({
          id: '2',
          rate: 6,
          validFrom: '2024-01-01',
          validTo: '2026-01-01',
        }),
      ];
      const products = [
        { id: 'a', eventId: 'ev-be', taxRate: 12 },
        { id: 'b', eventId: 'ev-be', taxRate: 6 },
      ];
      const { job, products: rows, audit } = setup(rates, { products });
      await job.run(new Date('2026-12-05T12:00:00Z'));
      expect(rows.map((p) => p.taxRate)).toEqual([12, 6]);
      expect(audit).toHaveLength(0);
    });

    it('SE: extending the temporary 6 (replacesNone) moves no 12 % row', async () => {
      const rates = [
        se({ id: '1', rate: 12, validFrom: '2024-01-01' }),
        se({
          id: '2',
          rate: 6,
          validFrom: '2026-04-01',
          validTo: '2028-01-01',
        }),
        se({ id: '3', rate: 6, validFrom: '2028-01-01' }),
      ];
      const products = [
        { id: 'a', eventId: 'ev-se', taxRate: 12 },
        { id: 'b', eventId: 'ev-se', taxRate: 6 },
      ];
      const { job, products: rows, audit } = setup(rates, { products });
      await job.run(new Date('2028-02-01T12:00:00Z'));
      expect(rows.map((p) => p.taxRate)).toEqual([12, 6]);
      expect(audit).toHaveLength(0);
    });

    it('SE: replacing 12 via replacesId moves only that rate', async () => {
      const rates = [
        se({
          id: '1',
          rate: 12,
          validFrom: '2024-01-01',
          validTo: '2028-01-01',
        }),
        se({
          id: '2',
          rate: 6,
          validFrom: '2026-04-01',
          validTo: '2030-01-01',
        }),
        se({ id: '3', rate: 13, validFrom: '2028-01-01', replacesId: '1' }),
      ];
      const products = [
        { id: 'a', eventId: 'ev-se', taxRate: 12 },
        { id: 'b', eventId: 'ev-se', taxRate: 6 },
      ];
      const { job, products: rows } = setup(rates, { products });
      await job.run(new Date('2028-02-01T12:00:00Z'));
      expect(rows.map((p) => p.taxRate)).toEqual([13, 6]);
    });
  });
});
