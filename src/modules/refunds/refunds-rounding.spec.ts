import { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';

import { CURRENCIES } from '../../common/currency';
import { vatRulesFor } from '../../common/vat/country-vat-rules';
import {
  Event,
  Order,
  OrderItem,
  Organization,
  Payment,
  Product,
  Refund,
} from '../../database/entities';
import { OrderItemStatus } from '../../database/entities/order-item.entity';
import {
  OrderStatus,
  PaymentStatus,
} from '../../database/entities/order.entity';
import {
  PaymentMethod,
  PaymentProvider,
  PaymentTransactionStatus,
} from '../../database/entities/payment.entity';
import { planSplitPayment } from '../payments/split-payment';
import { buildReceiptTax } from '../print-jobs/receipt-tax.util';
import { RefundsService, recalcOrderTotals } from './refunds.service';

/*
 * CHF (5 Rappen): Erstattungen nach Positionen liegen auf dem Schritt, die
 * letzte nimmt den Rest (Review Focus 3); Storno des unbezahlten Rests nach
 * gerundeten Teilzahlungen (Task 11 Review). Echte RefundsService-Logik
 * ueber einen Manager im Speicher.
 */

const ORG_ID = '7d0c7a52-4f43-4a3e-9f8e-0f2b8f3f1a11';

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

type Currency = 'CHF' | 'EUR';

function organization(currency: Currency): Organization {
  return {
    id: ORG_ID,
    country: currency === 'CHF' ? 'CH' : 'AT',
    operatingMode: 'full',
    operatingModeLegacy: false,
    tseActive: false,
    settings: { currency, vatExempt: false },
  } as unknown as Organization;
}

function orderItem(
  id: string,
  price: number,
  over: Partial<OrderItem> = {},
): OrderItem {
  return {
    id,
    orderId: 'order-1',
    productId: `product-${id}`,
    productName: `Artikel ${id}`,
    quantity: 1,
    unitPrice: price,
    optionsPrice: 0,
    totalPrice: price,
    taxRate: 8.1,
    status: OrderItemStatus.DELIVERED,
    paidQuantity: 0,
    refundedQuantity: 0,
    depositAmount: 0,
    depositTaxRate: null,
    productionStationId: null,
    ...over,
  } as unknown as OrderItem;
}

interface State {
  order: Order;
  items: OrderItem[];
  payments: Payment[];
  refunds: Refund[];
  organization: Organization;
}

/** Bestellung mit Positionen, Summen wie beim Anlegen (inkl. Rundung). */
function openOrder(
  currency: Currency,
  items: OrderItem[],
  tipAmount = 0,
): Order {
  const order = {
    id: 'order-1',
    organizationId: ORG_ID,
    eventId: null,
    orderNumber: 'A-1',
    status: OrderStatus.IN_PROGRESS,
    paymentStatus: PaymentStatus.UNPAID,
    discountAmount: 0,
    tipAmount,
    serviceFee: 0,
    paidAmount: 0,
    refundedAmount: 0,
    isTest: false,
    closedWithoutPaymentAt: null,
  } as unknown as Order;
  recalcOrderTotals(
    order,
    items,
    false,
    vatRulesFor(currency === 'CHF' ? 'CH' : 'AT'),
    CURRENCIES[currency],
  );
  return order;
}

function cashPayment(id: string, amount: number): Payment {
  return {
    id,
    orderId: 'order-1',
    amount,
    tokenAmount: 0,
    paymentMethod: PaymentMethod.CASH,
    paymentProvider: PaymentProvider.CASH,
    status: PaymentTransactionStatus.CAPTURED,
    createdAt: new Date('2026-12-05T10:00:00Z'),
    processedByWaiterId: null,
  } as unknown as Payment;
}

/** EntityManager im Speicher: genau das, was RefundsService braucht. */
function setup(state: State) {
  const created = new WeakMap<object, unknown>();
  let seq = 0;
  const manager = {
    findOne: (entity: unknown) => {
      if (entity === Order) return Promise.resolve(state.order);
      if (entity === Organization) return Promise.resolve(state.organization);
      if (entity === Event || entity === Product) return Promise.resolve(null);
      throw new Error('unexpected findOne');
    },
    find: (entity: unknown) => {
      if (entity === OrderItem) return Promise.resolve(state.items);
      if (entity === Payment) return Promise.resolve(state.payments);
      if (entity === Refund) return Promise.resolve(state.refunds);
      throw new Error('unexpected find');
    },
    create: (entity: unknown, data: Record<string, unknown>) => {
      const row = { ...data };
      created.set(row, entity);
      return row;
    },
    save: (input: unknown) => {
      if (!Array.isArray(input)) {
        const row = input as Record<string, unknown>;
        const entity = created.get(row);
        if (entity === Refund) {
          row.id = `refund-${++seq}`;
          state.refunds.push(row as unknown as Refund);
        } else if (entity === OrderItem && !row.id) {
          // Storno-Zeile einer Teilmenge.
          row.id = `item-row-${++seq}`;
        }
        // Bestellung, Positionen, Ereignisse: liegen schon im Speicher.
      }
      return Promise.resolve(input);
    },
  };
  const dataSource = {
    transaction: (work: (m: typeof manager) => unknown) =>
      Promise.resolve().then(() => work(manager)),
  } as unknown as DataSource;
  const gateway = {
    notifyOrderUpdated: jest.fn(),
    notifyOrderItemStatusChanged: jest.fn(),
    notifyKitchenOrderCancelled: jest.fn(),
    notifyProductUpdated: jest.fn(),
    sendOpenCashDrawer: jest.fn(),
  };
  const print = {
    printRefundReceipt: jest.fn(() => Promise.resolve(true)),
    printCancellationTickets: jest.fn(() => Promise.resolve()),
  };
  const service = new RefundsService(
    dataSource,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    print as never,
    gateway as never,
    {} as never,
  );
  const actor = {
    organizationId: ORG_ID,
    deviceId: 'device-1',
    deviceName: 'Kasse',
    userId: null,
    actorName: 'Kasse',
    cashDrawerPrinterId: null,
  };
  return { service, actor };
}

const cents = (value: unknown) => Math.round(Number(value) * 100);

describe('Refunds by item with 5-Rappen rounding (Review Focus 3)', () => {
  function paidOrder(currency: Currency, tipAmount = 0): State {
    const items = [
      orderItem('item-1', 4.32),
      orderItem('item-2', 4.32),
      orderItem('item-3', 3.68),
    ];
    const order = openOrder(currency, items, tipAmount);
    order.paidAmount = Number(order.total);
    order.paymentStatus = PaymentStatus.PAID;
    for (const i of items) i.paidQuantity = i.quantity;
    return {
      order,
      items,
      payments: [cashPayment('payment-1', Number(order.total))],
      refunds: [],
      organization: organization(currency),
    };
  }

  async function refundEach(state: State): Promise<number[]> {
    const { service, actor } = setup(state);
    const amounts: number[] = [];
    for (const id of ['item-1', 'item-2', 'item-3']) {
      const outcome = await service.createRefund(actor, 'order-1', {
        mode: 'items',
        items: [{ orderItemId: id, quantity: 1 }],
        reasonCode: 'other',
      } as never);
      amounts.push(
        outcome.refunds.reduce((sum, r) => sum - cents(r.amount), 0),
      );
      // Nie mehr als die Summe ohne Trinkgeld.
      expect(cents(state.order.refundedAmount)).toBeLessThanOrEqual(
        cents(state.order.total) - cents(state.order.tipAmount),
      );
    }
    return amounts;
  }

  it('CHF order 12.30 (4.32, 4.32, 3.68): refunds 4.30, 4.30, 3.70; refunded 12.30', async () => {
    const state = paidOrder('CHF');
    expect(cents(state.order.total)).toBe(1230);
    expect(cents(state.order.roundingAmount)).toBe(-2);
    expect(await refundEach(state)).toEqual([430, 430, 370]);
    expect(cents(state.order.refundedAmount)).toBe(1230);
    expect(state.order.paymentStatus).toBe(PaymentStatus.REFUNDED);
    // Belegzeilen ergeben den Betrag des Belegs.
    for (const refund of state.refunds) {
      const lines = (refund.items ?? []).reduce(
        (sum, l) => sum + cents(l.amount),
        0,
      );
      expect(lines).toBe(cents(refund.amount));
    }
  });

  it('CHF with a tip of 1.00: the items bring back 12.30, never above total − tip', async () => {
    const state = paidOrder('CHF', 1);
    expect(cents(state.order.total)).toBe(1330);
    expect(await refundEach(state)).toEqual([430, 430, 370]);
    expect(cents(state.order.refundedAmount)).toBe(1230);
  });

  it('EUR: refunds are the item values (4.32, 4.32, 3.68)', async () => {
    const state = paidOrder('EUR');
    expect(cents(state.order.total)).toBe(1232);
    expect(await refundEach(state)).toEqual([432, 432, 368]);
    expect(cents(state.order.refundedAmount)).toBe(1232);
  });
});

describe('Cancelling the unpaid rest after rounded split parts (Task 11 review)', () => {
  it('CHF 4.33 + 4.33 paid by item, the unpaid 3.69 cancelled: no refund required', async () => {
    // 4.33 + 4.33 + 3.69 = 12.35 (keine Rundung).
    const items = [
      orderItem('item-1', 4.33, { status: OrderItemStatus.PENDING }),
      orderItem('item-2', 4.33, { status: OrderItemStatus.PENDING }),
      orderItem('item-3', 3.69, { status: OrderItemStatus.PENDING }),
    ];
    const order = openOrder('CHF', items);
    order.items = items;
    const state: State = {
      order,
      items,
      payments: [],
      refunds: [],
      organization: organization('CHF'),
    };
    for (const id of ['item-1', 'item-2']) {
      const item = items.find((i) => i.id === id)!;
      const plan = planSplitPayment(
        order,
        [{ orderItemId: id, quantity: 1 }],
        Number(item.unitPrice),
        CURRENCIES.CHF,
      );
      item.paidQuantity = 1;
      order.paidAmount =
        (cents(order.paidAmount) + Math.round(plan.amount * 100)) / 100;
      state.payments.push(cashPayment(`payment-${id}`, plan.amount));
    }
    // Nie mehr als der gerundete Wert der bezahlten Positionen (8.66 → 8.65).
    expect(cents(order.paidAmount)).toBeLessThanOrEqual(865);

    const { service, actor } = setup(state);
    const outcome = await service.cancelItems(actor, 'order-1', {
      items: [{ orderItemId: 'item-3', quantity: 1 }],
      reasonCode: 'other',
    } as never);

    expect(cents(outcome.order.total)).toBe(865);
    expect(cents(outcome.order.paidAmount)).toBe(865);
    expect(outcome.order.paymentStatus).toBe(PaymentStatus.PAID);
  });
});

describe('Refund composition uses the same tie-break as the receipt', () => {
  it('CHF exact goods tie between two rates: refund VAT puts the rounding where the receipt does', async () => {
    // 5.01 @ 8.1 und 5.01 @ 2.6 → 10.02 → 10.00 (Rundung −0.02); gleich
    // viel Ware je Satz. Geladen in anderer Reihenfolge als angelegt.
    const t = new Date('2026-12-05T10:00:00Z');
    const first = orderItem('0b6a3c2e-0000-4000-8000-000000000001', 5.01, {
      taxRate: 2.6,
      createdAt: t,
    });
    const second = orderItem('7d0c7a52-0000-4000-8000-000000000002', 5.01, {
      taxRate: 8.1,
      createdAt: t,
    });
    const items = [second, first];
    const order = openOrder('CHF', items);
    order.paidAmount = Number(order.total);
    order.paymentStatus = PaymentStatus.PAID;
    for (const i of items) i.paidQuantity = 1;
    const state: State = {
      order,
      items,
      payments: [cashPayment('payment-1', Number(order.total))],
      refunds: [],
      organization: organization('CHF'),
    };
    // Der Bon laedt die Positionen in anderer Reihenfolge als die Erstattung.
    const receipt = buildReceiptTax(
      [first, second],
      0,
      false,
      vatRulesFor('CH'),
      { amount: 0, toClub: true },
      null,
      Number(order.roundingAmount),
    ) as { tax_lines?: { rate: number; gross: number }[] };
    const { service, actor } = setup(state);
    const outcome = await service.createRefund(actor, 'order-1', {
      mode: 'full',
      reasonCode: 'other',
    } as never);
    const refundGross = Object.fromEntries(
      outcome.refunds[0].taxLines.map((l) => [l.rate, -cents(l.gross)]),
    );
    const receiptGross = Object.fromEntries(
      (receipt.tax_lines ?? []).map((l) => [l.rate, cents(l.gross)]),
    );
    expect(refundGross).toEqual(receiptGross);
  });
});

describe('German refunds keep the loader order for the discount remainder (no rounding)', () => {
  it('Wurst 7 % entered before Bier 19 %, ids sorting the other way: the cent goes to 7 % as on the sale', async () => {
    // Eine Runde: gleiche Zeit; die ids sortieren umgekehrt zur Eingabe.
    const t = new Date('2026-12-05T10:00:00Z');
    const wurst = orderItem('f0000000-0000-4000-8000-000000000001', 3.5, {
      taxRate: 7,
      createdAt: t,
      sortOrder: 0,
    });
    const bier = orderItem('00000000-0000-4000-8000-000000000002', 3.5, {
      taxRate: 19,
      createdAt: t,
      sortOrder: 0,
    });
    // Lader: sortOrder, dann createdAt — also Eingabereihenfolge.
    const items = [wurst, bier];
    const order = openOrder('EUR', items);
    order.discountAmount = 0.05;
    recalcOrderTotals(order, items, false, vatRulesFor('DE'), CURRENCIES.EUR);
    expect(cents(order.total)).toBe(695);
    order.paidAmount = Number(order.total);
    order.paymentStatus = PaymentStatus.PAID;
    for (const i of items) i.paidQuantity = 1;
    const state: State = {
      order,
      items,
      payments: [cashPayment('payment-1', Number(order.total))],
      refunds: [],
      organization: {
        ...organization('EUR'),
        country: 'DE',
        operatingModeLegacy: true,
      } as unknown as Organization,
    };
    const { service, actor } = setup(state);
    const outcome = await service.createRefund(actor, 'order-1', {
      mode: 'full',
      reasonCode: 'other',
    } as never);
    const refund = outcome.refunds[0];
    expect(cents(refund.amount)).toBe(-695);
    expect(
      refund.taxLines.map((l) => [l.rate, cents(l.gross), cents(l.tax)]),
    ).toEqual([
      [19, -348, -56],
      [7, -347, -23],
    ]);
    expect(
      (refund.metadata as { composition: { goods: Record<string, number> } })
        .composition.goods,
    ).toEqual({ 19: 348, 7: 347 });
  });
});

describe('Free refund amount in 0.05 steps (CHF)', () => {
  function paid(currency: Currency): State {
    const items = [orderItem('item-1', 4.3), orderItem('item-2', 3.7)];
    const order = openOrder(currency, items);
    order.paidAmount = Number(order.total);
    order.paymentStatus = PaymentStatus.PAID;
    for (const i of items) i.paidQuantity = 1;
    return {
      order,
      items,
      payments: [cashPayment('payment-1', Number(order.total))],
      refunds: [],
      organization: organization(currency),
    };
  }
  const refundAmount = (state: State, amount: number) => {
    const { service, actor } = setup(state);
    return service.createRefund(actor, 'order-1', {
      mode: 'amount',
      amount,
      reasonCode: 'other',
    } as never);
  };

  it('CHF: 2.32 is rejected with AMOUNT_NOT_ON_STEP, nothing is booked', async () => {
    const state = paid('CHF');
    await expect(refundAmount(state, 2.32)).rejects.toMatchObject({
      status: 400,
      response: {
        code: 'AMOUNT_NOT_ON_STEP',
        params: { field: 'amount', step: 0.05 },
      },
    });
    expect(state.refunds).toHaveLength(0);
    expect(cents(state.order.refundedAmount)).toBe(0);
  });

  it('CHF: 2.30 is refunded', async () => {
    const state = paid('CHF');
    await refundAmount(state, 2.3);
    expect(state.refunds).toHaveLength(1);
    expect(cents(state.order.refundedAmount)).toBe(230);
  });

  it('EUR: 2.32 is refunded', async () => {
    const state = paid('EUR');
    await refundAmount(state, 2.32);
    expect(state.refunds).toHaveLength(1);
    expect(cents(state.order.refundedAmount)).toBe(232);
  });
});
