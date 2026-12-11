import { CURRENCIES } from '../../common/currency';
import {
  OrderItem,
  OrderItemStatus,
} from '../../database/entities/order-item.entity';
import { Order } from '../../database/entities/order.entity';
import { DeviceApiController } from '../devices/device-api.controller';
import { EventsShopCheckoutController } from '../events/events-shop-checkout.controller';
import { buildReceiptTax, orderTaxTotal } from '../print-jobs/receipt-tax.util';
import { OrdersService } from './orders.service';
import { DE_VAT_RULES, vatRulesFor } from '../../common/vat/country-vat-rules';
import { seededTaxRatesService } from '../tax-rates/testing/seeded-tax-rates';

jest.mock('uuid', () => ({
  v4: () => jest.requireActual<typeof import('crypto')>('crypto').randomUUID(),
}));

function item(
  totalPrice: number,
  taxRate: number,
  extra: Partial<OrderItem> = {},
) {
  return {
    totalPrice,
    taxRate,
    quantity: 1,
    depositAmount: 0,
    status: OrderItemStatus.PENDING,
    ...extra,
  } as OrderItem;
}

describe('orderTaxTotal', () => {
  const items = [item(11.9, 19), item(10.7, 7)];

  it('is the VAT contained in the gross prices', () => {
    // Not 11.90 * 19 % + 10.70 * 7 % = 3.01.
    expect(orderTaxTotal(items, 0, false, DE_VAT_RULES)).toBe(2.6);
  });

  it('matches the receipt for the same order', () => {
    expect(orderTaxTotal(items, 11.3, false, DE_VAT_RULES)).toBe(
      buildReceiptTax(items, 11.3, false, DE_VAT_RULES).tax_amount,
    );
  });

  it('spreads the discount proportionally', () => {
    expect(orderTaxTotal(items, 11.3, false, DE_VAT_RULES)).toBe(1.3);
  });

  it('is 0 unless the organization is explicitly not VAT-exempt', () => {
    expect(orderTaxTotal(items, 0, true, DE_VAT_RULES)).toBe(0);
    expect(orderTaxTotal(items, 0, undefined, DE_VAT_RULES)).toBe(0);
  });
});

describe('Pfand im Entgelt (2026-11)', () => {
  // Bier 4,00 + Pfand 2,00 (19 %), Suppe 5,35 + Pfand 1,07 (7 %).
  const items = [
    item(4, 19, { depositAmount: 2, depositTaxRate: 19 }),
    item(5.35, 7, { depositAmount: 1.07, depositTaxRate: 7 }),
  ];

  it('adds the deposit to the VAT line of its rate', () => {
    expect(buildReceiptTax(items, 0, false, DE_VAT_RULES)).toEqual({
      // 6,00 * 19 / 119 = 0,96; 6,42 * 7 / 107 = 0,42
      tax_amount: 1.38,
      tax_lines: [
        { rate: 19, gross: 6, tax: 0.96, net: 5.04 },
        { rate: 7, gross: 6.42, tax: 0.42, net: 6 },
      ],
    });
  });

  it('a discount reduces the goods, never the deposit', () => {
    const tax = buildReceiptTax(
      [item(10, 19, { quantity: 2, depositAmount: 1, depositTaxRate: 19 })],
      5,
      false,
      DE_VAT_RULES,
    );
    // 10 - 5 Rabatt + 2 Pfand = 7 brutto zu 19 %
    expect(tax.tax_lines).toEqual([
      { rate: 19, gross: 7, tax: 1.12, net: 5.88 },
    ]);
  });

  it('keeps old positions (no deposit rate stored) as before: deposit not taxable', () => {
    const legacy = [item(4, 19, { depositAmount: 2 })];
    expect(buildReceiptTax(legacy, 0, false, DE_VAT_RULES).tax_lines).toEqual([
      { rate: 19, gross: 4, tax: 0.64, net: 3.36 },
    ]);
  });

  it('shows no VAT for VAT-exempt organizations (Kleinunternehmer)', () => {
    expect(buildReceiptTax(items, 0, true, DE_VAT_RULES)).toEqual({});
    expect(buildReceiptTax(items, 0, undefined, DE_VAT_RULES)).toEqual({});
    expect(orderTaxTotal(items, 0, true, DE_VAT_RULES)).toBe(0);
  });
});

/*
 * recalculateOrderTotals exists twice (OrdersService and
 * DeviceApiController). Both must store the same totals.
 */
type Recalc = (this: unknown, ...args: unknown[]) => Promise<void>;
const recalcOf = (prototype: object) =>
  (prototype as { recalculateOrderTotals: Recalc }).recalculateOrderTotals;

describe.each([
  [
    'OrdersService',
    (self: object, _manager: object, id: string) =>
      recalcOf(OrdersService.prototype).call(self, id),
  ],
  [
    // Laeuft in der Transaktion der Bestellanlage (EntityManager).
    'DeviceApiController',
    (self: object, manager: object, id: string, vatExempt?: boolean) =>
      recalcOf(DeviceApiController.prototype).call(
        self,
        manager,
        id,
        vatExempt,
        vatRulesFor('DE'),
        CURRENCIES.EUR,
      ),
  ],
])('%s.recalculateOrderTotals', (_name, invoke) => {
  function run(order: Order, vatExempt: boolean | undefined) {
    const saved: Order[] = [];
    const self = {
      orderRepository: {
        findOne: jest.fn(() => Promise.resolve(order)),
        save: jest.fn((o: Order) => {
          saved.push({ ...o } as Order);
          return Promise.resolve(o);
        }),
      },
      organizationRepository: {
        findOne: jest.fn(() =>
          Promise.resolve({ id: 'org-1', settings: { vatExempt } }),
        ),
      },
    };
    const manager = {
      findOne: self.orderRepository.findOne,
      save: self.orderRepository.save,
    };
    return invoke(self, manager, order.id, vatExempt).then(() => saved[0]);
  }

  function order(): Order {
    return {
      id: 'order-1',
      organizationId: 'org-1',
      discountAmount: 2.26,
      tipAmount: 1,
      items: [
        item(11.9, 19),
        // Pfand: 2 x 1.00 on top, not taxable.
        item(10.7, 7, { quantity: 2, depositAmount: 1 }),
        item(50, 19, { status: OrderItemStatus.CANCELLED }),
      ],
    } as unknown as Order;
  }

  it('stores the contained VAT after the discount, excluding Pfand and tip', async () => {
    const saved = await run(order(), false);

    expect(saved.subtotal).toBe(22.6);
    expect(saved.pfandTotal).toBe(2);
    // 10 % discount: 10.71 @ 19 % -> 1.71, 9.63 @ 7 % -> 0.63.
    expect(saved.taxTotal).toBe(2.34);
    expect(saved.total).toBeCloseTo(22.6 - 2.26 + 1 + 2, 2);
  });

  it('stores 0 for VAT-exempt organizations', async () => {
    const saved = await run(order(), true);
    expect(saved.taxTotal).toBe(0);
  });
});

/*
 * Laenderregeln (Design §4a): bei Schweizer Organisationen zaehlt Pfand
 * nicht zur MWST — beide recalculateOrderTotals reichen die Regeln des
 * Landes der Organisation an orderTaxTotal weiter.
 */
describe('recalculateOrderTotals with a Swiss organization', () => {
  function order(): Order {
    return {
      id: 'order-1',
      organizationId: 'org-1',
      discountAmount: 0,
      tipAmount: 0,
      items: [
        item(5, 8.1, { quantity: 1, depositAmount: 2, depositTaxRate: 8.1 }),
      ],
    } as unknown as Order;
  }

  function self(country: string) {
    const saved: Order[] = [];
    return {
      saved,
      orderRepository: {
        findOne: jest.fn(() => Promise.resolve(order())),
        save: jest.fn((o: Order) => {
          saved.push({ ...o } as Order);
          return Promise.resolve(o);
        }),
      },
      organizationRepository: {
        findOne: jest.fn(() =>
          Promise.resolve({
            id: 'org-1',
            country,
            settings: { vatExempt: false },
          }),
        ),
      },
    };
  }

  it('OrdersService: Pfand excluded for CH, included for DE', async () => {
    const ch = self('CH');
    await recalcOf(OrdersService.prototype).call(ch, 'order-1');
    // 5,00 * 8,1 / 108,1 = 0,37 (ohne die 2,00 Pfand)
    expect(ch.saved[0].taxTotal).toBe(0.37);
    expect(ch.saved[0].total).toBe(7);
    const de = self('DE');
    await recalcOf(OrdersService.prototype).call(de, 'order-1');
    expect(de.saved[0].taxTotal).toBe(0.52);
  });

  it('DeviceApiController: rules passed in from the order creation', async () => {
    const ch = self('CH');
    const manager = {
      findOne: ch.orderRepository.findOne,
      save: ch.orderRepository.save,
    };
    await recalcOf(DeviceApiController.prototype).call(
      ch,
      manager,
      'order-1',
      false,
      vatRulesFor('CH'),
      CURRENCIES.CHF,
    );
    expect(ch.saved[0].taxTotal).toBe(0.37);
  });
});

describe('EventsShopCheckoutController.createOrderFromCheckout', () => {
  async function run(
    vatExempt: boolean | undefined,
    extra: { country?: string | null; realTaxRates?: boolean } = {},
  ) {
    const savedOrders: Order[] = [];
    const savedItems: OrderItem[][] = [];
    const resolved = <T>(value: T) => jest.fn(() => Promise.resolve(value));
    const self = {
      logger: { error: jest.fn(), warn: jest.fn() },
      productRepository: {
        find: resolved([
          { id: 'p-beer', categoryId: null, taxRate: '19.00' },
          { id: 'p-food', categoryId: null, taxRate: 7 },
        ]),
      },
      categoryRepository: { find: resolved([]) },
      organizationRepository: {
        findOne: resolved({
          id: 'org-1',
          country: extra.country,
          settings: { vatExempt },
        }),
      },
      // Echter TaxRatesService ueber den Saetzen der Migration.
      ...(extra.realTaxRates ? { taxRates: seededTaxRatesService() } : {}),
      orderRepository: {
        // saveOrderWithNumbers: lock + MAX queries, then insert.
        manager: {
          transaction: <T>(work: (manager: unknown) => Promise<T>) =>
            work({
              query: resolved([{ max: null }]),
              findOne: resolved({ id: 'org-1', settings: {} }),
              create: (_entity: unknown, o: Partial<Order>) => ({
                id: 'order-1',
                ...o,
              }),
              save: (o: Order) => Promise.resolve(o),
            }),
        },
        create: (o: Partial<Order>) => ({ id: 'order-1', ...o }),
        save: jest.fn((o: Order) => {
          savedOrders.push({ ...o } as Order);
          return Promise.resolve(o);
        }),
      },
      orderItemRepository: {
        create: (i: Partial<OrderItem>) => i,
        save: jest.fn((items: OrderItem[]) => {
          savedItems.push(items);
          return Promise.resolve(items);
        }),
      },
      paymentRepository: {
        create: (p: object) => ({ id: 'pay-1', ...p }),
        save: jest.fn((p: object) => Promise.resolve(p)),
      },
      orderPrintService: {
        handleOrderCreated: resolved(undefined),
        handlePaymentReceived: resolved(undefined),
      },
      gatewayService: { notifyOrderCreated: jest.fn() },
    };
    const checkout = {
      organizationId: 'org-1',
      eventId: 'event-1',
      totalAmount: 23.1,
      serviceFee: 0.5,
      currency: 'EUR',
      email: 'gast@example.org',
      items: [
        { productId: 'p-beer', name: 'Bier', quantity: 1, unitPrice: 11.9 },
        { productId: 'p-food', name: 'Wurst', quantity: 1, unitPrice: 10.7 },
      ],
    };
    const create = (
      EventsShopCheckoutController.prototype as unknown as {
        createOrderFromCheckout: (
          this: unknown,
          c: unknown,
        ) => Promise<{ order: Order }>;
      }
    ).createOrderFromCheckout;
    const { order } = await create.call(self, checkout);
    return {
      order,
      items: savedItems[0],
      notifyOrderCreated: self.gatewayService.notifyOrderCreated,
    };
  }

  it('snapshots the product tax rates and stores the contained VAT', async () => {
    const { order, items } = await run(false);

    expect(items.map((i) => i.taxRate)).toEqual([19, 7]);
    // Goods 1.90 + 0.70; the 0.50 service fee is the club's own service at
    // 19 % (0.08) and is stored on the order as its own line.
    expect(order.taxTotal).toBe(2.68);
    expect(order).toMatchObject({ serviceFee: 0.5, serviceFeeTaxRate: 19 });
  });

  it('stores 0 for VAT-exempt organizations', async () => {
    const { order } = await run(true);
    expect(order.taxTotal).toBe(0);
  });

  it('service fee rate = standard rate of the org country (DE 19, CH 8.1)', async () => {
    const de = await run(false, { country: 'DE', realTaxRates: true });
    expect(de.order).toMatchObject({ serviceFee: 0.5, serviceFeeTaxRate: 19 });
    const ch = await run(false, { country: 'CH', realTaxRates: true });
    expect(ch.order).toMatchObject({ serviceFee: 0.5, serviceFeeTaxRate: 8.1 });
    // 0,50 * 8,1 / 108,1 = 0,04 neben der Ware (19 % / 7 % aus den Produkten).
    expect(ch.order.taxTotal).toBe(2.64);
  });

  it('no country (VAT-liable) and exempt DE orgs keep the 19 % fee rate as before', async () => {
    const noCountry = await run(false, { country: null, realTaxRates: true });
    expect(noCountry.order).toMatchObject({ serviceFeeTaxRate: 19 });
    expect(noCountry.order.taxTotal).toBe(2.68);
    const exempt = await run(true, { country: 'DE', realTaxRates: true });
    expect(exempt.order).toMatchObject({ serviceFeeTaxRate: 19 });
    expect(exempt.order.taxTotal).toBe(0);
  });

  it('announces the guest order to POS devices', async () => {
    const { notifyOrderCreated } = await run(false);
    expect(notifyOrderCreated).toHaveBeenCalledWith(
      'org-1',
      'event-1',
      expect.objectContaining({
        id: 'order-1',
        items: [
          expect.objectContaining({ productName: 'Bier' }),
          expect.objectContaining({ productName: 'Wurst' }),
        ],
      }),
    );
  });
});
