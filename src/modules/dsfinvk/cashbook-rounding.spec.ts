import { ALL_DEVICES, CashbookService } from './cashbook.service';

/*
 * Kassenbuch: die Rundung (CHF 0.05, Design §3) als eigene Zahl —
 * nachrichtlich, sie steckt schon in den Barzahlungen und aendert den
 * Soll-Bestand nicht. EUR: 0.
 */
function service(rounding: string) {
  const sql: string[] = [];
  const dataSource = {
    query: jest.fn((text: string, _params?: unknown[]) => {
      sql.push(text);
      if (text.includes('rounding_amount'))
        return Promise.resolve([{ v: rounding }]);
      if (text.includes('FROM payments p'))
        return Promise.resolve([{ v: '12.35' }]);
      if (text.includes('FROM cashbook_entries')) return Promise.resolve([]);
      if (text.includes('GROUP BY kind')) return Promise.resolve([]);
      return Promise.resolve([{ v: '0' }]);
    }),
  };
  return {
    sql,
    dataSource,
    cashbook: new CashbookService(
      dataSource as never,
      {} as never,
      {} as never,
      {} as never,
    ),
  };
}

describe('cashbook summary: rounding total', () => {
  it('CHF: rounding of the cash-paid orders, expected cash unchanged', async () => {
    const { cashbook, sql } = service('0.05');
    const { view, expectedCents } = await cashbook.summary(
      'org-1',
      '2026-12-01',
      ALL_DEVICES,
    );
    expect(view.roundingTotal).toBe(0.05);
    expect(view.cashSales).toBe(12.35);
    expect(view.expected).toBe(12.35);
    expect(expectedCents).toBe(1235);
    const query = sql.find((q) => q.includes('rounding_amount'))!;
    expect(query).toContain("payment_method = 'cash'");
    expect(query).toContain('is_test = false');
  });

  it('per device: the same device filter as the cash payments', async () => {
    const { cashbook, dataSource } = service('0.05');
    await cashbook.summary('org-1', '2026-12-01', 'device-1');
    const call = dataSource.query.mock.calls.find(([q]) =>
      q.includes('rounding_amount'),
    )!;
    expect(call[0]).toContain('p.processed_by_device_id = $4');
    expect(call[1]).toEqual([
      'org-1',
      expect.any(Date),
      expect.any(Date),
      'device-1',
    ]);
  });

  it('EUR: 0', async () => {
    const { cashbook } = service('0');
    const { view } = await cashbook.summary('org-1', '2026-12-01', ALL_DEVICES);
    expect(view.roundingTotal).toBe(0);
  });
});
