import {
  columnsFor,
  csvRows,
  ORDER_COLUMNS,
  type OrderExportRow,
} from './orders-export.service';

/*
 * Waehrung der Organisation in der Datei „Bestellungen“. EUR-Zeilen:
 * Waehrung EUR.
 */
const row = (overrides: Partial<OrderExportRow> = {}): OrderExportRow => ({
  id: 'o-1',
  order_number: 'SF-0042',
  daily_number: 42,
  created_at: new Date('2026-07-11T18:04:58Z'),
  status: 'completed',
  payment_status: 'paid',
  source: 'pos',
  fulfillment_type: 'table_service',
  table_number: 'A03',
  subtotal: '12.33',
  discount_amount: '0.00',
  pfand_total: '0.00',
  tip_amount: '0.00',
  total: '12.33',
  paid_amount: '12.33',
  refunded_amount: '0.00',
  tax_total: '1.97',
  is_test: false,
  customer_name: null,
  notes: null,
  closed_without_payment_at: null,
  event_name: 'Sommerfest',
  device_name: 'Kasse 1',
  waiter_name: null,
  payment_methods: ['cash'],
  payment_providers: null,
  payment_references: null,
  refund_references: null,
  item_count: 3,
  ...overrides,
});

const headers = ORDER_COLUMNS.map((c) => c.header);
const cell = (line: string, header: string) =>
  line.replace(/\r\n$/, '').split(';')[headers.indexOf(header)];

describe('orders CSV: currency', () => {
  it('appends Währung at the end (EUR column positions unchanged)', () => {
    expect(headers.slice(headers.indexOf('Zahlungsreferenz') + 1)).toEqual([
      'Zwischensumme',
      'Rabatt',
      'Pfand',
      'Trinkgeld',
      'Gesamt',
      'Bezahlt',
      'Erstattet',
      'Erstattungsreferenz',
      'Enthaltene MwSt',
      'Testbestellung',
      'Gastname',
      'Anmerkung',
      'Währung',
    ]);
  });

  it('EUR rows: Währung EUR', () => {
    const line = csvRows(ORDER_COLUMNS, [row()], { orderOnly: false });
    expect(cell(line, 'Währung')).toBe('EUR');
    expect(cell(line, 'Gesamt')).toBe('12,33');
  });

  it('CHF rows: Währung CHF', () => {
    const line = csvRows(ORDER_COLUMNS, [row()], {
      orderOnly: false,
      currency: 'CHF',
    });
    expect(cell(line, 'Währung')).toBe('CHF');
    expect(cell(line, 'Gesamt')).toBe('12,33');
  });

  it('orders_only: no currency column', () => {
    const columns = columnsFor(ORDER_COLUMNS, true).map((c) => c.header);
    expect(columns).not.toContain('Währung');
  });
});
