import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { FindOperator } from 'typeorm';
import {
  OrderItem,
  OrderItemStatus,
} from '../../database/entities/order-item.entity';
import {
  Order,
  OrderStatus,
  PaymentStatus,
} from '../../database/entities/order.entity';
import { Organization } from '../../database/entities/organization.entity';
import { Event, EventStatus } from '../../database/entities/event.entity';
import {
  Payment,
  PaymentMethod,
  PaymentProvider,
} from '../../database/entities/payment.entity';
import { TokenType } from '../../database/entities/token-type.entity';
import { TokenTransaction } from '../../database/entities/token-transaction.entity';
import { AdminAuditLog } from '../../database/entities/admin-audit-log.entity';
import { OrderEvent } from '../../database/entities/order-event.entity';
import { BatchPaymentDto, BatchQuoteDto } from './dto/batch-payment.dto';
import {
  PaymentsBatchService,
  amountReceivedFor,
  distributeDiscount,
} from './payments-batch.service';
import { PAYMENT_TRANSACTION_LOCK_NAMESPACE } from './payment-transaction';

const ORG = 'org-1';

type Row = Record<string, unknown> & { id: string };

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});

function matches(value: unknown, condition: unknown): boolean {
  // Transaktions-ID ohne Leerzeichen am Rand (`sameTransactionId`).
  if (condition instanceof FindOperator && condition.type === 'raw') {
    const id: unknown =
      condition.objectLiteralParameters?.providerTransactionId;
    return typeof value === 'string' && value.trim() === id;
  }
  if (condition instanceof FindOperator) {
    if (condition.type !== 'in') throw new Error('operator not faked');
    return (condition.value as unknown as unknown[]).includes(value);
  }
  return value === condition;
}

/** FindOperator einer Bedingung als lesbarer Wert (fuer Vergleiche). */
function plainWhere(where: unknown): unknown {
  if (!where || typeof where !== 'object') return where;
  return Object.fromEntries(
    Object.entries(where).map(([k, v]) => [
      k,
      v instanceof FindOperator
        ? v.type === 'raw'
          ? { raw: v.getSql?.('col'), params: v.objectLiteralParameters }
          : { [v.type]: v.value as unknown }
        : v,
    ]),
  );
}

/** Bestellungen, Positionen, Zahlungen im Speicher; Transaktion mit Rollback. */
class FakeDb {
  orders: Row[] = [];
  items: Row[] = [];
  payments: Row[] = [];
  events: Row[] = [{ id: 'event-1', status: EventStatus.ACTIVE }];
  tokenTypes: Row[] = [];
  tokenTransactions: Row[] = [];
  audits: Record<string, unknown>[] = [];
  orderEvents: Record<string, unknown>[] = [];
  organization: Row = { id: ORG, settings: { vatExempt: false } };
  locks: unknown[] = [];
  /** `payment_transactions`: Organisation|Anbieter|ID je Belastung. */
  claims: string[] = [];
  private seq = 0;

  rowsOf(entity: unknown): Row[] {
    if (entity === Order) return this.orders;
    if (entity === OrderItem) return this.items;
    if (entity === Payment) return this.payments;
    if (entity === Event) return this.events;
    if (entity === TokenType) return this.tokenTypes;
    if (entity === TokenTransaction) return this.tokenTransactions;
    throw new Error('unexpected entity');
  }

  private filter(entity: unknown, where: Record<string, unknown> = {}) {
    return this.rowsOf(entity).filter((row) => this.rowMatches(row, where));
  }

  private rowMatches(row: Row, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([k, v]) => {
      // Relation einer Zahlung: `order: { organizationId }`.
      if (
        k === 'order' &&
        v &&
        typeof v === 'object' &&
        !(v instanceof FindOperator)
      ) {
        const related = this.orders.find((o) => o.id === row.orderId);
        return (
          !!related && this.rowMatches(related, v as Record<string, unknown>)
        );
      }
      return matches(row[k], v);
    });
  }

  manager() {
    const clone = (row: Row) => ({ ...row });
    return {
      findOne: (entity: unknown) =>
        Promise.resolve(entity === Organization ? this.organization : null),
      find: (
        entity: unknown,
        opts: {
          where?: Record<string, unknown>;
          lock?: unknown;
          relations?: string[];
        },
      ) => {
        if (opts.lock) this.locks.push(opts.lock);
        return Promise.resolve(
          this.filter(entity, opts.where).map((row) =>
            opts.relations?.includes('items')
              ? {
                  ...row,
                  items: this.items
                    .filter((i) => i.orderId === row.id)
                    .map(clone),
                }
              : clone(row),
          ),
        );
      },
      // Advisory-Lock je Transaktions-ID (kein Ergebnis); Anspruch auf
      // eine Belastung in `payment_transactions` (ON CONFLICT DO NOTHING).
      query: (sql: string, params: unknown[] = []) => {
        if (!sql.includes('INSERT INTO payment_transactions')) {
          return Promise.resolve([]);
        }
        const key = params.join('|');
        if (this.claims.includes(key)) return Promise.resolve([]);
        this.claims.push(key);
        return Promise.resolve([{ provider_transaction_id: params[2] }]);
      },
      create: (_entity: unknown, data: Record<string, unknown>) => ({
        ...data,
      }),
      save: (input: Row | Row[]) => {
        const list = Array.isArray(input) ? input : [input];
        for (const row of list) {
          const entity =
            'amount' in row && 'paymentMethod' in row
              ? Payment
              : 'productName' in row
                ? OrderItem
                : Order;
          const rows = this.rowsOf(entity);
          if (!row.id) row.id = `pay-${++this.seq}`;
          const index = rows.findIndex((r) => r.id === row.id);
          if (index >= 0) rows[index] = { ...row };
          else rows.push({ ...row });
        }
        return Promise.resolve(input);
      },
    };
  }

  dataSource() {
    return {
      manager: this.manager(),
      getRepository: (entity: unknown) => {
        const into =
          entity === AdminAuditLog
            ? this.audits
            : entity === OrderEvent
              ? this.orderEvents
              : null;
        if (!into) throw new Error('unexpected repository');
        return {
          create: (data: Record<string, unknown>) => ({ ...data }),
          save: (row: Record<string, unknown> | Record<string, unknown>[]) => {
            into.push(...(Array.isArray(row) ? row : [row]));
            return Promise.resolve(row);
          },
        };
      },
      transaction: async (work: (m: unknown) => Promise<unknown>) => {
        const snapshot = JSON.stringify([
          this.orders,
          this.items,
          this.payments,
        ]);
        const claims = [...this.claims];
        try {
          return await work(this.manager());
        } catch (error) {
          [this.orders, this.items, this.payments] = JSON.parse(
            snapshot,
          ) as Row[][];
          this.claims = claims;
          throw error;
        }
      },
    };
  }
}

function order(id: string, extra: Partial<Order> = {}): Row {
  return {
    id,
    organizationId: ORG,
    eventId: 'event-1',
    orderNumber: `N-${id}`,
    status: OrderStatus.OPEN,
    paymentStatus: PaymentStatus.UNPAID,
    subtotal: 10,
    discountAmount: 0,
    discountReason: null,
    tipAmount: 0,
    pfandTotal: 0,
    total: 10,
    paidAmount: 0,
    taxTotal: 0,
    ...extra,
  } as unknown as Row;
}

function item(id: string, orderId: string, extra: Partial<OrderItem> = {}) {
  return {
    id,
    orderId,
    productName: `P-${id}`,
    quantity: 1,
    paidQuantity: 0,
    totalPrice: 10,
    taxRate: 19,
    depositAmount: 0,
    status: OrderItemStatus.PENDING,
    productionStationId: null,
    ...extra,
  } as unknown as Row;
}

function setup() {
  const db = new FakeDb();
  const gateway = {
    notifyPaymentReceived: jest.fn(),
    notifyOrderUpdated: jest.fn(),
  };
  const print = { handlePaymentReceived: jest.fn(() => Promise.resolve()) };
  const service = new PaymentsBatchService(
    db.dataSource() as never,
    gateway as never,
    print as never,
  );
  const pay = (dto: Partial<BatchPaymentDto>) =>
    service.payBatch(ORG, 'device-1', {
      paymentMethod: PaymentMethod.CASH,
      ...dto,
    } as BatchPaymentDto);
  const quote = (dto: Partial<BatchQuoteDto>) =>
    service.quoteBatch(ORG, dto as BatchQuoteDto);
  return { db, gateway, print, pay, quote, service };
}

const byId = (rows: Row[], id: string) => rows.find((r) => r.id === id)!;

describe('amountReceivedFor / distributeDiscount', () => {
  it('only the last payment carries the received cash, minus the others', () => {
    expect(amountReceivedFor(0, [12.5, 7.3], 50)).toBeUndefined();
    expect(amountReceivedFor(1, [12.5, 7.3], 50)).toBe(37.5);
    expect(amountReceivedFor(1, [12.5, 7.3], undefined)).toBeUndefined();
  });

  it('spreads a discount from the last position backwards, capped', () => {
    expect(distributeDiscount([10, 10, 3], 5)).toEqual([0, 2, 3]);
    expect(distributeDiscount([10, 1], 20)).toEqual([10, 1]);
    expect(distributeDiscount([0.1, 0.2], 0.3)).toEqual([0.1, 0.2]);
  });
});

describe('PaymentsBatchService.payBatch', () => {
  it('pays every order with its remaining amount in one go', async () => {
    const { db, pay, gateway, print } = setup();
    db.orders.push(
      order('o1', { total: 12.5 }),
      order('o2', {
        total: 10,
        paidAmount: 2.7,
        paymentStatus: PaymentStatus.PARTLY_PAID,
      }),
    );
    db.items.push(item('i1', 'o1'), item('i2', 'o2', { quantity: 2 }));

    const result = await pay({ orderIds: ['o1', 'o2'], amountReceived: 50 });

    expect(result.totalPaid).toBe(19.8);
    expect(result.change).toBe(30.2);
    expect(db.payments.map((p) => [p.orderId, p.amount])).toEqual([
      ['o1', 12.5],
      ['o2', 7.3],
    ]);
    // Rueckgeld nur auf dem Bon der letzten Zahlung.
    expect(db.payments[0].metadata).not.toHaveProperty('amountReceived');
    expect(db.payments[1].metadata).toMatchObject({ amountReceived: 37.5 });
    expect(new Set(db.payments.map((p) => p.processedByDeviceId))).toEqual(
      new Set(['device-1']),
    );
    expect(db.payments[0].paymentProvider).toBe(PaymentProvider.CASH);

    for (const id of ['o1', 'o2']) {
      expect(byId(db.orders, id)).toMatchObject({
        paymentStatus: PaymentStatus.PAID,
        status: OrderStatus.COMPLETED,
      });
    }
    expect(byId(db.items, 'i2').paidQuantity).toBe(2);
    expect(db.locks).toEqual([{ mode: 'pessimistic_write' }]);

    expect(gateway.notifyPaymentReceived).toHaveBeenCalledTimes(2);
    expect(gateway.notifyPaymentReceived).toHaveBeenCalledWith(
      ORG,
      'event-1',
      expect.objectContaining({
        orderId: 'o2',
        amount: 7.3,
        paymentStatus: PaymentStatus.PAID,
      }),
    );
    expect(print.handlePaymentReceived).toHaveBeenCalledTimes(2);
    expect(result.orders.map((o) => o.id)).toEqual(['o1', 'o2']);
  });

  it('is atomic: an already paid order rolls everything back (409)', async () => {
    const { db, pay, gateway } = setup();
    db.orders.push(
      order('o1'),
      order('o2', { paymentStatus: PaymentStatus.PAID, paidAmount: 10 }),
    );
    db.items.push(item('i1', 'o1'));

    const call = pay({ orderIds: ['o1', 'o2'], tipAmount: 2 });
    await expect(call).rejects.toBeInstanceOf(ConflictException);
    await expect(call).rejects.toMatchObject({
      response: { code: 'ORDER_ALREADY_PAID', reason: 'ORDER_ALREADY_PAID' },
    });
    expect(db.payments).toHaveLength(0);
    expect(byId(db.orders, 'o1')).toMatchObject({
      paymentStatus: PaymentStatus.UNPAID,
      paidAmount: 0,
      total: 10,
    });
    expect(gateway.notifyPaymentReceived).not.toHaveBeenCalled();
  });

  it('rejects unknown or foreign orders (404) and cancelled ones (400)', async () => {
    const { db, pay } = setup();
    db.orders.push(
      order('o1'),
      order('foreign', { organizationId: 'org-2' } as Partial<Order>),
      order('gone', { status: OrderStatus.CANCELLED }),
    );

    await expect(pay({ orderIds: ['o1', 'foreign'] })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(pay({ orderIds: ['o1', 'gone'] })).rejects.toMatchObject({
      response: { reason: 'ORDER_ALREADY_CANCELLED' },
    });
    expect(db.payments).toHaveLength(0);
  });

  it('rejects less cash than due', async () => {
    const { db, pay } = setup();
    db.orders.push(order('o1'), order('o2'));
    const call = pay({ orderIds: ['o1', 'o2'], amountReceived: 19.99 });
    await expect(call).rejects.toBeInstanceOf(BadRequestException);
    await expect(call).rejects.toMatchObject({
      response: { reason: 'PAYMENT_AMOUNT_MISMATCH' },
    });
  });

  it('books the tip on the last order', async () => {
    const { db, pay, gateway } = setup();
    db.orders.push(order('o1'), order('o2'));

    const result = await pay({
      orderIds: ['o1', 'o2'],
      paymentMethod: PaymentMethod.CARD,
      tipAmount: 2,
    });

    expect(byId(db.orders, 'o2')).toMatchObject({ tipAmount: 2, total: 12 });
    expect(byId(db.orders, 'o1')).toMatchObject({ tipAmount: 0, total: 10 });
    expect(result.totalPaid).toBe(22);
    expect(result.change).toBe(0);
    expect(gateway.notifyOrderUpdated).toHaveBeenCalledWith(
      ORG,
      'event-1',
      'o2',
      expect.objectContaining({ tipAmount: 2, total: 12 }),
    );
  });

  it('records who cashed and the tip per payment (Kellnerabrechnung)', async () => {
    const { db } = setup();
    db.orders.push(order('o1'), order('o2'));
    const service = new PaymentsBatchService(
      db.dataSource() as never,
      {
        notifyPaymentReceived: jest.fn(),
        notifyOrderUpdated: jest.fn(),
      } as never,
      { handlePaymentReceived: jest.fn(() => Promise.resolve()) } as never,
    );
    const result = await service.payBatch(
      ORG,
      'device-1',
      {
        orderIds: ['o1', 'o2'],
        paymentMethod: PaymentMethod.CARD,
        tipAmount: 2,
      } as BatchPaymentDto,
      { waiterId: 'w-anna', userId: null, name: 'Anna Berger' },
    );
    expect(
      result.payments.map((p) => [
        p.orderId,
        p.processedByWaiterId,
        p.processedByUserId,
        Number(p.tipAmount),
      ]),
    ).toEqual([
      ['o1', 'w-anna', null, 0],
      ['o2', 'w-anna', null, 2],
    ]);
  });

  it('spreads a discount from the last order backwards, capped at the open amount without Pfand', async () => {
    const { db, pay, gateway } = setup();
    db.orders.push(
      order('o1', { subtotal: 10, total: 10 }),
      // 6 € Ware + 2 € Pfand, schon 1 € bezahlt → offen 7, rabattfaehig 6.
      order('o2', {
        subtotal: 6,
        pfandTotal: 2,
        total: 8,
        paidAmount: 1,
        paymentStatus: PaymentStatus.PARTLY_PAID,
      }),
    );
    db.items.push(
      item('i1', 'o1'),
      item('i2', 'o2', { totalPrice: 6, depositAmount: 2 }),
    );

    const result = await pay({
      orderIds: ['o1', 'o2'],
      discountAmount: 8,
      discountReason: 'Freigetränk',
    });

    expect(byId(db.orders, 'o2')).toMatchObject({
      discountAmount: 6,
      total: 2,
      discountReason: 'Freigetränk',
      paymentStatus: PaymentStatus.PAID,
    });
    expect(byId(db.orders, 'o1')).toMatchObject({
      discountAmount: 2,
      total: 8,
    });
    expect(Number(byId(db.orders, 'o1').taxTotal)).toBeGreaterThan(0);
    expect(db.payments.map((p) => [p.orderId, p.amount])).toEqual([
      ['o1', 8],
      ['o2', 1],
    ]);
    expect(result.totalPaid).toBe(9);
    expect(gateway.notifyOrderUpdated).toHaveBeenCalledWith(
      ORG,
      'event-1',
      'o1',
      expect.objectContaining({ discountAmount: 2, total: 8 }),
    );
  });

  it('EUR: a cashier discount only subtracts from total, also when total drifted from its parts', async () => {
    const { db, pay, gateway } = setup();
    // total 10.30 passt nicht zu subtotal 10 (aeltere/importierte
    // Bestellung): wie bisher nur der Rabatt abgezogen, nichts neu gebildet.
    db.orders.push(order('o1', { subtotal: 10, total: 10.3 }));
    db.items.push(item('i1', 'o1'));

    const result = await pay({
      orderIds: ['o1'],
      discountAmount: 1,
      amountReceived: 20,
    });

    expect(byId(db.orders, 'o1')).toMatchObject({
      discountAmount: 1,
      roundingAmount: 0,
      total: 9.3,
      paidAmount: 9.3,
      paymentStatus: PaymentStatus.PAID,
    });
    expect(db.payments.map((p) => p.amount)).toEqual([9.3]);
    expect(result).toMatchObject({ totalPaid: 9.3, change: 10.7 });
    expect(gateway.notifyOrderUpdated).toHaveBeenCalledWith(
      ORG,
      'event-1',
      'o1',
      expect.objectContaining({ discountAmount: 1, total: 9.3 }),
    );
  });

  it('settles orders without a payment when the discount covers them', async () => {
    const { db, pay, gateway } = setup();
    db.orders.push(order('o1', { subtotal: 4, total: 4 }));
    db.items.push(item('i1', 'o1', { totalPrice: 4 }));

    const result = await pay({ orderIds: ['o1'], discountAmount: 10 });

    expect(db.payments).toHaveLength(0);
    expect(result.totalPaid).toBe(0);
    expect(byId(db.orders, 'o1')).toMatchObject({
      discountAmount: 4,
      total: 0,
      paymentStatus: PaymentStatus.PAID,
      status: OrderStatus.COMPLETED,
    });
    expect(gateway.notifyOrderUpdated).toHaveBeenCalledWith(
      ORG,
      'event-1',
      'o1',
      expect.objectContaining({ paymentStatus: PaymentStatus.PAID }),
    );
  });

  it('stores providerTransactionId and metadata on every payment', async () => {
    const { db, pay } = setup();
    db.organization.settings = { integrations: { sumup: { enabled: true } } };
    db.orders.push(order('o1'), order('o2'));

    await pay({
      orderIds: ['o1', 'o2'],
      paymentMethod: PaymentMethod.SUMUP_TERMINAL,
      providerTransactionId: 'TX-1',
      metadata: { terminal: 'T1' },
    });

    expect(db.payments).toHaveLength(2);
    for (const payment of db.payments) {
      expect(payment).toMatchObject({
        providerTransactionId: 'TX-1',
        paymentProvider: PaymentProvider.SUMUP,
        metadata: expect.objectContaining({
          terminal: 'T1',
          batchOrderCount: 2,
        }) as unknown,
      });
    }
    expect(db.payments[0].metadata).toEqual(
      expect.objectContaining({
        batchId: (db.payments[1].metadata as { batchId: string }).batchId,
      }),
    );
  });

  it('ignores totalMismatch/reviewRequired sent by the till (server-owned)', async () => {
    const { db, pay } = setup();
    db.orders.push(order('o1'));

    await pay({
      orderIds: ['o1'],
      paymentMethod: PaymentMethod.CARD,
      metadata: {
        terminal: 'T1',
        totalMismatch: { charged: 1, due: 2 },
        reviewRequired: true,
      },
    });

    expect(db.payments).toHaveLength(1);
    const metadata = db.payments[0].metadata as Record<string, unknown>;
    expect(metadata.terminal).toBe('T1');
    expect(metadata).not.toHaveProperty('totalMismatch');
    expect(metadata).not.toHaveProperty('reviewRequired');
  });

  it('ignores replay keys sent by the till: requestId, batch keys and offStep are server-owned', async () => {
    const { db, pay } = setup();
    db.orders.push(order('o1'), order('o2'));

    await pay({
      orderIds: ['o1'],
      paymentMethod: PaymentMethod.CASH,
      metadata: {
        terminal: 'T1',
        requestId: 'forged-request',
        batchId: 'forged-batch',
        batchOrderIds: ['o1', 'o2'],
        batchOrderCount: 2,
        offStep: { tipAmount: 0.32 },
      },
    });

    const metadata = db.payments[0].metadata as Record<string, unknown>;
    expect(metadata.terminal).toBe('T1');
    // Ohne `requestId` der Anfrage steht keine an der Zahlung.
    expect(metadata).not.toHaveProperty('requestId');
    expect(metadata).not.toHaveProperty('offStep');
    // Die Kassierung selbst setzt ihre Schluessel.
    expect(metadata.batchId).not.toBe('forged-batch');
    expect(metadata.batchOrderIds).toEqual(['o1']);
    expect(metadata.batchOrderCount).toBe(1);

    // Die vorgetaeuschte Kennung macht eine spaetere Kassierung nicht zur
    // Wiederholung: o2 wird gebucht.
    const second = await pay({
      orderIds: ['o2'],
      paymentMethod: PaymentMethod.CASH,
      requestId: 'forged-request',
    });
    expect(second.replayed).toBe(false);
    expect(db.payments).toHaveLength(2);
    expect(byId(db.orders, 'o2').paymentStatus).toBe(PaymentStatus.PAID);
    expect((db.payments[1].metadata as Record<string, unknown>).requestId).toBe(
      'forged-request',
    );
  });

  it('test mode: refuses SumUp terminal payments for test orders', async () => {
    const { db, pay } = setup();
    db.organization.settings = { integrations: { sumup: { enabled: true } } };
    db.events[0].status = EventStatus.TEST;
    db.orders.push(order('o1'));

    await expect(
      pay({ orderIds: ['o1'], paymentMethod: PaymentMethod.SUMUP_TERMINAL }),
    ).rejects.toMatchObject({
      response: { reason: 'SUMUP_DISABLED_IN_TEST_MODE' },
    });
    expect(db.payments).toHaveLength(0);
    expect(byId(db.orders, 'o1').paymentStatus).toBe(PaymentStatus.UNPAID);
  });

  it.each([[PaymentMethod.CASH], [PaymentMethod.CARD]])(
    'test mode: %s payments are still booked',
    async (paymentMethod) => {
      const { db, pay } = setup();
      db.events[0].status = EventStatus.TEST;
      db.orders.push(order('o1'));

      await pay({
        orderIds: ['o1'],
        paymentMethod: paymentMethod as BatchPaymentDto['paymentMethod'],
        amountReceived: 10,
      });
      expect(db.payments).toHaveLength(1);
    },
  );

  it('refuses SumUp when the integration is off', async () => {
    const { db, pay } = setup();
    db.orders.push(order('o1'));
    await expect(
      pay({ orderIds: ['o1'], paymentMethod: PaymentMethod.SUMUP_TERMINAL }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.payments).toHaveLength(0);
  });

  it('keeps an order open while a station still works on it', async () => {
    const { db, pay } = setup();
    db.orders.push(order('o1'));
    db.items.push(
      item('i1', 'o1', {
        productionStationId: 'station-1',
        status: OrderItemStatus.READY,
      }),
    );

    await pay({ orderIds: ['o1'] });

    expect(byId(db.orders, 'o1')).toMatchObject({
      paymentStatus: PaymentStatus.PAID,
      status: OrderStatus.OPEN,
    });
  });
});

describe('PaymentsBatchService.payBatch — Betriebsart „Bargeldlos“', () => {
  function cashlessSetup(extra: Record<string, unknown> = {}) {
    const ctx = setup();
    ctx.db.organization = {
      id: ORG,
      operatingMode: 'cashless',
      settings: { vatExempt: false, ...extra },
    };
    ctx.db.orders.push(order('o1'), order('o2'));
    ctx.db.items.push(item('i1', 'o1'), item('i2', 'o2'));
    return ctx;
  }

  async function expectCashDisabled(call: Promise<unknown>) {
    await expect(call).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call).rejects.toMatchObject({
      response: { code: 'CASH_PAYMENTS_DISABLED' },
    });
  }

  it('rejects a cash batch (also with tip and received cash) and books nothing', async () => {
    const { db, pay, print } = cashlessSetup();

    await expectCashDisabled(
      pay({
        orderIds: ['o1', 'o2'],
        paymentMethod: PaymentMethod.CASH,
        amountReceived: 50,
        tipAmount: 2,
      }),
    );

    expect(db.payments).toHaveLength(0);
    expect(byId(db.orders, 'o2')).toMatchObject({
      tipAmount: 0,
      total: 10,
      paymentStatus: PaymentStatus.UNPAID,
    });
    expect(print.handlePaymentReceived).not.toHaveBeenCalled();
  });

  it('positive list: rejects a method that is not card/online (e.g. a future voucher)', async () => {
    const { db, pay, print } = cashlessSetup();

    const call = pay({
      orderIds: ['o1', 'o2'],
      paymentMethod: 'voucher' as BatchPaymentDto['paymentMethod'],
    });
    await expect(call).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call).rejects.toMatchObject({
      response: {
        code: 'CASH_PAYMENTS_DISABLED',
        reason: 'PAYMENT_METHOD_NOT_ALLOWED_CASHLESS',
      },
    });
    expect(db.payments).toHaveLength(0);
    expect(print.handlePaymentReceived).not.toHaveBeenCalled();
  });

  it('pays a batch by card, tip on the last order', async () => {
    const { db, pay } = cashlessSetup();

    const result = await pay({
      orderIds: ['o1', 'o2'],
      paymentMethod: PaymentMethod.CARD,
      tipAmount: 1.5,
    });

    expect(result.totalPaid).toBe(21.5);
    expect(db.payments.map((p) => [p.orderId, p.paymentMethod])).toEqual([
      ['o1', PaymentMethod.CARD],
      ['o2', PaymentMethod.CARD],
    ]);
    expect(byId(db.orders, 'o2')).toMatchObject({
      tipAmount: 1.5,
      paymentStatus: PaymentStatus.PAID,
    });
  });

  it('pays a batch via the SumUp terminal (with tip) when SumUp is on', async () => {
    const { db, pay } = cashlessSetup({
      integrations: { sumup: { enabled: true } },
    });

    await pay({
      orderIds: ['o1', 'o2'],
      paymentMethod: PaymentMethod.SUMUP_TERMINAL,
      providerTransactionId: 'tx-1',
      tipAmount: 1,
    });

    expect(db.payments).toHaveLength(2);
    expect(db.payments[1]).toMatchObject({
      paymentProvider: PaymentProvider.SUMUP,
    });
  });
});

describe('PaymentsBatchService.payBatch — Testzahlungen („Bar (Test)“, „Karte (Test)“)', () => {
  const ORGS: [string, Row][] = [
    // Deutschland, „Alle Funktionen“ ohne TSE: echtes Bargeld gesperrt.
    [
      'DE full without TSE',
      { id: ORG, country: 'DE', operatingMode: 'full', settings: {} },
    ],
    [
      'DE cashless',
      { id: ORG, country: 'DE', operatingMode: 'cashless', settings: {} },
    ],
    [
      'AT full',
      { id: ORG, country: 'AT', operatingMode: 'full', settings: {} },
    ],
  ];

  it.each(ORGS)(
    '%s: books test_cash/test_card on test orders, provider TEST, no SumUp needed',
    async (_label, organization) => {
      for (const method of [PaymentMethod.TEST_CASH, PaymentMethod.TEST_CARD]) {
        const { db, pay } = setup();
        db.organization = organization;
        db.events[0].status = EventStatus.TEST;
        db.orders.push(order('o1', { isTest: true }));
        db.items.push(item('i1', 'o1'));

        const result = await pay({
          orderIds: ['o1'],
          paymentMethod: method as BatchPaymentDto['paymentMethod'],
          amountReceived: 20,
        });
        expect(db.payments).toHaveLength(1);
        expect(db.payments[0]).toMatchObject({
          paymentMethod: method,
          paymentProvider: PaymentProvider.TEST,
          amount: 10,
        });
        // Kein Bargeld: kein erhaltener Betrag, kein Rueckgeld gebucht.
        expect(db.payments[0].metadata).not.toHaveProperty('amountReceived');
        expect(result.change).toBe(0);
        expect(byId(db.orders, 'o1').paymentStatus).toBe(PaymentStatus.PAID);
      }
    },
  );

  it.each([[PaymentMethod.TEST_CASH], [PaymentMethod.TEST_CARD]])(
    '%s on a real order: 403 TEST_PAYMENT_REQUIRES_TEST_ORDER, nothing booked',
    async (method) => {
      const { db, pay } = setup();
      db.orders.push(order('o1', { isTest: true }), order('o2'));

      await expect(
        pay({
          orderIds: ['o1', 'o2'],
          paymentMethod: method as BatchPaymentDto['paymentMethod'],
        }),
      ).rejects.toMatchObject({
        status: 403,
        response: { reason: 'TEST_PAYMENT_REQUIRES_TEST_ORDER' },
      });
      expect(db.payments).toHaveLength(0);
    },
  );

  it('„Nur Bons“: no test payment either (403 ORDER_ONLY_MODE)', async () => {
    const { db, pay } = setup();
    db.organization = { id: ORG, country: 'DE', operatingMode: 'orders_only' };
    db.orders.push(order('o1', { isTest: true }));
    await expect(
      pay({ orderIds: ['o1'], paymentMethod: PaymentMethod.TEST_CASH }),
    ).rejects.toMatchObject({ response: { code: 'ORDER_ONLY_MODE' } });
    expect(db.payments).toHaveLength(0);
  });

  it('DE full without TSE: real cash stays blocked, also for test orders', async () => {
    const { db, pay } = setup();
    db.organization = { id: ORG, country: 'DE', operatingMode: 'full' };
    db.orders.push(order('o1', { isTest: true }));
    await expect(
      pay({ orderIds: ['o1'], paymentMethod: PaymentMethod.CASH }),
    ).rejects.toMatchObject({ response: { code: 'TSE_REQUIRED_FOR_CASH' } });
    expect(db.payments).toHaveLength(0);
  });
});

/*
 * 5-Rappen-Rundung (Design §3): der Rabatt wird gierig von
 * hinten verteilt; jede Bestellung wird danach (vor dem Trinkgeld) neu
 * gerundet, jede Summe liegt auf 0.05 und die Summen ergeben den Betrag
 * der Sammelzahlung.
 */
describe('PaymentsBatchService.payBatch — CHF rounding', () => {
  function swiss() {
    const ctx = setup();
    ctx.db.organization = {
      id: ORG,
      country: 'CH',
      settings: { vatExempt: false, currency: 'CHF' },
    };
    return ctx;
  }

  const onStep = (value: unknown) => Math.round(Number(value) * 100) % 5 === 0;
  const sumOf = (values: number[]) =>
    Math.round(values.reduce((a, b) => a + b, 0) * 100) / 100;

  function threeOrders(
    db: FakeDb,
    rows: (readonly [string, number, number, number])[],
  ) {
    for (const [id, price, total, roundingAmount] of rows) {
      db.orders.push(order(id, { subtotal: price, total, roundingAmount }));
      db.items.push(item(`i-${id}`, id, { totalPrice: price, taxRate: 8.1 }));
    }
  }

  it('3 orders (4.30, 4.30, 3.70), cashier discount 0.50', async () => {
    const { db, pay } = swiss();
    threeOrders(db, [
      ['o1', 4.3, 4.3, 0],
      ['o2', 4.3, 4.3, 0],
      ['o3', 3.7, 3.7, 0],
    ]);

    const result = await pay({
      orderIds: ['o1', 'o2', 'o3'],
      paymentMethod: PaymentMethod.CARD,
      discountAmount: 0.5,
    });

    const totals = ['o1', 'o2', 'o3'].map((id) =>
      Number(byId(db.orders, id).total),
    );
    expect(totals).toEqual([4.3, 4.3, 3.2]);
    expect(totals.every(onStep)).toBe(true);
    expect(result.totalPaid).toBe(sumOf(totals));
    expect(db.payments.every((p) => onStep(p.amount))).toBe(true);
  });

  it('off-step prices (4.32, 4.32, 3.66) are re-rounded after distributeDiscount', async () => {
    const { db, pay, gateway } = swiss();
    // Beim Anlegen gerundet: 4,30 / 4,30 / 3,65.
    threeOrders(db, [
      ['o1', 4.32, 4.3, -0.02],
      ['o2', 4.32, 4.3, -0.02],
      ['o3', 3.66, 3.65, -0.01],
    ]);

    const result = await pay({
      orderIds: ['o1', 'o2', 'o3'],
      paymentMethod: PaymentMethod.CASH,
      discountAmount: 0.5,
      amountReceived: 20,
      tipAmount: 0.25,
    });

    // o3: 3,66 − 0,50 = 3,16 → 3,15 (Rundung −0,01), dann 0,25 Trinkgeld.
    expect(byId(db.orders, 'o3')).toMatchObject({
      discountAmount: 0.5,
      roundingAmount: -0.01,
      tipAmount: 0.25,
      total: 3.4,
    });
    const totals = ['o1', 'o2', 'o3'].map((id) =>
      Number(byId(db.orders, id).total),
    );
    expect(totals).toEqual([4.3, 4.3, 3.4]);
    expect(totals.every(onStep)).toBe(true);
    expect(result.totalPaid).toBe(sumOf(totals));
    expect(result.change).toBe(8);
    expect(db.payments.map((p) => p.amount)).toEqual([4.3, 4.3, 3.4]);
    // VAT including the rounding: 3,15 @ 8,1 % = 0,24.
    expect(byId(db.orders, 'o3').taxTotal).toBe(0.24);
    expect(gateway.notifyOrderUpdated).toHaveBeenCalledWith(
      ORG,
      'event-1',
      'o3',
      expect.objectContaining({ roundingAmount: -0.01, total: 3.4 }),
    );
  });

  /*
   * Eingaben an der Kasse in 0.05-Schritten (Design §3): erhaltenes
   * Bargeld, Trinkgeld und eingetippter Rabatt. Abgelehnt wird vor jeder
   * Buchung (400 AMOUNT_NOT_ON_STEP).
   */
  describe('till inputs in 0.05 steps', () => {
    const notOnStep = (field: string) => ({
      status: 400,
      response: {
        code: 'AMOUNT_NOT_ON_STEP',
        message: `«${field}» muss ein Vielfaches von CHF 0.05 sein.`,
        params: { field, step: 0.05 },
      },
    });

    it('amountReceived 20.02 is rejected, nothing is booked', async () => {
      const { db, pay } = swiss();
      threeOrders(db, [['o1', 4.3, 4.3, 0]]);
      await expect(
        pay({ orderIds: ['o1'], amountReceived: 20.02 }),
      ).rejects.toMatchObject(notOnStep('amountReceived'));
      expect(db.payments).toHaveLength(0);
      expect(byId(db.orders, 'o1').paymentStatus).toBe(PaymentStatus.UNPAID);
    });

    it('tipAmount 0.50 is fine, 0.52 is rejected', async () => {
      const { db, pay } = swiss();
      threeOrders(db, [['o1', 4.3, 4.3, 0]]);
      await expect(
        pay({ orderIds: ['o1'], tipAmount: 0.52 }),
      ).rejects.toMatchObject(notOnStep('tipAmount'));
      expect(db.payments).toHaveLength(0);

      await pay({ orderIds: ['o1'], tipAmount: 0.5, amountReceived: 5 });
      expect(byId(db.orders, 'o1')).toMatchObject({
        tipAmount: 0.5,
        total: 4.8,
        paymentStatus: PaymentStatus.PAID,
      });
    });

    it('a cashier-typed discount 0.53 is rejected (cash: no money taken yet)', async () => {
      const { db, pay } = swiss();
      threeOrders(db, [['o1', 4.3, 4.3, 0]]);
      await expect(
        pay({
          orderIds: ['o1'],
          paymentMethod: PaymentMethod.CASH,
          discountAmount: 0.53,
        }),
      ).rejects.toMatchObject(notOnStep('discountAmount'));
      expect(db.payments).toHaveLength(0);
      expect(byId(db.orders, 'o1').discountAmount).toBe(0);
    });

    it('EUR is not affected (amountReceived 20.02, tip 0.52, discount 0.53)', async () => {
      const { db, pay } = setup();
      db.orders.push(order('o1'));
      db.items.push(item('i1', 'o1'));
      const result = await pay({
        orderIds: ['o1'],
        amountReceived: 20.02,
        tipAmount: 0.52,
        discountAmount: 0.53,
      });
      expect(result.totalPaid).toBe(9.99);
    });
  });

  /*
   * Positive Rundung mit Leistungsgutscheinen (Einzweck, 8,1 %): der Gast
   * gibt genau die Summe in Marken; die Rundung gehoert zur Bestellung und
   * wird von den Marken mitgedeckt.
   */
  describe('restricted tokens and a positive rounding', () => {
    function tokenOrder(db: FakeDb, productId = 'bier') {
      // Ware 12,98 → 13,00 (Rundung +0,02).
      db.orders.push(
        order('o1', { subtotal: 12.98, total: 13, roundingAmount: 0.02 }),
      );
      db.items.push(
        item('i1', 'o1', {
          totalPrice: 12.98,
          unitPrice: 12.98,
          taxRate: 8.1,
          productId,
          categoryId: 'getraenke',
        }),
      );
    }

    function tokenType(id: string, extra: Partial<TokenType> = {}): Row {
      return {
        id,
        organizationId: ORG,
        name: id,
        value: 1,
        kind: 'single_purpose',
        vatRate: 8.1,
        isActive: true,
        eventId: null,
        allowedProductIds: null,
        allowedCategoryIds: null,
        ...extra,
      } as unknown as Row;
    }

    it('13 × 1.00 single-purpose tokens pay 13.00 in full, no money due', async () => {
      const { db, pay } = swiss();
      tokenOrder(db);
      db.tokenTypes.push(tokenType('lg'));

      const result = await pay({
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.TOKENS,
        tokens: [{ tokenTypeId: 'lg', count: 13 }],
      });

      expect(byId(db.orders, 'o1')).toMatchObject({
        paymentStatus: PaymentStatus.PAID,
      });
      expect(db.payments).toHaveLength(1);
      expect(db.payments[0]).toMatchObject({
        amount: 0,
        paymentMethod: PaymentMethod.TOKENS,
        tokenAmount: 13,
      });
      expect(result.totalPaid).toBe(0);
    });

    it('an article-restricted token whose articles are all on the order covers the rounding', async () => {
      const { db, pay } = swiss();
      tokenOrder(db);
      db.tokenTypes.push(
        tokenType('bier', {
          kind: 'multi_purpose',
          vatRate: null,
          eventId: 'event-1',
          allowedProductIds: ['bier'],
        }),
      );

      await pay({
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.TOKENS,
        tokens: [{ tokenTypeId: 'bier', count: 13 }],
      });

      expect(byId(db.orders, 'o1')).toMatchObject({
        paymentStatus: PaymentStatus.PAID,
      });
      expect(db.payments[0]).toMatchObject({ amount: 0, tokenAmount: 13 });
    });

    it('a token valid for none of the order goods still pays nothing, also not the rounding', async () => {
      const { db, pay } = swiss();
      tokenOrder(db, 'wurst');
      db.tokenTypes.push(
        tokenType('bier', {
          kind: 'multi_purpose',
          vatRate: null,
          eventId: 'event-1',
          allowedProductIds: ['bier'],
        }),
      );

      await expect(
        pay({
          orderIds: ['o1'],
          paymentMethod: PaymentMethod.CARD,
          tokens: [{ tokenTypeId: 'bier', count: 1 }],
        }),
      ).rejects.toMatchObject({
        response: { reason: 'TOKEN_NOT_ELIGIBLE' },
      });
      expect(db.payments).toHaveLength(0);
    });
  });
});

/*
 * Vom Server genannter Zahlbetrag (Design §3): die Kasse fragt den Betrag
 * ab (`quoteBatch`), kassiert genau ihn und schickt ihn als
 * `expectedTotal` mit. Bar (noch kein Geld genommen) mit veraltetem Betrag:
 * 409. Karte/SumUp (schon belastet): gebucht wie belastet, markiert zur
 * Pruefung, nie abgelehnt.
 */
describe('PaymentsBatchService — server-quoted total (expectedTotal)', () => {
  function swiss() {
    const ctx = setup();
    ctx.db.organization = {
      id: ORG,
      country: 'CH',
      settings: {
        vatExempt: false,
        currency: 'CHF',
        integrations: { sumup: { enabled: true } },
      },
    };
    // Beim Anlegen gerundet: 4,32 → 4,30 und 3,66 → 3,65.
    ctx.db.orders.push(
      order('o1', { subtotal: 4.32, total: 4.3, roundingAmount: -0.02 }),
      order('o2', { subtotal: 3.66, total: 3.65, roundingAmount: -0.01 }),
    );
    ctx.db.items.push(
      item('i1', 'o1', { totalPrice: 4.32, taxRate: 8.1 }),
      item('i2', 'o2', { totalPrice: 3.66, taxRate: 8.1 }),
    );
    return ctx;
  }

  // Rabatt 0,50 auf o2: 3,66 − 0,50 = 3,16 → 3,15, dann 0,25 Trinkgeld.
  const inputs = {
    orderIds: ['o1', 'o2'],
    discountAmount: 0.5,
    tipAmount: 0.25,
  };

  const mismatchOf = (row: Row) =>
    (row.metadata as Record<string, unknown> | undefined)?.totalMismatch;
  const flagged = (row: Row) =>
    (row.metadata as { reviewRequired?: boolean } | undefined)
      ?.reviewRequired === true;

  describe('quoteBatch', () => {
    it('quotes the rounded totals and the payable amount without booking anything', async () => {
      const { db, quote } = swiss();
      const before = JSON.stringify([db.orders, db.items, db.payments]);

      const result = await quote(inputs);

      expect(result).toEqual({
        orders: [
          { id: 'o1', total: 4.3, roundingAmount: -0.02 },
          { id: 'o2', total: 3.4, roundingAmount: -0.01 },
        ],
        due: 7.7,
        tip: 0.25,
        tokenAmount: 0,
        currency: 'CHF',
      });
      expect(JSON.stringify([db.orders, db.items, db.payments])).toBe(before);
      expect(db.locks).toHaveLength(0);
    });

    it.each([PaymentMethod.SUMUP_TERMINAL, PaymentMethod.CASH] as const)(
      'the batch then books exactly the quoted amount (%s)',
      async (paymentMethod) => {
        const { db, quote, pay } = swiss();
        const quoted = await quote(inputs);

        const result = await pay({
          ...inputs,
          paymentMethod,
          expectedTotal: quoted.due,
          ...(paymentMethod === PaymentMethod.CASH
            ? { amountReceived: 10 }
            : { providerTransactionId: 'tx-1' }),
        });

        expect(result.totalPaid).toBe(quoted.due);
        expect(
          quoted.orders.map((o) => Number(byId(db.orders, o.id).total)),
        ).toEqual(quoted.orders.map((o) => o.total));
        expect(
          quoted.orders.map((o) =>
            Number(byId(db.orders, o.id).roundingAmount),
          ),
        ).toEqual(quoted.orders.map((o) => o.roundingAmount));
        expect(db.payments.map((p) => p.amount)).toEqual([4.3, 3.4]);
        expect(db.payments.some(mismatchOf)).toBe(false);
        expect(db.orders.some(flagged)).toBe(false);
        expect(db.audits).toHaveLength(0);
      },
    );

    it('rejects what the batch would reject: off-step tip (400), paid orders (409)', async () => {
      const { db, quote } = swiss();
      await expect(
        quote({ orderIds: ['o1'], tipAmount: 0.32 }),
      ).rejects.toMatchObject({
        status: 400,
        response: { code: 'AMOUNT_NOT_ON_STEP' },
      });
      byId(db.orders, 'o1').paymentStatus = PaymentStatus.PAID;
      await expect(quote({ orderIds: ['o1', 'o2'] })).rejects.toBeInstanceOf(
        ConflictException,
      );
    });
  });

  it('cash with a stale expectedTotal: 409 PAYABLE_TOTAL_MISMATCH with params.due, nothing booked', async () => {
    const { db, pay } = swiss();

    await expect(
      pay({
        ...inputs,
        paymentMethod: PaymentMethod.CASH,
        amountReceived: 10,
        expectedTotal: 7.65,
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'PAYABLE_TOTAL_MISMATCH',
        reason: 'PAYABLE_TOTAL_MISMATCH',
        params: { due: 7.7, expected: 7.65 },
      },
    });
    expect(db.payments).toHaveLength(0);
    expect(byId(db.orders, 'o2')).toMatchObject({
      discountAmount: 0,
      total: 3.65,
      paymentStatus: PaymentStatus.UNPAID,
    });
    expect(db.audits).toHaveLength(0);
  });

  it('SumUp charged less than due: booked as charged, rest stays open, flagged and audited', async () => {
    const { db, pay } = swiss();

    const result = await pay({
      ...inputs,
      paymentMethod: PaymentMethod.SUMUP_TERMINAL,
      providerTransactionId: 'tx-1',
      expectedTotal: 7.5,
    });

    expect(result.totalPaid).toBe(7.5);
    expect(db.payments.map((p) => [p.orderId, p.amount])).toEqual([
      ['o1', 4.3],
      ['o2', 3.2],
    ]);
    for (const payment of db.payments) {
      expect(mismatchOf(payment)).toMatchObject({ expected: 7.5, due: 7.7 });
    }
    expect(byId(db.orders, 'o1')).toMatchObject({
      paymentStatus: PaymentStatus.PAID,
      metadata: { reviewRequired: true },
    });
    expect(byId(db.orders, 'o2')).toMatchObject({
      total: 3.4,
      paidAmount: 3.2,
      paymentStatus: PaymentStatus.PARTLY_PAID,
      status: OrderStatus.OPEN,
      metadata: { reviewRequired: true },
    });
    // Nicht voll bezahlt: Positionen bleiben offen.
    expect(byId(db.items, 'i2').paidQuantity).toBe(0);
    expect(db.audits).toEqual([
      expect.objectContaining({
        adminUserId: null,
        organizationId: ORG,
        action: 'payment_total_mismatch',
        resourceType: 'payment_batch',
        ipAddress: 'system',
        details: expect.objectContaining({
          expected: 7.5,
          due: 7.7,
          charged: 7.5,
          paymentMethod: PaymentMethod.SUMUP_TERMINAL,
          orderIds: ['o1', 'o2'],
          deviceId: 'device-1',
        }) as unknown,
      }),
    ]);
  });

  it('card charged more than due: the excess is booked as tip on the last order, flagged', async () => {
    const { db, pay } = swiss();

    const result = await pay({
      ...inputs,
      paymentMethod: PaymentMethod.CARD,
      expectedTotal: 8,
    });

    expect(result.totalPaid).toBe(8);
    expect(db.payments.map((p) => p.amount)).toEqual([4.3, 3.7]);
    expect(byId(db.orders, 'o2')).toMatchObject({
      tipAmount: 0.55,
      total: 3.7,
      paidAmount: 3.7,
      paymentStatus: PaymentStatus.PAID,
      metadata: { reviewRequired: true },
    });
    const last = db.payments.find((p) => p.orderId === 'o2')!;
    expect(last.tipAmount).toBe(0.55);
    expect(mismatchOf(last)).toMatchObject({ expected: 8, due: 7.7 });
    expect(db.audits).toHaveLength(1);
  });

  it('an old till without expectedTotal books the server amount as today, no flag', async () => {
    const { db, pay } = swiss();

    const result = await pay({
      ...inputs,
      paymentMethod: PaymentMethod.CARD,
    });

    expect(result.totalPaid).toBe(7.7);
    expect(db.orders.some(flagged)).toBe(false);
    expect(db.payments.some(mismatchOf)).toBe(false);
    expect(db.audits).toHaveLength(0);
  });

  describe('off-step till inputs on an already charged card are booked and flagged, never rejected', () => {
    it('tip 0.32 by card: booked as charged (total = payment), flagged', async () => {
      const { db, pay } = swiss();

      const result = await pay({
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.CARD,
        tipAmount: 0.32,
        expectedTotal: 4.62,
      });

      expect(result.totalPaid).toBe(4.62);
      expect(byId(db.orders, 'o1')).toMatchObject({
        tipAmount: 0.32,
        total: 4.62,
        paymentStatus: PaymentStatus.PAID,
        metadata: { reviewRequired: true },
      });
      expect(db.payments[0].amount).toBe(4.62);
      expect(mismatchOf(db.payments[0])).toEqual({
        expected: 4.62,
        due: 4.62,
        charged: 4.62,
        offStep: { tipAmount: 0.32 },
      });
      expect(db.audits).toHaveLength(1);
    });

    it('discount 0.53 via SumUp without expectedTotal: re-rounded as usual, flagged', async () => {
      const { db, pay } = swiss();

      const result = await pay({
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.SUMUP_TERMINAL,
        providerTransactionId: 'tx-1',
        discountAmount: 0.53,
      });

      // 4,32 − 0,53 = 3,79 → 3,80 (Rundung +0,01).
      expect(result.totalPaid).toBe(3.8);
      expect(byId(db.orders, 'o1')).toMatchObject({
        discountAmount: 0.53,
        roundingAmount: 0.01,
        total: 3.8,
        metadata: { reviewRequired: true },
      });
      expect(mismatchOf(db.payments[0])).toEqual({
        expected: null,
        due: 3.8,
        charged: 3.8,
        offStep: { discountAmount: 0.53 },
      });
      expect(db.audits).toHaveLength(1);
    });
  });

  /*
   * Unterdeckung einer belasteten Karte laesst die Bestellung offen
   * (teilbezahlt). Eine Wiederholung derselben Belastung darf sie nicht ein
   * zweites Mal buchen (Probe aus dem Review: 4,30, SumUp tx-1, 4,00 zweimal).
   */
  describe('retrying an undercharged card books it only once', () => {
    const probe = {
      orderIds: ['o1'],
      paymentMethod: PaymentMethod.SUMUP_TERMINAL as const,
      providerTransactionId: 'tx-1',
      expectedTotal: 4,
    };

    function expectFirstBookingOnly(db: FakeDb) {
      expect(
        db.payments.map((p) => [p.amount, p.providerTransactionId]),
      ).toEqual([[4, 'tx-1']]);
      expect(byId(db.orders, 'o1')).toMatchObject({
        total: 4.3,
        tipAmount: 0,
        paidAmount: 4,
        paymentStatus: PaymentStatus.PARTLY_PAID,
      });
      expect(db.audits).toHaveLength(1);
    }

    it('same SumUp transaction id: the retry returns the first booking', async () => {
      const { db, pay, gateway, print } = swiss();

      const first = await pay(probe);
      gateway.notifyPaymentReceived.mockClear();
      print.handlePaymentReceived.mockClear();
      const again = await pay(probe);

      expectFirstBookingOnly(db);
      expect(again.totalPaid).toBe(4);
      expect(again.payments.map((p) => p.id)).toEqual(
        first.payments.map((p) => p.id),
      );
      expect(byId(again.orders as unknown as Row[], 'o1')).toMatchObject({
        paidAmount: 4,
        paymentStatus: PaymentStatus.PARTLY_PAID,
      });
      // Kein zweiter Bon, kein zweites Zahlungsereignis.
      expect(print.handlePaymentReceived).not.toHaveBeenCalled();
      expect(gateway.notifyPaymentReceived).not.toHaveBeenCalled();
      expect(first.replayed).toBe(false);
      expect(again.replayed).toBe(true);
      // Im Verlauf: Wiederholung erkannt, nichts gebucht.
      expect(
        db.orderEvents.filter((e) => e.type === 'payment_repeat_ignored'),
      ).toEqual([
        expect.objectContaining({
          organizationId: ORG,
          orderId: 'o1',
          deviceId: 'device-1',
          data: {
            rule: 'transaction_id',
            paymentMethod: PaymentMethod.SUMUP_TERMINAL,
            providerTransactionId: 'tx-1',
            expectedTotal: 4,
            requestId: null,
            bookedTotal: 4,
            bookedPaymentIds: first.payments.map((p) => p.id),
          },
        }),
      ]);
    });

    it('a transaction id with whitespace matches its own first booking', async () => {
      const { db, pay } = swiss();

      await pay({ ...probe, providerTransactionId: ' tx-1 ' });
      const again = await pay({ ...probe, providerTransactionId: 'tx-1  ' });

      expect(again.replayed).toBe(true);
      expect(db.payments).toHaveLength(1);
      expect(db.payments[0].providerTransactionId).toBe('tx-1');
    });

    it('a multi-order SumUp retry replays although the first order is now paid', async () => {
      const { db, pay } = swiss();
      const both = { ...probe, orderIds: ['o1', 'o2'], expectedTotal: 6 };

      const first = await pay(both);
      expect(byId(db.orders, 'o1').paymentStatus).toBe(PaymentStatus.PAID);
      expect(byId(db.orders, 'o2').paymentStatus).toBe(
        PaymentStatus.PARTLY_PAID,
      );
      const again = await pay(both);

      expect(again.replayed).toBe(true);
      expect(again.totalPaid).toBe(6);
      expect(again.payments.map((p) => p.id)).toEqual(
        first.payments.map((p) => p.id),
      );
      expect(db.payments.map((p) => p.amount)).toEqual([4.3, 1.7]);
      expect(db.audits).toHaveLength(1);
    });

    it('same requestId but a different transaction id is a new charge (books, PAID)', async () => {
      const { db, pay } = swiss();

      await pay({ ...probe, requestId: 'r1' });
      const rest = await pay({
        ...probe,
        providerTransactionId: 'tx-2',
        expectedTotal: 0.3,
        requestId: 'r1',
      });

      expect(rest.replayed).toBe(false);
      expect(rest.totalPaid).toBe(0.3);
      expect(
        db.payments.map((p) => [p.amount, p.providerTransactionId]),
      ).toEqual([
        [4, 'tx-1'],
        [0.3, 'tx-2'],
      ]);
      expect(byId(db.orders, 'o1')).toMatchObject({
        paidAmount: 4.3,
        paymentStatus: PaymentStatus.PAID,
      });
    });

    it('same requestId but a different payment method is a new charge', async () => {
      const { db, pay } = swiss();

      await pay({
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.CARD as const,
        expectedTotal: 4,
        requestId: 'r1',
      });
      const rest = await pay({
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.CASH as const,
        amountReceived: 0.5,
        requestId: 'r1',
      });

      expect(rest.replayed).toBe(false);
      expect(db.payments.map((p) => [p.paymentMethod, p.amount])).toEqual([
        [PaymentMethod.CARD, 4],
        [PaymentMethod.CASH, 0.3],
      ]);
      expect(byId(db.orders, 'o1').paymentStatus).toBe(PaymentStatus.PAID);
    });

    it('a paid order plus an open one with the same tx id: 409, nothing booked (no partial replay)', async () => {
      const { db, pay } = swiss();

      await pay({ ...probe, expectedTotal: 4.3 });
      expect(byId(db.orders, 'o1').paymentStatus).toBe(PaymentStatus.PAID);

      await expect(
        pay({ ...probe, orderIds: ['o1', 'o2'], expectedTotal: 3.65 }),
      ).rejects.toMatchObject({
        status: 409,
        response: {
          code: 'PAYMENT_TRANSACTION_ALREADY_BOOKED',
          reason: 'PAYMENT_TRANSACTION_ALREADY_BOOKED',
        },
      });
      expect(db.payments).toHaveLength(1);
      expect(byId(db.orders, 'o2').paymentStatus).toBe(PaymentStatus.UNPAID);
      expect(
        db.orderEvents.filter((e) => e.type === 'payment_repeat_ignored'),
      ).toEqual([]);
    });

    it('same requestId on a wider set of orders: 409, nothing booked', async () => {
      const { db, pay } = swiss();
      const cash = {
        paymentMethod: PaymentMethod.CASH as const,
        amountReceived: 10,
        requestId: 'r1',
      };

      await pay({ ...cash, orderIds: ['o1'] });
      await expect(
        pay({ ...cash, orderIds: ['o1', 'o2'] }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(db.payments).toHaveLength(1);
    });

    it('a replayed cash payment returns the original change', async () => {
      const { db, pay } = swiss();
      const cash = {
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.CASH as const,
        amountReceived: 10,
        requestId: 'c1',
      };

      const first = await pay(cash);
      const again = await pay(cash);

      expect(first).toMatchObject({ change: 5.7, replayed: false });
      expect(again).toMatchObject({ change: 5.7, replayed: true });
      expect(db.payments).toHaveLength(1);
    });

    it('same requestId but a different expectedTotal is a new charge', async () => {
      const { db, pay } = swiss();
      const card = {
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.CARD as const,
        requestId: 'r1',
      };

      await pay({ ...card, expectedTotal: 4 });
      await pay({ ...card, expectedTotal: 0.3 });

      expect(db.payments.map((p) => p.amount)).toEqual([4, 0.3]);
    });

    it('card without any id: a second charge of the same amount is a new charge (booked, order paid)', async () => {
      const { db, pay } = swiss();
      db.orders.push(order('o8', { subtotal: 8, total: 8, roundingAmount: 0 }));
      db.items.push(item('i8', 'o8', { totalPrice: 8, taxRate: 8.1 }));
      // Veraltetes Angebot: 4,00 belastet statt 8,00 → gebucht, markiert.
      const card = {
        orderIds: ['o8'],
        paymentMethod: PaymentMethod.CARD as const,
        expectedTotal: 4,
      };

      await pay(card);
      expect(byId(db.orders, 'o8')).toMatchObject({
        paidAmount: 4,
        paymentStatus: PaymentStatus.PARTLY_PAID,
      });

      // Die Kasse kassiert den Rest (4,00), wieder ohne Kennung: ohne
      // `requestId` und Transaktions-ID keine Wiederholung, sondern eine
      // neue Belastung.
      const second = await pay(card);

      expect(second.replayed).toBe(false);
      expect(second.totalPaid).toBe(4);
      expect(db.payments.map((p) => p.amount)).toEqual([4, 4]);
      expect(byId(db.orders, 'o8')).toMatchObject({
        paidAmount: 8,
        paymentStatus: PaymentStatus.PAID,
      });
      // Nur die erste Belastung wich ab.
      expect(db.audits).toHaveLength(1);
    });

    it('same requestId: the retry returns the first booking', async () => {
      const { db, pay } = swiss();
      const withRequest = {
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.CARD as const,
        expectedTotal: 4,
        requestId: 'checkout-1',
      };

      const first = await pay(withRequest);
      const again = await pay(withRequest);

      expect(first.replayed).toBe(false);
      expect(again.replayed).toBe(true);

      expect(db.payments).toHaveLength(1);
      expect(db.payments[0].metadata).toMatchObject({
        requestId: 'checkout-1',
      });
      expect(byId(db.orders, 'o1').paidAmount).toBe(4);
    });

    it('a new requestId is a new charge, even with the same amount', async () => {
      const { db, pay } = swiss();
      const card = {
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.CARD as const,
        expectedTotal: 4,
      };

      await pay({ ...card, requestId: 'checkout-1' });
      await pay({ ...card, requestId: 'checkout-2' });

      expect(db.payments.map((p) => p.amount)).toEqual([4, 4]);
    });

    it('a different transaction id on the partly paid order books normally', async () => {
      const { db, pay } = swiss();

      await pay(probe);
      const rest = await pay({
        ...probe,
        providerTransactionId: 'tx-2',
        expectedTotal: 0.3,
      });

      expect(rest.totalPaid).toBe(0.3);
      expect(
        db.payments.map((p) => [p.amount, p.providerTransactionId]),
      ).toEqual([
        [4, 'tx-1'],
        [0.3, 'tx-2'],
      ]);
      expect(byId(db.orders, 'o1')).toMatchObject({
        total: 4.3,
        paidAmount: 4.3,
        paymentStatus: PaymentStatus.PAID,
      });
    });

    it('the rest by card without id (0.30) is a new charge, not a retry', async () => {
      const { db, pay } = swiss();

      await pay({
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.CARD as const,
        expectedTotal: 4,
      });
      await pay({
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.CARD as const,
        expectedTotal: 0.3,
      });

      expect(db.payments.map((p) => p.amount)).toEqual([4, 0.3]);
      expect(byId(db.orders, 'o1').paymentStatus).toBe(PaymentStatus.PAID);
    });
  });

  /*
   * Eine Transaktions-ID ist genau eine Belastung. Ist sie in der
   * Organisation schon gebucht, wird sie nie fuer andere Bestellungen noch
   * einmal gebucht: Wiederholung (Anfrage ⊆ Buchung) oder 409, nichts
   * gebucht — egal ob die Bestellungen offen, teilbezahlt oder bezahlt sind.
   */
  describe('a booked transaction id is never booked for other orders', () => {
    const tx1 = {
      orderIds: ['o1'],
      paymentMethod: PaymentMethod.SUMUP_TERMINAL as const,
      providerTransactionId: 'tx-1',
    };
    const alreadyBooked = {
      status: 409,
      response: {
        code: 'PAYMENT_TRANSACTION_ALREADY_BOOKED',
        params: { providerTransactionId: 'tx-1' },
      },
    };
    const state = (db: FakeDb) =>
      JSON.stringify([
        db.orders,
        db.items,
        db.payments,
        db.audits,
        db.orderEvents,
      ]);

    // Probe aus dem Review: o1 (4,30) mit tx-1 nur 4,00 belastet, dann
    // [o1, o2] mit tx-1 — frueher 7,95 gebucht fuer eine Belastung von 4,00.
    it.each([
      ['without expectedTotal', {}],
      ['with the first amount', { expectedTotal: 4 }],
      ['with the open rest', { expectedTotal: 3.95 }],
    ])(
      'part-paid order plus another one, same tx id (%s): 409, nothing booked',
      async (_name, extra) => {
        const { db, pay, gateway, print } = swiss();

        await pay({ ...tx1, expectedTotal: 4 });
        expect(byId(db.orders, 'o1').paymentStatus).toBe(
          PaymentStatus.PARTLY_PAID,
        );
        const before = state(db);
        gateway.notifyPaymentReceived.mockClear();
        gateway.notifyOrderUpdated.mockClear();
        print.handlePaymentReceived.mockClear();

        await expect(
          pay({ ...tx1, orderIds: ['o1', 'o2'], ...extra }),
        ).rejects.toMatchObject(alreadyBooked);

        expect(state(db)).toBe(before);
        expect(
          db.payments.map((p) => [
            p.orderId,
            p.amount,
            p.providerTransactionId,
          ]),
        ).toEqual([['o1', 4, 'tx-1']]);
        expect(byId(db.orders, 'o1')).toMatchObject({
          paidAmount: 4,
          paymentStatus: PaymentStatus.PARTLY_PAID,
        });
        expect(byId(db.orders, 'o2')).toMatchObject({
          paidAmount: 0,
          paymentStatus: PaymentStatus.UNPAID,
          status: OrderStatus.OPEN,
        });
        expect(byId(db.items, 'i2').paidQuantity).toBe(0);
        // Nur die erste Buchung steht im Protokoll und im Verlauf.
        expect(db.audits).toHaveLength(1);
        expect(db.orderEvents.map((e) => e.type)).toEqual([
          'payment_total_mismatch',
        ]);
        expect(gateway.notifyPaymentReceived).not.toHaveBeenCalled();
        expect(gateway.notifyOrderUpdated).not.toHaveBeenCalled();
        expect(print.handlePaymentReceived).not.toHaveBeenCalled();
      },
    );

    it('another open order alone with the tx id of a booked one: 409, nothing booked', async () => {
      const { db, pay } = swiss();

      await pay({ ...tx1, expectedTotal: 4.3 });
      expect(byId(db.orders, 'o1').paymentStatus).toBe(PaymentStatus.PAID);
      const before = state(db);

      await expect(
        pay({ ...tx1, orderIds: ['o2'], expectedTotal: 3.65 }),
      ).rejects.toMatchObject(alreadyBooked);

      expect(state(db)).toBe(before);
      expect(db.payments).toHaveLength(1);
      expect(byId(db.orders, 'o2').paymentStatus).toBe(PaymentStatus.UNPAID);
    });

    it('the transaction id of a token sale: 409, nothing booked', async () => {
      const { db, pay } = swiss();
      // Markenverkauf per SumUp mit derselben Belastung.
      db.tokenTransactions.push({
        id: 'tt-1',
        organizationId: ORG,
        kind: 'sale',
        paymentMethod: 'sumup_terminal',
        providerTransactionId: 'tx-1',
      });
      const before = state(db);

      await expect(pay({ ...tx1, expectedTotal: 4.3 })).rejects.toMatchObject(
        alreadyBooked,
      );

      expect(state(db)).toBe(before);
      expect(db.payments).toHaveLength(0);
    });

    it('a charge claimed by another booking without a stored id: 409, nothing booked', async () => {
      const { db, pay } = swiss();
      // z. B. Einzelzahlung der Kasse (speichert keine ID), nur beansprucht.
      db.claims.push(`${ORG}|SUMUP|tx-1`);
      const before = state(db);

      await expect(pay({ ...tx1, expectedTotal: 4.3 })).rejects.toMatchObject(
        alreadyBooked,
      );

      expect(state(db)).toBe(before);
      expect(db.claims).toEqual([`${ORG}|SUMUP|tx-1`]);
    });

    it('one charge for several orders: the id on every payment, claimed once; a retry claims nothing', async () => {
      const { db, pay } = swiss();

      await pay({ ...tx1, orderIds: ['o1', 'o2'] });
      expect(
        db.payments.map((p) => [p.orderId, p.providerTransactionId]),
      ).toEqual([
        ['o1', 'tx-1'],
        ['o2', 'tx-1'],
      ]);
      expect(db.claims).toEqual([`${ORG}|SUMUP|tx-1`]);

      const retry = await pay({ ...tx1, orderIds: ['o1', 'o2'] });
      expect(retry.replayed).toBe(true);
      expect(db.payments).toHaveLength(2);
      expect(db.claims).toEqual([`${ORG}|SUMUP|tx-1`]);
    });

    it('booked earlier, since refunded and stored with spaces: still the same charge (409)', async () => {
      const { db, pay } = swiss();
      // Aeltere Buchung (ohne Anspruch) an einer anderen Bestellung.
      db.orders.push(
        order('o9', { paymentStatus: PaymentStatus.REFUNDED, paidAmount: 4 }),
      );
      db.payments.push({
        id: 'p-old',
        orderId: 'o9',
        amount: 4,
        paymentMethod: PaymentMethod.SUMUP_TERMINAL,
        providerTransactionId: ' tx-1 ',
        status: 'refunded',
        metadata: {},
      });
      const before = state(db);

      await expect(pay({ ...tx1, expectedTotal: 4.3 })).rejects.toMatchObject(
        alreadyBooked,
      );

      expect(state(db)).toBe(before);
      expect(db.claims).toEqual([]);
    });

    it('card (foreign terminal) with a booked transaction id: 409 as well', async () => {
      const { db, pay } = swiss();
      const card = { ...tx1, paymentMethod: PaymentMethod.CARD as const };

      await pay({ ...card, expectedTotal: 4 });
      await expect(
        pay({ ...card, orderIds: ['o1', 'o2'] }),
      ).rejects.toMatchObject(alreadyBooked);

      expect(db.payments).toHaveLength(1);
    });

    it('a stale requestId does not get a booked transaction id through (409)', async () => {
      const { db, pay } = swiss();

      // r1: Karte ohne ID auf o1; tx-1: SumUp auf o2.
      await pay({
        orderIds: ['o1'],
        paymentMethod: PaymentMethod.CARD as const,
        expectedTotal: 4,
        requestId: 'r1',
      });
      await pay({ ...tx1, orderIds: ['o2'], expectedTotal: 3.65 });
      const before = state(db);

      // Gleiche requestId, aber andere Zahlart: keine Wiederholung von r1 —
      // und tx-1 gehoert zu o2.
      await expect(
        pay({ ...tx1, expectedTotal: 0.3, requestId: 'r1' }),
      ).rejects.toMatchObject(alreadyBooked);

      expect(state(db)).toBe(before);
      expect(byId(db.orders, 'o1').paymentStatus).toBe(
        PaymentStatus.PARTLY_PAID,
      );
    });

    it('the same transaction id in another organization does not match (books normally)', async () => {
      const { db, pay, service } = swiss();
      db.orders.push(
        order('x1', {
          organizationId: 'org-2',
          subtotal: 4.32,
          total: 4.3,
          roundingAmount: -0.02,
        } as Partial<Order>),
      );
      db.items.push(item('ix', 'x1', { totalPrice: 4.32, taxRate: 8.1 }));
      await service.payBatch('org-2', 'device-9', {
        ...tx1,
        orderIds: ['x1'],
      } as BatchPaymentDto);
      expect(byId(db.orders, 'x1').paymentStatus).toBe(PaymentStatus.PAID);

      const result = await pay(tx1);

      expect(result.replayed).toBe(false);
      expect(result.totalPaid).toBe(4.3);
      expect(
        db.payments.map((p) => [p.orderId, p.amount, p.providerTransactionId]),
      ).toEqual([
        ['x1', 4.3, 'tx-1'],
        ['o1', 4.3, 'tx-1'],
      ]);
      expect(byId(db.orders, 'o1').paymentStatus).toBe(PaymentStatus.PAID);
      // Die Bestellung der anderen Organisation bleibt unerreichbar.
      await expect(pay({ ...tx1, orderIds: ['x1'] })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('a retry naming a subset of the booked orders still replays', async () => {
      const { db, pay } = swiss();
      const both = { ...tx1, orderIds: ['o1', 'o2'], expectedTotal: 7.95 };

      const first = await pay(both);
      expect(first.totalPaid).toBe(7.95);
      const booked = JSON.stringify([db.orders, db.items, db.payments]);

      for (const id of ['o1', 'o2']) {
        const again = await pay({ ...tx1, orderIds: [id] });
        expect(again.replayed).toBe(true);
        expect(again.payments.map((p) => p.orderId)).toEqual([id]);
        expect(again.orders.map((o) => o.id)).toEqual([id]);
      }
      const exact = await pay(both);
      expect(exact.replayed).toBe(true);
      expect(exact.totalPaid).toBe(7.95);

      expect(db.payments.map((p) => [p.orderId, p.amount])).toEqual([
        ['o1', 4.3],
        ['o2', 3.65],
      ]);
      expect(JSON.stringify([db.orders, db.items, db.payments])).toBe(booked);
    });

    it('a retry naming only the order the charge did not reach replays, books nothing', async () => {
      const { db, pay } = swiss();

      // 4,00 fuer [o1, o2] (7,95): alles auf o1, o2 bekommt keine Zahlung.
      await pay({ ...tx1, orderIds: ['o1', 'o2'], expectedTotal: 4 });
      expect(db.payments.map((p) => [p.orderId, p.amount])).toEqual([
        ['o1', 4],
      ]);

      const again = await pay({ ...tx1, orderIds: ['o2'], expectedTotal: 4 });

      expect(again.replayed).toBe(true);
      expect(again.payments).toEqual([]);
      expect(db.payments.map((p) => [p.orderId, p.amount])).toEqual([
        ['o1', 4],
      ]);
      expect(byId(db.orders, 'o2')).toMatchObject({
        paidAmount: 0,
        paymentStatus: PaymentStatus.UNPAID,
      });
    });

    /** Rohe Abfragen und gelesene Zahlungen der Buchung, in Reihenfolge. */
    function traced(db: FakeDb) {
      const calls: unknown[][] = [];
      const manager = db.manager.bind(db);
      jest.spyOn(db, 'manager').mockImplementation(() => {
        const real = manager();
        return {
          ...real,
          query: (sql: string, params: unknown[] = []) => {
            calls.push(['query', sql, params]);
            return real.query(sql, params);
          },
          find: (
            entity: unknown,
            opts: { where?: Record<string, unknown> },
          ) => {
            if (entity === Payment) calls.push(['payments', opts.where]);
            return real.find(entity, opts);
          },
        };
      });
      return calls;
    }

    it('looks the id up in its own organization only, under an advisory lock per organization and id', async () => {
      const { db, pay } = swiss();
      const calls = traced(db);

      await pay({ ...tx1, providerTransactionId: ' tx-1 ' });

      expect(
        calls.map((c) => (c[0] === 'query' ? c : [c[0], plainWhere(c[1])])),
      ).toEqual([
        ['payments', { orderId: { in: ['o1'] }, status: 'captured' }],
        [
          'query',
          'SELECT pg_advisory_xact_lock($1, hashtext($2))',
          [PAYMENT_TRANSACTION_LOCK_NAMESPACE, `${ORG}:tx-1`],
        ],
        // Erfasste und erstattete Zahlungen, ID ohne Leerzeichen am Rand.
        [
          'payments',
          {
            providerTransactionId: {
              raw: 'col IS NOT NULL AND TRIM(col) = :providerTransactionId',
              params: { providerTransactionId: 'tx-1' },
            },
            status: { in: ['captured', 'refunded'] },
            order: { organizationId: ORG },
          },
        ],
        // Neue Belastung: einmal beansprucht (Anbieter SumUp, gekuerzte ID).
        [
          'query',
          expect.stringContaining('INSERT INTO payment_transactions'),
          [ORG, PaymentProvider.SUMUP, 'tx-1'],
        ],
      ]);
      expect(db.claims).toEqual([`${ORG}|SUMUP|tx-1`]);
    });

    it('without requestId and transaction id: no lock, no payments read', async () => {
      const { db, pay } = swiss();
      const calls = traced(db);

      // Bar und Karte ohne requestId und ohne Transaktions-ID: keine
      // Zahlungen gelesen (ohne Kennung keine Wiederholung).
      await pay({ orderIds: ['o1'], amountReceived: 5 });
      await pay({ orderIds: ['o2'], paymentMethod: PaymentMethod.CARD });

      expect(calls).toEqual([]);
      expect(db.payments.map((p) => [p.orderId, p.amount])).toEqual([
        ['o1', 4.3],
        ['o2', 3.65],
      ]);
    });

    it('a transaction id on a method without a charge (cash) is not looked up', async () => {
      const { db, pay } = swiss();
      await pay({ ...tx1, expectedTotal: 4.3 });
      const calls = traced(db);

      const result = await pay({
        orderIds: ['o2'],
        amountReceived: 5,
        providerTransactionId: 'tx-1',
      });

      expect(calls).toEqual([]);
      expect(result.replayed).toBe(false);
      expect(byId(db.orders, 'o2').paymentStatus).toBe(PaymentStatus.PAID);
    });
  });

  it('EUR: a matching expectedTotal books as before; a stale one rejects cash', async () => {
    const { db, pay } = setup();
    db.orders.push(order('o1'), order('o2'));
    db.items.push(item('i1', 'o1'), item('i2', 'o2'));

    await expect(
      pay({ orderIds: ['o1', 'o2'], expectedTotal: 19.99, amountReceived: 20 }),
    ).rejects.toMatchObject({
      response: {
        code: 'PAYABLE_TOTAL_MISMATCH',
        message: expect.stringContaining('20,00 €') as unknown,
      },
    });
    const result = await pay({
      orderIds: ['o1', 'o2'],
      paymentMethod: PaymentMethod.CARD,
      expectedTotal: 20,
    });
    expect(result.totalPaid).toBe(20);
    expect(db.audits).toHaveLength(0);
  });
});
