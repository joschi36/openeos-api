import { CURRENCIES, isOnStep } from '../../common/currency';
import { DE_VAT_RULES, vatRulesFor } from '../../common/vat/country-vat-rules';
import {
  OrderItem,
  OrderItemStatus,
} from '../../database/entities/order-item.entity';
import { Order, PaymentStatus } from '../../database/entities/order.entity';
import { DeviceApiController } from '../devices/device-api.controller';
import { buildReceiptTax, orderTaxTotal } from '../print-jobs/receipt-tax.util';
import { recalcOrderTotals } from '../refunds/refunds.service';
import {
  applyOrderRounding,
  applyRoundingDelta,
  payableBeforeRounding,
} from './order-totals';
import { OrdersService } from './orders.service';

jest.mock('uuid', () => ({
  v4: () => jest.requireActual<typeof import('crypto')>('crypto').randomUUID(),
}));

const CHF = CURRENCIES.CHF;
const EUR = CURRENCIES.EUR;

function item(
  totalPrice: number,
  taxRate: number,
  extra: Partial<OrderItem> = {},
): OrderItem {
  return {
    totalPrice,
    taxRate,
    quantity: 1,
    depositAmount: 0,
    status: OrderItemStatus.PENDING,
    ...extra,
  } as OrderItem;
}

function order(extra: Partial<Order> = {}): Order {
  return {
    subtotal: 0,
    discountAmount: 0,
    pfandTotal: 0,
    serviceFee: 0,
    tipAmount: 0,
    total: 0,
    roundingAmount: 0,
    ...extra,
  } as Order;
}

describe('payableBeforeRounding', () => {
  it('is goods minus discount plus Pfand plus service fee (no tip)', () => {
    expect(
      payableBeforeRounding({
        subtotal: 10,
        discountAmount: 0.53,
        pfandTotal: 2,
        serviceFee: 0.5,
      }),
    ).toBe(11.97);
  });

  it('treats missing amounts as 0', () => {
    expect(
      payableBeforeRounding({ subtotal: 4.3 } as Pick<
        Order,
        'subtotal' | 'discountAmount' | 'pfandTotal' | 'serviceFee'
      >),
    ).toBe(4.3);
  });
});

describe('applyOrderRounding', () => {
  it('CHF 12.33 → rounding 0.02, total 12.35', () => {
    const o = order({ subtotal: 12.33 });
    applyOrderRounding(o, CHF);
    expect(o.roundingAmount).toBe(0.02);
    expect(o.total).toBe(12.35);
  });

  it('CHF: the tip comes after the rounding', () => {
    const o = order({ subtotal: 12.33, tipAmount: 1 });
    applyOrderRounding(o, CHF);
    expect(o.roundingAmount).toBe(0.02);
    expect(o.total).toBe(13.35);
  });

  it.each([
    [12.32, -0.02, 12.3],
    [12.33, 0.02, 12.35],
    [12.325, 0.02, 12.35],
    [12.35, 0, 12.35],
    [0.02, -0.02, 0],
  ])('CHF %p → rounding %p, total %p', (subtotal, rounding, total) => {
    const o = order({ subtotal });
    applyOrderRounding(o, CHF);
    expect(o.roundingAmount).toBe(rounding);
    expect(o.total).toBe(total);
  });

  it('CHF: rounds discount, Pfand and service fee together', () => {
    const o = order({
      subtotal: 10,
      discountAmount: 0.53,
      pfandTotal: 2,
      serviceFee: 0.5,
    });
    applyOrderRounding(o, CHF);
    expect(o.roundingAmount).toBe(-0.02);
    expect(o.total).toBe(11.95);
  });

  it('EUR 12.33 is a no-op: rounding 0, total 12.33', () => {
    const o = order({ subtotal: 12.33, tipAmount: 1 });
    applyOrderRounding(o, EUR);
    expect(o.roundingAmount).toBe(0);
    expect(o.total).toBe(13.33);
  });
});

describe('applyRoundingDelta', () => {
  it('EUR: leaves a drifted total exactly as the caller set it', () => {
    // total passt nicht zu den Teilen (aeltere/importierte Bestellung).
    const o = order({ subtotal: 9, discountAmount: 1, total: 9.3 });
    applyRoundingDelta(o, EUR);
    expect(o.roundingAmount).toBe(0);
    expect(o.total).toBe(9.3);
  });

  it('CHF: moves total by the change of the rounding only', () => {
    // Vorher 4.32 → 4.30 (Rundung −0.02); Rabatt 0.50 → 3.82 → 3.80.
    const o = order({
      subtotal: 4.32,
      discountAmount: 0.5,
      roundingAmount: -0.02,
      total: 3.8,
    });
    applyRoundingDelta(o, CHF);
    expect(o.roundingAmount).toBe(-0.02);
    expect(o.total).toBe(3.8);

    // 3.66 − 0.53 = 3.13 → 3.15 (Rundung +0.02), vorher −0.01.
    const p = order({
      subtotal: 3.66,
      discountAmount: 0.53,
      roundingAmount: -0.01,
      total: 3.12,
    });
    applyRoundingDelta(p, CHF);
    expect(p.roundingAmount).toBe(0.02);
    expect(p.total).toBe(3.15);
  });

  it('CHF: equals applyOrderRounding when total is built from the parts', () => {
    const parts = {
      subtotal: 12.33,
      discountAmount: 0.4,
      pfandTotal: 2,
      tipAmount: 1,
    };
    const full = order(parts);
    applyOrderRounding(full, CHF);
    // Gleiche Bestellung, total mit der alten Rundung fortgeschrieben.
    const delta = order({ ...parts, roundingAmount: 0.02, total: 14.95 });
    applyRoundingDelta(delta, CHF);
    expect(delta).toMatchObject({
      roundingAmount: full.roundingAmount,
      total: full.total,
    });
  });
});

describe('rounding in the VAT computation', () => {
  const ch = vatRulesFor('CH');

  it('allocates the rounding to the rate with the largest gross', () => {
    const items = [item(10, 8.1), item(2.33, 2.6)];
    const tax = buildReceiptTax(items, 0, false, ch, null, null, 0.02);
    expect(tax.tax_lines).toEqual([
      // 10,02 * 8,1 / 108,1 = 0,75
      { rate: 8.1, gross: 10.02, tax: 0.75, net: 9.27 },
      { rate: 2.6, gross: 2.33, tax: 0.06, net: 2.27 },
    ]);
    expect(orderTaxTotal(items, 0, false, ch, null, 0.02)).toBe(0.81);
  });

  it('negative rounding lowers the largest share', () => {
    const items = [item(4.32, 8.1), item(4.32, 8.1), item(3.68, 2.6)];
    const tax = buildReceiptTax(items, 0, false, ch, null, null, -0.02);
    expect(tax.tax_lines?.[0]).toMatchObject({ rate: 8.1, gross: 8.62 });
    expect(tax.tax_lines?.[1]).toMatchObject({ rate: 2.6, gross: 3.68 });
  });

  it('CH: Pfand is outside VAT and never decides the largest share', () => {
    // 8,1 %: 5,00 Ware + 10,00 Pfand (keine MWST); 2,6 %: 6,00 Ware.
    const items = [
      item(5, 8.1, { depositAmount: 10, depositTaxRate: 8.1 }),
      item(6, 2.6),
    ];
    const tax = buildReceiptTax(items, 0, false, ch, null, null, 0.02);
    expect(tax.tax_lines).toEqual([
      { rate: 8.1, gross: 5, tax: 0.37, net: 4.63 },
      { rate: 2.6, gross: 6.02, tax: 0.15, net: 5.87 },
    ]);
  });

  it('rounding 0 leaves the result exactly as before', () => {
    const items = [
      item(11.9, 19, { depositAmount: 2, depositTaxRate: 19 }),
      item(10.7, 7),
    ];
    const tip = { amount: 1, toClub: true };
    const fee = { amount: 0.5, rate: 19 };
    expect(
      buildReceiptTax(items, 2.26, false, DE_VAT_RULES, tip, fee, 0),
    ).toEqual(buildReceiptTax(items, 2.26, false, DE_VAT_RULES, tip, fee));
    expect(orderTaxTotal(items, 2.26, false, DE_VAT_RULES, fee, 0)).toBe(
      orderTaxTotal(items, 2.26, false, DE_VAT_RULES, fee),
    );
  });

  it('VAT-exempt organizations still show no VAT', () => {
    expect(
      buildReceiptTax([item(12.33, 8.1)], 0, true, ch, null, null, 0.02),
    ).toEqual({});
  });
});

/*
 * Beide recalculateOrderTotals (Verwaltung und Kasse) und der Storno in
 * refunds.service runden CHF-Bestellungen.
 */
type Recalc = (this: unknown, ...args: unknown[]) => Promise<void>;
const recalcOf = (prototype: object) =>
  (prototype as { recalculateOrderTotals: Recalc }).recalculateOrderTotals;

function swissSelf(current: Order) {
  const saved: Order[] = [];
  return {
    saved,
    orderRepository: {
      findOne: jest.fn(() => Promise.resolve(current)),
      save: jest.fn((o: Order) => {
        saved.push({ ...o } as Order);
        return Promise.resolve(o);
      }),
    },
    organizationRepository: {
      findOne: jest.fn(() =>
        Promise.resolve({
          id: 'org-1',
          country: 'CH',
          settings: { vatExempt: false, currency: 'CHF' },
        }),
      ),
    },
  };
}

function swissOrder(extra: Partial<Order> = {}): Order {
  return {
    id: 'order-1',
    organizationId: 'org-1',
    discountAmount: 0,
    tipAmount: 0,
    paidAmount: 0,
    items: [
      item(4.32, 8.1, { id: 'i1' } as Partial<OrderItem>),
      item(4.32, 8.1, { id: 'i2' } as Partial<OrderItem>),
      item(3.68, 2.6, { id: 'i3' } as Partial<OrderItem>),
    ],
    ...extra,
  } as unknown as Order;
}

describe('OrdersService.recalculateOrderTotals (CHF)', () => {
  it('stores the rounding line and a total on the 0.05 step', async () => {
    const self = swissSelf(swissOrder({ tipAmount: 1 }));
    await recalcOf(OrdersService.prototype).call(self, 'order-1');
    const saved = self.saved[0];
    expect(saved.subtotal).toBe(12.32);
    expect(saved.roundingAmount).toBe(-0.02);
    expect(saved.total).toBe(13.3);
    // VAT of the rounding at 8,1 %: 8,62 → 0,65; 3,68 @ 2,6 → 0,09.
    expect(saved.taxTotal).toBe(0.74);
  });

  it('Review Focus 2: cancelling an item on a partly paid order re-rounds; open balance on step and ≥ 0', async () => {
    // 12,32 → 12,30 (Rundung −0,02), 4,30 schon bezahlt; Position 3
    // (3,68, unbezahlt) wird an der Kasse storniert.
    const current = swissOrder({
      paidAmount: 4.3,
      paymentStatus: PaymentStatus.PARTLY_PAID,
    } as Partial<Order>);
    current.items[0].paidQuantity = 1;
    current.items[2].status = OrderItemStatus.CANCELLED;
    const self = swissSelf(current);

    await recalcOf(OrdersService.prototype).call(self, 'order-1');

    const saved = self.saved[0];
    // 8,64 → 8,65
    expect(saved.roundingAmount).toBe(0.01);
    expect(saved.total).toBe(8.65);
    const open = Math.round((saved.total - saved.paidAmount) * 100) / 100;
    expect(open).toBe(4.35);
    expect(isOnStep(open, CHF.roundingStep)).toBe(true);
    expect(open).toBeGreaterThanOrEqual(0);
  });
});

describe('DeviceApiController.recalculateOrderTotals (CHF)', () => {
  it('rounds with the currency passed in from the order creation', async () => {
    const self = swissSelf(swissOrder());
    const manager = {
      findOne: self.orderRepository.findOne,
      save: self.orderRepository.save,
    };
    await recalcOf(DeviceApiController.prototype).call(
      self,
      manager,
      'order-1',
      false,
      vatRulesFor('CH'),
      CHF,
    );
    expect(self.saved[0]).toMatchObject({ roundingAmount: -0.02, total: 12.3 });
    expect(self.saved[0].taxTotal).toBe(0.74);
  });

  it('EUR: no rounding', async () => {
    const self = swissSelf(swissOrder());
    const manager = {
      findOne: self.orderRepository.findOne,
      save: self.orderRepository.save,
    };
    await recalcOf(DeviceApiController.prototype).call(
      self,
      manager,
      'order-1',
      false,
      DE_VAT_RULES,
      EUR,
    );
    expect(self.saved[0]).toMatchObject({ roundingAmount: 0, total: 12.32 });
  });
});

describe('recalcOrderTotals after a cancellation (refunds.service)', () => {
  it('Review Focus 2: partly paid CHF order, item cancelled → re-rounded, open balance on step and ≥ 0', () => {
    const o = swissOrder({ paidAmount: 4.3 } as Partial<Order>);
    const items = o.items;
    items[0].paidQuantity = 1;
    recalcOrderTotals(o, items, false, vatRulesFor('CH'), CHF);
    expect(o).toMatchObject({ roundingAmount: -0.02, total: 12.3 });

    items[2].status = OrderItemStatus.CANCELLED;
    recalcOrderTotals(o, items, false, vatRulesFor('CH'), CHF);

    expect(o.roundingAmount).toBe(0.01);
    expect(o.total).toBe(8.65);
    const open = Math.round((o.total - o.paidAmount) * 100) / 100;
    expect(isOnStep(open, CHF.roundingStep)).toBe(true);
    expect(open).toBeGreaterThanOrEqual(0);
    // MWST mit Rundung: 8,65 @ 8,1 % = 0,65.
    expect(o.taxTotal).toBe(0.65);
  });

  it('EUR: totals as before, rounding 0', () => {
    const o = swissOrder();
    recalcOrderTotals(o, o.items, false, DE_VAT_RULES, CURRENCIES.EUR);
    expect(o).toMatchObject({ roundingAmount: 0, total: 12.32 });
  });
});
