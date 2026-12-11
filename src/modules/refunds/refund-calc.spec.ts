import { OrderItemStatus } from '../../database/entities/order-item.entity';
import type { OrderItem } from '../../database/entities/order-item.entity';
import {
  allocateRefund,
  amountComposition,
  compositionTotal,
  displayStatusOf,
  goodsCentsByRate,
  itemsRefund,
  largestGoodsRate,
  orderComposition,
  pfandSum,
  refundTaxLines,
  scaleComposition,
  serviceFeeOf,
  subtractComposition,
  roundingRateOf,
  steppedItemsRefund,
} from './refund-calc';
import { vatRulesFor } from '../../common/vat/country-vat-rules';

const DE = vatRulesFor('DE');

function item(
  over: Partial<OrderItem> & { totalPrice: number; quantity: number },
): OrderItem {
  return {
    id: over.id ?? Math.random().toString(36),
    unitPrice: over.totalPrice / over.quantity,
    optionsPrice: 0,
    taxRate: 19,
    status: OrderItemStatus.PENDING,
    depositAmount: 0,
    refundedQuantity: 0,
    ...over,
  } as OrderItem;
}

describe('refund-calc', () => {
  const burger = item({ id: 'b', quantity: 3, totalPrice: 30, taxRate: 19 });
  const pils = item({
    id: 'p',
    quantity: 2,
    totalPrice: 8,
    taxRate: 19,
    depositAmount: 2,
  });
  const water = item({ id: 'w', quantity: 1, totalPrice: 2, taxRate: 7 });
  const items = [burger, pils, water];
  // 40 Ware - 4 Rabatt + 4 Pfand + 1 Trinkgeld = 41
  const order = { discountAmount: 4, tipAmount: 1, total: 41 };

  it('splits an order into goods per rate, deposit and tip (exact total)', () => {
    const c = orderComposition(items, order);
    expect(pfandSum(c)).toBe(400);
    // Bestand ohne Satz: Pfand nicht steuerbar (0 %), wie vor 2026-11.
    expect([...c.pfand.entries()]).toEqual([[0, 400]]);
    expect(c.tip).toBe(100);
    expect(c.goods.get(19)).toBe(3420); // 38 * 0.9
    expect(c.goods.get(7)).toBe(180); // 2 * 0.9
    expect(compositionTotal(c)).toBe(4100);
  });

  it('ignores cancelled items', () => {
    const c = orderComposition(
      [
        ...items,
        item({
          quantity: 1,
          totalPrice: 99,
          status: OrderItemStatus.CANCELLED,
        }),
      ],
      order,
    );
    expect(compositionTotal(c)).toBe(4100);
  });

  it('refunds items with their share of the discount plus deposit', () => {
    const { lines, composition } = itemsRefund(
      items,
      [{ item: pils, quantity: 1 }],
      order.discountAmount,
      true,
    );
    expect(lines[0].goods).toBe(360); // 4.00 * 0.9
    expect(lines[0].deposit).toBe(200);
    expect(compositionTotal(composition)).toBe(560);
  });

  it('can leave the deposit out', () => {
    const { composition } = itemsRefund(
      items,
      [{ item: pils, quantity: 2 }],
      order.discountAmount,
      false,
    );
    expect(pfandSum(composition)).toBe(0);
    expect(compositionTotal(composition)).toBe(720);
  });

  it('a free amount reduces goods first, proportionally per rate', () => {
    const remaining = orderComposition(items, order);
    const c = amountComposition(remaining, 1000);
    expect(compositionTotal(c)).toBe(1000);
    expect(pfandSum(c)).toBe(0);
    expect(c.tip).toBe(0);
    expect(c.goods.get(19)! + c.goods.get(7)!).toBe(1000);
    expect(c.goods.get(7)).toBe(50); // 180/3600 of 1000
  });

  it('a free amount beyond the goods takes deposit, then tip', () => {
    const remaining = orderComposition(items, order);
    const c = amountComposition(remaining, 3900);
    expect(pfandSum(c)).toBe(300);
    expect(c.tip).toBe(0);
    expect(compositionTotal(c)).toBe(3900);
  });

  it('scales a composition exactly (rounding goes to the last part)', () => {
    const c = scaleComposition(orderComposition(items, order), 1001);
    expect(compositionTotal(c)).toBe(1001);
  });

  it('subtracts compositions per rate', () => {
    const a = orderComposition(items, order);
    const diff = subtractComposition(a, a);
    expect(compositionTotal(diff)).toBe(0);
  });

  it('tax lines are negative and only for taxable orgs', () => {
    const c = orderComposition(items, order);
    expect(refundTaxLines(c, undefined, null, DE)).toEqual([]);
    expect(refundTaxLines(c, true, null, DE)).toEqual([]);
    const lines = refundTaxLines(c, false, null, DE);
    expect(lines).toEqual([
      { rate: 19, gross: -34.2, tax: -5.46, net: -28.74 },
      { rate: 7, gross: -1.8, tax: -0.12, net: -1.68 },
    ]);
  });

  describe('allocateRefund', () => {
    const payments = [
      {
        id: 'old',
        refundable: 1000,
        isProvider: false,
        createdAt: new Date(1),
      },
      { id: 'new', refundable: 500, isProvider: true, createdAt: new Date(2) },
    ];
    it('takes the newest payment first', () => {
      expect(allocateRefund(payments, 700)).toEqual([
        { paymentId: 'new', amount: 500 },
        { paymentId: 'old', amount: 200 },
      ]);
    });
    it('respects a chosen payment', () => {
      expect(allocateRefund(payments, 700, 'old')).toEqual([
        { paymentId: 'old', amount: 700 },
      ]);
      expect(allocateRefund(payments, 700, 'new')).toBeNull();
    });
    it('fails when the payments do not cover the amount', () => {
      expect(allocateRefund(payments, 1600)).toBeNull();
    });
  });

  describe('displayStatusOf', () => {
    const base = {
      status: 'in_progress',
      paymentStatus: 'paid',
      total: 10,
      paidAmount: 10,
      refundedAmount: 0,
    };
    it.each([
      [{}, 'in_kitchen'],
      [{ status: 'ready' }, 'ready'],
      [{ status: 'completed' }, 'completed'],
      [{ paymentStatus: 'unpaid', paidAmount: 0 }, 'unpaid'],
      [{ paymentStatus: 'partly_paid', paidAmount: 4 }, 'unpaid'],
      [{ status: 'cancelled' }, 'cancelled'],
      [{ status: 'completed', refundedAmount: 3 }, 'partly_refunded'],
      [{ status: 'completed', refundedAmount: 10 }, 'refunded'],
      [{ status: 'cancelled', refundedAmount: 10 }, 'cancelled'],
      [{ paymentStatus: 'unpaid', total: 0, paidAmount: 0 }, 'in_kitchen'],
    ])('%j -> %s', (over, expected) => {
      expect(displayStatusOf({ ...base, ...over })).toBe(expected);
    });

    it.each([
      [{ paymentStatus: 'unpaid', paidAmount: 0 }, 'in_kitchen'],
      [{ paymentStatus: 'unpaid', paidAmount: 0, status: 'ready' }, 'ready'],
      [
        { paymentStatus: 'unpaid', paidAmount: 0, status: 'completed' },
        'completed',
      ],
      [{ paymentStatus: 'unpaid', status: 'cancelled' }, 'cancelled'],
    ])('order-only mode (no „unpaid“): %j -> %s', (over, expected) => {
      expect(displayStatusOf({ ...base, ...over }, { orderOnly: true })).toBe(
        expected,
      );
    });
  });
});

describe('refund-calc: Pfand mit Steuersatz (ab 2026-11)', () => {
  const beer = item({
    id: 'beer',
    quantity: 2,
    totalPrice: 8,
    taxRate: 19,
    depositAmount: 2,
    depositTaxRate: 19,
  });
  const soup = item({
    id: 'soup',
    quantity: 1,
    totalPrice: 5,
    taxRate: 7,
    depositAmount: 1,
    depositTaxRate: 7,
  });
  // 13 Ware + 4 Pfand (19 %) + 1 Pfand (7 %) = 18
  const order = { discountAmount: 0, tipAmount: 0, total: 18 };

  it('keeps the deposit per VAT rate', () => {
    const c = orderComposition([beer, soup], order);
    expect(c.pfand.get(19)).toBe(400);
    expect(c.pfand.get(7)).toBe(100);
    expect(compositionTotal(c)).toBe(1800);
  });

  it('tax lines include the deposit at its rate', () => {
    const c = orderComposition([beer, soup], order);
    expect(refundTaxLines(c, false, null, DE)).toEqual([
      // 8 + 4 = 12 brutto, 12 * 19 / 119 = 1.92
      { rate: 19, gross: -12, tax: -1.92, net: -10.08 },
      // 5 + 1 = 6 brutto, 6 * 7 / 107 = 0.39
      { rate: 7, gross: -6, tax: -0.39, net: -5.61 },
    ]);
    // Kleinunternehmer: keine MwSt.
    expect(refundTaxLines(c, true, null, DE)).toEqual([]);
  });

  it('a discount reduces goods only, the deposit stays whole', () => {
    const c = orderComposition([beer, soup], {
      discountAmount: 1.3,
      tipAmount: 0,
      total: 16.7,
    });
    expect(pfandSum(c)).toBe(500);
    expect(c.goods.get(19)! + c.goods.get(7)!).toBe(1170);
  });

  it('a free amount beyond the goods takes the deposit proportionally per rate', () => {
    const c = amountComposition(orderComposition([beer, soup], order), 1800);
    expect(c.pfand.get(19)).toBe(400);
    expect(c.pfand.get(7)).toBe(100);
  });

  it('item refunds carry the deposit at the rate of the item', () => {
    const { composition } = itemsRefund(
      [beer, soup],
      [{ item: beer, quantity: 1 }],
      0,
      true,
    );
    expect([...composition.pfand.entries()]).toEqual([[19, 200]]);
  });
});

/*
 * Laenderregeln (Design §4a) und Normalsatz des Landes statt fester 19 %.
 */
describe('refund-calc with the country of the organization', () => {
  it('CH: a tips-only refund carries no VAT, even with tip shares', () => {
    const c = { goods: new Map(), pfand: new Map(), tip: 300 };
    expect(
      refundTaxLines(c, false, new Map([[8.1, 300]]), vatRulesFor('CH')),
    ).toEqual([]);
    // DE: Trinkgeld an den Verein mindert das Entgelt.
    expect(
      refundTaxLines(c, false, new Map([[19, 300]]), vatRulesFor('DE')),
    ).toEqual([{ rate: 19, gross: -3, tax: -0.48, net: -2.52 }]);
  });

  it('CH: a Pfand refund carries no VAT; goods keep theirs', () => {
    const c = {
      goods: new Map([[8.1, 500]]),
      pfand: new Map([[8.1, 200]]),
      tip: 0,
    };
    expect(refundTaxLines(c, false, null, vatRulesFor('CH'))).toEqual([
      { rate: 8.1, gross: -5, tax: -0.37, net: -4.63 },
    ]);
    expect(refundTaxLines(c, false, null, DE)).toEqual([
      { rate: 8.1, gross: -7, tax: -0.52, net: -6.48 },
    ]);
  });

  it('service fee: the stored rate; legacy orders without one stay at 19 %', () => {
    expect(serviceFeeOf({ serviceFee: 1, serviceFeeTaxRate: 8.1 })).toEqual({
      amount: 1,
      rate: 8.1,
    });
    expect(serviceFeeOf({ serviceFee: 1, serviceFeeTaxRate: null })).toEqual({
      amount: 1,
      rate: 19,
    });
  });
});

describe('largestGoodsRate / roundingRateOf (shared rounding rule)', () => {
  const line = (totalPrice: number, taxRate: number, status = 'pending') =>
    ({ totalPrice, taxRate, status }) as unknown as OrderItem;

  it('goods in cents after discount, rates in item order, cancelled items ignored', () => {
    const goods = goodsCentsByRate(
      [
        line(6, 7),
        line(10, 19),
        line(50, 19, OrderItemStatus.CANCELLED),
        line(4, 7),
      ],
      2,
    );
    // Faktor 0,9: 5,40 + 3,60 @ 7 %, 9,00 @ 19 %.
    expect([...goods.entries()]).toEqual([
      [7, 900],
      [19, 900],
    ]);
  });

  it('largest share wins; on a tie the rate of the first item', () => {
    expect(
      largestGoodsRate(
        new Map([
          [7, 900],
          [19, 900],
        ]),
      ),
    ).toBe(7);
    expect(
      largestGoodsRate(
        new Map([
          [7, 900],
          [19, 901],
        ]),
      ),
    ).toBe(19);
    expect(largestGoodsRate(new Map())).toBeUndefined();
    expect(roundingRateOf([line(5, 2.6), line(5, 8.1)], 0)).toBe(2.6);
  });
});

describe('roundingRateOf: fixed item order for ties (createdAt, then id)', () => {
  const at = (iso: string) => new Date(iso);
  const line = (id: string, taxRate: number, createdAt?: Date) =>
    ({
      id,
      totalPrice: 5,
      taxRate,
      status: 'pending',
      createdAt,
    }) as unknown as OrderItem;

  it('does not depend on the order the items were loaded in', () => {
    const first = line('b-item', 8.1, at('2026-12-05T10:00:00Z'));
    const later = line('a-item', 2.6, at('2026-12-05T10:05:00Z'));
    expect(roundingRateOf([first, later], 0)).toBe(8.1);
    expect(roundingRateOf([later, first], 0)).toBe(8.1);
  });

  it('same time (one round): the smaller id comes first', () => {
    const t = at('2026-12-05T10:00:00Z');
    const a = line('0b6a3c2e-0000-4000-8000-000000000001', 2.6, t);
    const b = line('7d0c7a52-0000-4000-8000-000000000002', 8.1, t);
    expect(roundingRateOf([b, a], 0)).toBe(2.6);
    expect(roundingRateOf([a, b], 0)).toBe(2.6);
  });

  it('without createdAt/id (hand-built items) the given order stays', () => {
    const plain = (taxRate: number) =>
      ({ totalPrice: 5, taxRate, status: 'pending' }) as unknown as OrderItem;
    expect(roundingRateOf([plain(8.1), plain(2.6)], 0)).toBe(8.1);
    expect(roundingRateOf([plain(2.6), plain(8.1)], 0)).toBe(2.6);
  });
});

describe('steppedItemsRefund (CHF 0.05: each refund on the step, the last takes the rest)', () => {
  const CHF = 5;
  const EUR = 1;
  // 4.32 + 4.32 + 3.68 = 12.32 → 12.30 (Rundung −0.02), Review Focus 3.
  const make = (prices = [4.32, 4.32, 3.68], deposit = 0) =>
    prices.map((price, index) =>
      item({
        id: `item-${index + 1}`,
        quantity: 1,
        totalPrice: price,
        taxRate: 8.1,
        depositAmount: deposit,
      }),
    );
  const order = (total: number, tipAmount = 0) => ({
    discountAmount: 0,
    tipAmount,
    total,
  });

  /** Erstattet eine Position wie der Dienst und zaehlt die Menge hoch (Cent). */
  function refund(
    all: OrderItem[],
    target: OrderItem,
    o: ReturnType<typeof order>,
    stepCents: number,
    includeDeposit = false,
  ): number {
    const selections = [{ item: target, quantity: 1 }];
    const natural = itemsRefund(all, selections, 0, includeDeposit);
    const stepped = steppedItemsRefund(
      all,
      selections,
      natural.composition,
      o,
      stepCents,
    );
    target.refundedQuantity = (target.refundedQuantity || 0) + 1;
    return compositionTotal(stepped);
  }

  it('CHF: 4.30, 4.30, then the last refund takes the remainder 3.70 (sum 12.30)', () => {
    const all = make();
    const o = order(12.3);
    const amounts = all.map((target) => refund(all, target, o, CHF));
    expect(amounts).toEqual([430, 430, 370]);
    expect(amounts.reduce((a, b) => a + b, 0)).toBe(1230);
  });

  it('CHF: a tip is never refunded with the items (sum = total − tip)', () => {
    const all = make();
    const o = order(13.3, 1);
    const amounts = all.map((target) => refund(all, target, o, CHF));
    expect(amounts).toEqual([430, 430, 370]);
  });

  it('CHF: running sum stays below the value of the refunded items until the last', () => {
    // 4.33 + 4.33 + 3.69 = 12.35, keine Rundung.
    const all = make([4.33, 4.33, 3.69]);
    const o = order(12.35);
    const amounts = all.map((target) => refund(all, target, o, CHF));
    expect(amounts).toEqual([430, 435, 370]);
  });

  it('CHF: deposits are refunded as they are; only goods are rounded', () => {
    const all = make([4.32, 4.32, 3.68], 2);
    // 12.32 + 6.00 Pfand = 18.32 → 18.30
    const o = order(18.3);
    const amounts = all.map((target) => refund(all, target, o, CHF, true));
    expect(amounts).toEqual([630, 630, 570]);
  });

  it('EUR (step 0.01): amounts are unchanged (4.32, 4.32, 3.68)', () => {
    const all = make();
    const o = order(12.32);
    const amounts = all.map((target) => refund(all, target, o, EUR));
    expect(amounts).toEqual([432, 432, 368]);
  });
});

describe('steppedItemsRefund with an order discount and partial quantities (CHF)', () => {
  const CHF = 5;

  /** Erstattet `quantity` Stueck einer Position wie der Dienst (Cent). */
  function refund(
    all: OrderItem[],
    target: OrderItem,
    quantity: number,
    o: { discountAmount: number; tipAmount: number; total: number },
  ): number {
    const selections = [{ item: target, quantity }];
    const natural = itemsRefund(all, selections, o.discountAmount, false);
    const stepped = steppedItemsRefund(
      all,
      selections,
      natural.composition,
      o,
      CHF,
    );
    target.refundedQuantity = (target.refundedQuantity || 0) + quantity;
    return compositionTotal(stepped);
  }

  const discounted = () => {
    // 2 x 4.50 + 2 x 14.00 = 37.00, Rabatt 5.00 -> 32.00 (auf dem Schritt).
    const small = item({
      id: 'small',
      quantity: 2,
      totalPrice: 9,
      taxRate: 8.1,
    });
    const big = item({ id: 'big', quantity: 2, totalPrice: 28, taxRate: 8.1 });
    return { small, big, all: [small, big] };
  };

  it('discount 5.00: 3.85 + 3.90 + 24.25 = 32.00', () => {
    const { small, big, all } = discounted();
    const o = { discountAmount: 5, tipAmount: 0, total: 32 };
    // 4.50 * 32/37 = 3.89 -> 3.85; zusammen 7.78 -> 7.75, also 3.90;
    // der Rest (beide 14.00) begleicht: 32.00 - 7.75 = 24.25.
    const amounts = [
      refund(all, small, 1, o),
      refund(all, small, 1, o),
      refund(all, big, 2, o),
    ];
    expect(amounts).toEqual([385, 390, 2425]);
    expect(amounts.reduce((a, b) => a + b, 0)).toBe(3200);
  });

  it('discount and tip, single pieces in mixed order: sum = total - tip', () => {
    const { small, big, all } = discounted();
    const o = { discountAmount: 5, tipAmount: 2, total: 34 };
    const amounts = [
      refund(all, big, 1, o),
      refund(all, small, 1, o),
      refund(all, big, 1, o),
      refund(all, small, 1, o),
    ];
    expect(amounts).toEqual([1210, 390, 1210, 390]);
    for (const amount of amounts) expect(amount % CHF).toBe(0);
    expect(amounts.reduce((a, b) => a + b, 0)).toBe(3400 - 200);
  });

  it('partial quantities with order rounding and tip: sum = total - tip', () => {
    // 3 x 4.33 + 3.69 = 16.68 -> 16.70 (Rundung +0.02), Trinkgeld 1.00.
    const beer = item({
      id: 'beer',
      quantity: 3,
      totalPrice: 12.99,
      taxRate: 8.1,
    });
    const soup = item({
      id: 'soup',
      quantity: 1,
      totalPrice: 3.69,
      taxRate: 2.6,
    });
    const all = [beer, soup];
    const o = { discountAmount: 0, tipAmount: 1, total: 17.7 };
    const amounts = [
      refund(all, beer, 1, o),
      refund(all, beer, 2, o),
      refund(all, soup, 1, o),
    ];
    expect(amounts).toEqual([430, 865, 375]);
    for (const amount of amounts) expect(amount % CHF).toBe(0);
    expect(amounts.reduce((a, b) => a + b, 0)).toBe(1770 - 100);
  });
});
