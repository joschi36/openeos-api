import { Logger } from '@nestjs/common';
import { FindOperator, type Repository } from 'typeorm';

import { Device } from '../../database/entities/device.entity';
import { Event, EventStatus } from '../../database/entities/event.entity';
import { Order } from '../../database/entities/order.entity';
import { OrderItem } from '../../database/entities/order-item.entity';
import { OrderItemPayment } from '../../database/entities/order-item-payment.entity';
import { Organization } from '../../database/entities/organization.entity';
import {
  Payment,
  PaymentMethod,
  PaymentProvider,
} from '../../database/entities/payment.entity';
import { TokenTransaction } from '../../database/entities/token-transaction.entity';
import type { TokenType } from '../../database/entities/token-type.entity';
import type { User } from '../../database/entities/user.entity';
import { DeviceApiController } from '../devices/device-api.controller';
import type { GatewayService } from '../gateway/gateway.service';
import type { OrderPrintService } from '../print-jobs/order-print.service';
import { TokenTransactionsService } from '../tokens/token-transactions.service';
import {
  CHARGED_PROVIDERS,
  PAYMENT_TRANSACTION_LOCK_NAMESPACE,
  assertTransactionNotBooked,
  chargedTransactionId,
} from './payment-transaction';
import { CHARGED_PAYMENT_METHODS } from './payments-batch.service';
import { PaymentsService } from './payments.service';

/*
 * Eine Transaktions-ID einer Karten-/SumUp-Zahlung ist genau eine
 * Belastung und wird je Organisation nur einmal gebucht — nicht nur in der
 * Sammelzahlung und der Bestellung mit Zahlung (payments-batch.spec,
 * device-orders.spec), sondern auch bei Einzel- und Teilzahlung und beim
 * Markenverkauf (Finding 5, Review #224).
 */

const ORG_ID = '7d0c7a52-4f43-4a3e-9f8e-0f2b8f3f1a11';

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

const alreadyBooked = {
  status: 409,
  response: {
    code: 'PAYMENT_TRANSACTION_ALREADY_BOOKED',
    params: { providerTransactionId: 'tx-1' },
  },
};

interface Booked {
  payments?: unknown[];
  tokenSales?: unknown[];
  /** Schon beanspruchte Belastungen (`Organisation|Anbieter|ID`). */
  claims?: string[];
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

/** Manager einer Transaktion: Sperre, Suche, Repositories der Buchung. */
function fakeManager(
  booked: Booked = {},
  repositories: ReadonlyArray<readonly [unknown, unknown]> = [],
) {
  const calls: unknown[][] = [];
  const byEntity = new Map(repositories);
  const manager = {
    query: jest.fn((sql: string, params: unknown[]) => {
      if (sql.includes('INSERT INTO payment_transactions')) {
        calls.push(['claim', params]);
        const key = params.join('|');
        if (booked.claims?.includes(key)) return Promise.resolve([]);
        return Promise.resolve([{ provider_transaction_id: params[2] }]);
      }
      calls.push(['query', sql, params]);
      return Promise.resolve([]);
    }),
    find: jest.fn(
      (entity: unknown, opts: { where?: Record<string, unknown> }) => {
        const payments = entity === Payment;
        calls.push([payments ? 'payments' : 'tokenSales', opts.where]);
        if (!payments && entity !== TokenTransaction) {
          throw new Error('unexpected entity');
        }
        return Promise.resolve(
          (payments ? booked.payments : booked.tokenSales) ?? [],
        );
      },
    ),
    getRepository: (entity: unknown) => {
      const repository = byEntity.get(entity);
      if (!repository) throw new Error('No repository mock for this entity');
      return repository;
    },
  };
  let active = false;
  const transaction = jest.fn(async (work: (m: typeof manager) => unknown) => {
    active = true;
    try {
      return await work(manager);
    } finally {
      active = false;
    }
  });
  return { manager, calls, transaction, inTransaction: () => active };
}

describe('chargedTransactionId', () => {
  it('only card and SumUp terminal carry a charge (as in the batch payment)', () => {
    expect(Object.keys(CHARGED_PROVIDERS).sort()).toEqual(
      [...CHARGED_PAYMENT_METHODS].sort(),
    );
    expect(CHARGED_PROVIDERS[PaymentMethod.CARD]).toBe(PaymentProvider.CARD);
    expect(CHARGED_PROVIDERS[PaymentMethod.SUMUP_TERMINAL]).toBe(
      PaymentProvider.SUMUP,
    );
  });

  it('trims the id and ignores other methods and empty ids', () => {
    expect(chargedTransactionId(PaymentMethod.CARD, ' tx-1 ')).toBe('tx-1');
    expect(chargedTransactionId(PaymentMethod.SUMUP_TERMINAL, 'tx-1')).toBe(
      'tx-1',
    );
    expect(chargedTransactionId(PaymentMethod.CASH, 'tx-1')).toBeNull();
    expect(chargedTransactionId(PaymentMethod.TEST_CARD, 'tx-1')).toBeNull();
    expect(chargedTransactionId(PaymentMethod.CARD, '  ')).toBeNull();
    expect(chargedTransactionId(PaymentMethod.CARD, undefined)).toBeNull();
  });
});

describe('assertTransactionNotBooked', () => {
  it('locks per organization and id, then looks for payments and token sales of the organization', async () => {
    const { manager, calls } = fakeManager();

    await assertTransactionNotBooked(
      manager as never,
      ORG_ID,
      PaymentMethod.SUMUP_TERMINAL,
      ' tx-1 ',
    );

    const trimmed = {
      raw: 'col IS NOT NULL AND TRIM(col) = :providerTransactionId',
      params: { providerTransactionId: 'tx-1' },
    };
    expect(
      calls.map((c) =>
        c[0] === 'payments' || c[0] === 'tokenSales'
          ? [c[0], plainWhere(c[1])]
          : c,
      ),
    ).toEqual([
      [
        'query',
        'SELECT pg_advisory_xact_lock($1, hashtext($2))',
        [PAYMENT_TRANSACTION_LOCK_NAMESPACE, `${ORG_ID}:tx-1`],
      ],
      // Erfasste und erstattete Zahlungen, ID ohne Leerzeichen am Rand.
      [
        'payments',
        {
          providerTransactionId: trimmed,
          status: { in: ['captured', 'refunded'] },
          order: { organizationId: ORG_ID },
        },
      ],
      [
        'tokenSales',
        { organizationId: ORG_ID, providerTransactionId: trimmed },
      ],
      ['claim', [ORG_ID, PaymentProvider.SUMUP, 'tx-1']],
    ]);
  });

  it.each([
    ['a captured payment', { payments: [{ id: 'p-1' }] }],
    ['a token sale', { tokenSales: [{ id: 'tt-1' }] }],
  ])('booked as %s: 409', async (_label, booked) => {
    const { manager } = fakeManager(booked);
    await expect(
      assertTransactionNotBooked(
        manager as never,
        ORG_ID,
        PaymentMethod.CARD,
        'tx-1',
      ),
    ).rejects.toMatchObject(alreadyBooked);
  });

  it('claimed already, even without a stored row (e.g. a device single payment keeps no id): 409', async () => {
    const { manager } = fakeManager({ claims: [`${ORG_ID}|CARD|tx-1`] });
    await expect(
      assertTransactionNotBooked(
        manager as never,
        ORG_ID,
        PaymentMethod.CARD,
        'tx-1',
      ),
    ).rejects.toMatchObject(alreadyBooked);
  });

  it('the claim is per provider: the same id from the other provider is another charge', async () => {
    const { manager, calls } = fakeManager({
      claims: [`${ORG_ID}|CARD|tx-1`],
    });
    await assertTransactionNotBooked(
      manager as never,
      ORG_ID,
      PaymentMethod.SUMUP_TERMINAL,
      'tx-1',
    );
    expect(calls.at(-1)).toEqual([
      'claim',
      [ORG_ID, PaymentProvider.SUMUP, 'tx-1'],
    ]);
  });

  it.each([
    ['cash', PaymentMethod.CASH, 'tx-1'],
    ['a test card', PaymentMethod.TEST_CARD, 'tx-1'],
    ['a card without id', PaymentMethod.CARD, undefined],
  ])('nothing to check for %s', async (_label, method, id) => {
    const { manager, calls } = fakeManager({ payments: [{ id: 'p-1' }] });
    await assertTransactionNotBooked(manager as never, ORG_ID, method, id);
    expect(calls).toEqual([]);
  });
});

function openOrder(): Order {
  return {
    id: 'order-1',
    organizationId: ORG_ID,
    eventId: 'event-1',
    orderNumber: 'A-1',
    total: 10,
    paidAmount: 0,
    paymentStatus: 'unpaid',
    isTest: false,
    items: [
      {
        id: 'item-1',
        productName: 'Bier',
        quantity: 2,
        paidQuantity: 0,
        unitPrice: 5,
        optionsPrice: 0,
        status: 'pending',
        productionStationId: null,
      },
    ] as unknown as OrderItem[],
  } as unknown as Order;
}

function repositories(booked: Booked) {
  const organization = {
    id: ORG_ID,
    country: 'DE',
    operatingMode: 'full',
    operatingModeLegacy: false,
    tseActive: false,
    settings: { currency: 'EUR', integrations: { sumup: { enabled: true } } },
  } as unknown as Organization;
  const organizationRepository = {
    findOne: jest.fn(() => Promise.resolve(organization)),
  };
  // Was gespeichert wurde und ob innerhalb der Transaktion.
  const saves: [string, boolean][] = [];
  const saved =
    <T>(name: string) =>
    (row: T) => {
      saves.push([name, tx.inTransaction()]);
      return Promise.resolve(row);
    };
  const orderRepository = {
    findOne: jest.fn(() => Promise.resolve(openOrder())),
    save: jest.fn(saved<Order>('order')),
  };
  const orderItemRepository = {
    save: jest.fn(saved<OrderItem>('item')),
  };
  const orderItemPaymentRepository = {
    create: jest.fn((x: object) => x),
    save: jest.fn(saved<object>('itemPayment')),
  };
  const paymentRepository = {
    create: jest.fn((p: Partial<Payment>) => ({ id: 'payment-1', ...p })),
    save: jest.fn(saved<Payment>('payment')),
    findOne: jest.fn(() =>
      Promise.resolve({ id: 'payment-1', order: { organizationId: ORG_ID } }),
    ),
  };
  const tx = fakeManager(booked, [
    [Order, orderRepository],
    [OrderItem, orderItemRepository],
    [OrderItemPayment, orderItemPaymentRepository],
    [Payment, paymentRepository],
  ]);
  const manager = { transaction: tx.transaction };
  Object.assign(orderRepository, { manager });
  Object.assign(paymentRepository, { manager });
  return {
    organizationRepository,
    orderRepository,
    orderItemRepository,
    orderItemPaymentRepository,
    paymentRepository,
    calls: tx.calls,
    saves,
  };
}

function deviceSetup(booked: Booked) {
  const repos = repositories(booked);
  const event = { id: 'event-1', status: EventStatus.ACTIVE };
  const eventRepository = {
    find: jest.fn(() => Promise.resolve([event])),
    findOne: jest.fn(() => Promise.resolve(event)),
  };
  const none = undefined as never;
  const controller = new DeviceApiController(
    repos.organizationRepository as unknown as Repository<Organization>,
    eventRepository as unknown as Repository<Event>,
    none,
    none,
    repos.orderRepository as unknown as Repository<Order>,
    repos.orderItemRepository as unknown as Repository<OrderItem>,
    repos.paymentRepository as unknown as Repository<Payment>,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    { sendOpenCashDrawer: jest.fn() } as unknown as GatewayService,
    {
      handlePaymentReceived: jest.fn(() => Promise.resolve()),
    } as unknown as OrderPrintService,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
  );
  const device = {
    id: 'device-1',
    organizationId: ORG_ID,
    settings: {},
  } as unknown as Device;
  const pay = (paymentMethod: PaymentMethod, providerTransactionId?: string) =>
    controller.createPayment(device, {
      orderId: 'order-1',
      amount: 5,
      paymentMethod,
      providerTransactionId,
    });
  return { ...repos, pay };
}

function adminSetup(booked: Booked) {
  const repos = repositories(booked);
  const service = new PaymentsService(
    repos.paymentRepository as never,
    repos.orderRepository as never,
    repos.orderItemRepository as never,
    repos.orderItemPaymentRepository as never,
    { findOne: jest.fn(() => Promise.resolve({ role: 'admin' })) } as never,
    repos.organizationRepository as never,
    {
      handlePaymentReceived: jest.fn(() => Promise.resolve()),
    } as never,
  );
  const user = { id: 'user-1' } as User;
  const pay = (paymentMethod: PaymentMethod, providerTransactionId?: string) =>
    service.create(
      ORG_ID,
      { orderId: 'order-1', amount: 5, paymentMethod, providerTransactionId },
      user,
    );
  const split = (
    paymentMethod: PaymentMethod,
    providerTransactionId?: string,
  ) =>
    service.createSplitPayment(
      ORG_ID,
      {
        orderId: 'order-1',
        amount: 5,
        paymentMethod,
        items: [{ orderItemId: 'item-1', quantity: 1 }],
        providerTransactionId,
      },
      user,
    );
  return { ...repos, pay, split };
}

describe.each([
  ['POST /device-api/payments', (b: Booked) => deviceSetup(b), 'pay'],
  ['POST /organizations/:id/payments', (b: Booked) => adminSetup(b), 'pay'],
  [
    'POST /organizations/:id/payments/split',
    (b: Booked) => adminSetup(b),
    'split',
  ],
] as const)(
  '%s: a booked transaction id is not booked again',
  (_label, setup, how) => {
    const payOf = (s: ReturnType<typeof setup>) =>
      how === 'split' && 'split' in s ? s.split : s.pay;

    it.each([
      ['payment', { payments: [{ id: 'p-0' }] }],
      ['token sale', { tokenSales: [{ id: 'tt-0' }] }],
      ['charge (claim only)', { claims: [`${ORG_ID}|SUMUP|tx-1`] }],
    ])(
      'card with the id of a booked %s: 409, nothing booked',
      async (_kind, booked) => {
        const s = setup(booked);
        await expect(
          payOf(s)(PaymentMethod.SUMUP_TERMINAL, 'tx-1'),
        ).rejects.toMatchObject(alreadyBooked);
        expect(s.paymentRepository.save).not.toHaveBeenCalled();
        expect(s.orderRepository.save).not.toHaveBeenCalled();
      },
    );

    it('a new transaction id is checked under the lock and booked', async () => {
      const s = setup({});
      await payOf(s)(PaymentMethod.CARD, 'tx-1');
      expect(s.calls[0]).toEqual([
        'query',
        'SELECT pg_advisory_xact_lock($1, hashtext($2))',
        [PAYMENT_TRANSACTION_LOCK_NAMESPACE, `${ORG_ID}:tx-1`],
      ]);
      expect(s.paymentRepository.save).toHaveBeenCalledTimes(1);
      // Zahlung und Bestellung (Betrag, Status) in derselben Transaktion
      // wie Pruefung und Anspruch.
      expect(s.saves.map(([name]) => name)).toEqual(
        expect.arrayContaining(['payment', 'order']),
      );
      expect(s.saves.every(([, inside]) => inside)).toBe(true);
    });

    it('a card without id is booked as before, nothing looked up', async () => {
      const s = setup({ payments: [{ id: 'p-0' }] });
      await payOf(s)(PaymentMethod.CARD);
      expect(s.calls).toEqual([]);
      expect(s.paymentRepository.save).toHaveBeenCalledTimes(1);
      // Einzelzahlung ohne ID: wie bisher ohne Transaktion.
      if (how === 'pay') {
        expect(s.saves.some(([, inside]) => inside)).toBe(false);
      }
    });
  },
);

describe('TokenTransactionsService.sell: a booked transaction id is not sold again', () => {
  function setup(booked: Booked) {
    // Oesterreich: Marken ohne die deutsche TSE-Pflicht.
    const org = {
      id: ORG_ID,
      country: 'AT',
      operatingMode: 'full',
      operatingModeLegacy: false,
      settings: { currency: 'EUR', integrations: { sumup: { enabled: true } } },
    };
    const tx = fakeManager(booked);
    const numberLock = new Error('stop after the check (number lock)');
    const inner = {
      ...tx.manager,
      query: jest.fn((sql: string, params: unknown[]) => {
        if (
          sql.includes('pg_advisory_xact_lock') &&
          params[0] !== PAYMENT_TRANSACTION_LOCK_NAMESPACE
        ) {
          return Promise.reject(numberLock);
        }
        return tx.manager.query(sql, params);
      }),
    };
    const manager = {
      findOne: jest.fn((entity: unknown) =>
        Promise.resolve(entity === Organization ? org : null),
      ),
      getRepository: jest.fn(() => ({
        findOne: jest.fn(() => Promise.resolve(org)),
      })),
      transaction: jest.fn((work: (m: unknown) => unknown) =>
        Promise.resolve().then(() => work(inner)),
      ),
    };
    const service = new TokenTransactionsService(
      {
        manager,
        findOne: jest.fn(),
        create: jest.fn((x: object) => x),
      } as unknown as Repository<TokenTransaction>,
      {
        find: jest.fn(() =>
          Promise.resolve([
            {
              id: 'type-1',
              organizationId: ORG_ID,
              name: 'Getraenkemarke',
              value: 2,
              kind: 'multi_purpose',
              isActive: true,
              eventId: null,
              vatRate: null,
            },
          ]),
        ),
      } as unknown as Repository<TokenType>,
      {} as never,
      {} as GatewayService,
    );
    const sell = (paymentMethod: string, providerTransactionId?: string) =>
      service.sell(ORG_ID, {
        paymentMethod,
        lines: [{ tokenTypeId: 'type-1', count: 2 }],
        providerTransactionId,
      } as never);
    return { sell, calls: tx.calls, numberLock };
  }

  it.each([
    ['payment', { payments: [{ id: 'p-0' }] }],
    ['token sale', { tokenSales: [{ id: 'tt-0' }] }],
    ['charge (claim only)', { claims: [`${ORG_ID}|CARD|tx-1`] }],
  ])(
    'card with the id of a booked %s: 409 before the number is drawn',
    async (_kind, booked) => {
      const { sell } = setup(booked);
      await expect(sell('card', 'tx-1')).rejects.toMatchObject(alreadyBooked);
    },
  );

  it('a new transaction id passes the check and goes on to the number', async () => {
    const { sell, calls, numberLock } = setup({});
    await expect(sell('sumup_terminal', ' tx-1 ')).rejects.toBe(numberLock);
    expect(calls.map((c) => c[0])).toEqual([
      'query',
      'payments',
      'tokenSales',
      'claim',
    ]);
  });

  it('cash is not looked up', async () => {
    const { sell, calls, numberLock } = setup({ payments: [{ id: 'p-0' }] });
    await expect(sell('cash', 'tx-1')).rejects.toBe(numberLock);
    expect(calls).toEqual([]);
  });
});
