import type { User } from '../../database/entities';
import { ReportExportFormat } from './dto';
import { countsOnly, ReportsService } from './reports.service';

/*
 * Berichte fuer Schweizer Organisationen (Design §3, §4a): Rundungssumme
 * als eigene Zahl, Pfand als eingenommen/ausgezahlt/offen statt in der
 * MWST, Trinkgeld kein Entgelt. Servicegebuehren ohne gespeicherten Satz
 * (Bestand) stehen wie bisher bei 19 %. Deutsche Berichte bleiben, wie sie
 * waren (Rundung 0).
 */

type Respond = (selects: string[], kind: 'one' | 'many' | 'count') => unknown;

/** Query-Builder-Attrappe: merkt sich die SELECTs und fragt `respond`. */
function chain(respond: Respond) {
  const selects: string[] = [];
  const qb: Record<string | symbol, unknown> = new Proxy(
    {},
    {
      get(_target, key) {
        if (key === 'then') return undefined;
        if (key === 'getRawOne')
          return () => Promise.resolve(respond(selects, 'one'));
        if (key === 'getRawMany')
          return () => Promise.resolve(respond(selects, 'many'));
        if (key === 'getCount')
          return () => Promise.resolve(respond(selects, 'count'));
        if (key === 'getQuery') return () => 'SELECT 1';
        if (key === 'getParameters') return () => ({});
        return (...args: unknown[]) => {
          if (key === 'select' || key === 'addSelect' || key === 'groupBy') {
            const [first, alias] = args;
            selects.push(
              ...(Array.isArray(first)
                ? first.map(String)
                : [
                    typeof alias === 'string'
                      ? `${String(first)} AS ${alias}`
                      : String(first),
                  ]),
            );
          }
          return qb;
        };
      },
    },
  );
  return qb;
}

const user = { id: 'user-1' } as User;
const has = (selects: string[], text: string) =>
  selects.some((s) => s.includes(text));

function setup(country: 'CH' | 'DE', respond: Respond) {
  const repo = () => ({ createQueryBuilder: () => chain(respond) });
  const orders = {
    ...repo(),
    manager: {
      createQueryBuilder: () => chain(respond),
      query: jest.fn(() => Promise.resolve([])),
    },
  };
  const organizations = {
    findOne: jest.fn(() =>
      Promise.resolve({
        id: 'org-1',
        country,
        settings: {
          vatExempt: false,
          currency: country === 'CH' ? 'CHF' : 'EUR',
        },
      }),
    ),
  };
  const members = {
    findOne: jest.fn(() => Promise.resolve({ role: 'admin' })),
  };
  const none = undefined as never;
  const service = new ReportsService(
    orders as never,
    repo() as never,
    none,
    none,
    none,
    none,
    repo() as never,
    members as never,
    none,
    none,
    none,
    { get: () => undefined } as never,
    organizations as never,
  );
  return { service };
}

describe('sales report: rounding total and Swiss Pfand', () => {
  const respond =
    (rounding: string): Respond =>
    (selects, kind) => {
      if (kind === 'count') return 1;
      if (has(selects, '"totalRevenue"'))
        return {
          totalRevenue: '120.35',
          totalOrders: '10',
          averageOrderValue: '12.035',
          pfandCollected: '20.00',
          roundingTotal: rounding,
        };
      if (has(selects, 'pfandReturned')) return { pfandReturned: '6.00' };
      if (has(selects, 'totalItems')) return { totalItems: '30' };
      return null;
    };

  it('CHF: roundingTotal and pfand { collected, refunded, net }', async () => {
    const { service } = setup('CH', respond('0.15'));
    const report = await service.getSalesReport('org-1', {}, user);
    expect(report.roundingTotal).toBe(0.15);
    expect(report.pfand).toEqual({ collected: 20, refunded: 6, net: 14 });
  });

  it('EUR: unchanged apart from roundingTotal 0', async () => {
    const { service } = setup('DE', respond('0'));
    const report = await service.getSalesReport('org-1', {}, user);
    expect(report).toEqual({
      totalRevenue: 120.35,
      totalOrders: 10,
      averageOrderValue: 12.035,
      totalItemsSold: 30,
      pfandCollected: 20,
      pfandReturned: 6,
      pfandBalance: 14,
      cancelledOrders: 1,
      cancellationRate: (1 / 11) * 100,
      roundingTotal: 0,
    });
    expect(report).not.toHaveProperty('pfand');
  });

  it('CSV export: the Swiss Pfand ledger as flat columns', async () => {
    const { service } = setup('CH', respond('0.15'));
    const file = await service.exportReport(
      'org-1',
      'sales',
      {},
      ReportExportFormat.CSV,
      user,
    );
    const [header, line] = file.data.split('\n');
    const cells = Object.fromEntries(
      header.split(',').map((h, i) => [h, line.split(',')[i]]),
    );
    expect(cells).toMatchObject({
      roundingTotal: '0.15',
      'pfand.collected': '20',
      'pfand.refunded': '6',
      'pfand.net': '14',
    });
    expect(file.data).not.toContain('[object Object]');
  });

  it('orders_only: neither rounding nor Pfand ledger', () => {
    expect(
      countsOnly({
        totalOrders: 3,
        roundingTotal: 0.05,
        pfand: { collected: 2, refunded: 0, net: 2 },
      }),
    ).toEqual({ totalOrders: 3 });
  });
});

describe('VAT report by country', () => {
  const feeSelects: string[] = [];
  const goodsSelects: string[] = [];
  const respond =
    (country: 'CH' | 'DE'): Respond =>
    (selects) => {
      if (has(selects, 'employeeTip'))
        return [
          {
            orderId: 'o1',
            rate: country === 'CH' ? '8.1' : '19',
            gross: '20.00',
            tip: '2.00',
            employeeTip: '0',
          },
        ];
      if (has(selects, 'serviceFee)') && has(selects, 'COALESCE')) {
        feeSelects.push(...selects);
        return [{ rate: country === 'CH' ? '8.1' : '19', gross: '1.00' }];
      }
      if (has(selects, 'depositTaxRate'))
        return [{ rate: country === 'CH' ? '0' : '19', gross: '4.00' }];
      if (has(selects, 'rf.metadata')) return [];
      if (has(selects, 'ret.lines'))
        return [
          {
            lines: [
              {
                unitAmount: 2,
                quantity: 1,
                vatRate: country === 'CH' ? 0 : 19,
              },
            ],
          },
        ];
      if (has(selects, 'AS rounding'))
        return country === 'CH'
          ? [
              {
                orderId: 'o1',
                rounding: '0.05',
                discount: '0',
                rate: '8.1',
                totalPrice: '20.00',
                createdAt: new Date('2026-12-01T12:00:00Z'),
                itemId: 'i1',
              },
              {
                orderId: 'o1',
                rounding: '0.05',
                discount: '0',
                rate: '2.6',
                totalPrice: '10.00',
                createdAt: new Date('2026-12-01T12:00:00Z'),
                itemId: 'i2',
              },
            ]
          : [];
      if (has(selects, 'item.taxRate')) {
        goodsSelects.push(...selects);
        return country === 'CH'
          ? [
              { rate: '8.1', gross: '20.00' },
              { rate: '2.6', gross: '10.00' },
            ]
          : [{ rate: '19', gross: '20.00' }];
      }
      return [];
    };

  beforeEach(() => {
    feeSelects.length = 0;
    goodsSelects.length = 0;
  });

  it('CH: tips outside VAT, no Pfand, fee at its stored rate (legacy fallback 19 as everywhere), rounding at the largest share', async () => {
    const { service } = setup('CH', respond('CH'));
    const report = await service.getVatReport('org-1', {}, user);
    expect(feeSelects.join(' ')).toContain(
      'COALESCE(order.serviceFeeTaxRate, 19)',
    );
    // Rundung steht nicht anteilig in der Ware, sondern beim groessten Satz.
    expect(goodsSelects.join(' ')).toContain('order.roundingAmount');
    expect(report.rows.map((r) => [r.rate, r.goods, r.tips])).toEqual([
      [8.1, 21.05, 0],
      [2.6, 10, 0],
    ]);
    expect(report.total.deposits).toBe(0);
    expect(report.total.depositReturns).toBe(0);
    expect(report.total.tips).toBe(0);
    expect(report.employeeTips).toBe(2);
  });

  it('DE: unchanged — club tips taxable, Pfand at its rate, fee fallback 19', async () => {
    const { service } = setup('DE', respond('DE'));
    const report = await service.getVatReport('org-1', {}, user);
    expect(feeSelects.join(' ')).toContain(', 19)');
    expect(report.rows).toEqual([
      expect.objectContaining({
        rate: 19,
        goods: 21,
        deposits: 4,
        depositReturns: -2,
        tips: 2,
        gross: 25,
      }),
    ]);
    expect(report.employeeTips).toBe(0);
  });
});
