import {
  BadRequestException,
  HttpStatus,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { FindOperator, QueryFailedError } from 'typeorm';
import { Device } from '../../database/entities/device.entity';
import { Event, EventStatus } from '../../database/entities/event.entity';
import {
  OrderItem,
  OrderItemStatus,
} from '../../database/entities/order-item.entity';
import {
  Order,
  OrderFulfillmentType,
  OrderStatus,
  PaymentStatus,
} from '../../database/entities/order.entity';
import { Organization } from '../../database/entities/organization.entity';
import { Payment, PaymentMethod } from '../../database/entities/payment.entity';
import { AdminAuditLog } from '../../database/entities/admin-audit-log.entity';
import { OrderEvent } from '../../database/entities/order-event.entity';
import { TokenTransaction } from '../../database/entities/token-transaction.entity';
import { PaymentsBatchService } from '../payments/payments-batch.service';
import { Product } from '../../database/entities/product.entity';
import { CreateDeviceOrderDto } from './dto';
import { OrganizationRole } from '../../database/entities/user-organization.entity';
import { memberOperator, waiterOperator } from '../waiters/waiter-operator';
import { DeviceApiController } from './device-api.controller';
import {
  CLIENT_REQUEST_INDEX,
  DeviceTableLookup,
  TableCandidate,
  resolveDeviceOrderTable,
} from './device-order-table';

jest.mock('uuid', () => ({
  v4: () => jest.requireActual<typeof import('crypto')>('crypto').randomUUID(),
}));

const ORG = '0f6b2a9e-1c1d-4c3e-9a51-6f4f3c2b1a01';
const EVENT = '0f6b2a9e-1c1d-4c3e-9a51-6f4f3c2b1a02';
const OTHER_EVENT = '0f6b2a9e-1c1d-4c3e-9a51-6f4f3c2b1a03';
const AREA_A = '0f6b2a9e-1c1d-4c3e-9a51-6f4f3c2b1a10';
const AREA_B = '0f6b2a9e-1c1d-4c3e-9a51-6f4f3c2b1a11';
const T_A03 = '0f6b2a9e-1c1d-4c3e-9a51-6f4f3c2b1a20';
const T_B01 = '0f6b2a9e-1c1d-4c3e-9a51-6f4f3c2b1a21';
const T_OFF = '0f6b2a9e-1c1d-4c3e-9a51-6f4f3c2b1a22';
const PRODUCT = '0f6b2a9e-1c1d-4c3e-9a51-6f4f3c2b1a30';

const TABLES: TableCandidate[] = [
  { id: T_A03, label: 'A03', areaId: AREA_A, isActive: true },
  { id: T_B01, label: 'B01', areaId: AREA_B, isActive: true },
  { id: T_OFF, label: 'A99', areaId: AREA_A, isActive: false },
];

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});

function lookup(): DeviceTableLookup {
  const byKey = (label: string) =>
    TABLES.find((t) => t.label.toUpperCase() === label.trim().toUpperCase()) ??
    null;
  return {
    byId: (id) => Promise.resolve(TABLES.find((t) => t.id === id) ?? null),
    byLabel: (label) => Promise.resolve(byKey(label)),
    idByLabel: (label) => {
      const hit = byKey(label);
      return Promise.resolve(hit?.isActive ? hit.id : null);
    },
  };
}

async function reason(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { response: { reason: string } }).response.reason;
  }
  throw new Error('expected an error');
}

describe('resolveDeviceOrderTable (matrix §2.3)', () => {
  const counter = {
    fulfillmentType: OrderFulfillmentType.COUNTER_PICKUP,
    tableNumber: null,
    tableId: null,
  };

  it.each([
    ['counter device, free', 'counter', { mode: 'free' as const }],
    ['counter device, predefined', 'counter', { mode: 'predefined' as const }],
    ['table device, none', 'table', { mode: 'none' as const }],
  ])('%s → counter_pickup without table', async (_n, serviceMode, tables) => {
    await expect(
      resolveDeviceOrderTable(
        {
          serviceMode,
          eventTables: tables,
          tableId: T_A03,
          tableNumber: 'A03',
        },
        lookup(),
      ),
    ).resolves.toEqual(counter);
  });

  it('override counter_pickup on a table device drops the table (free + predefined)', async () => {
    for (const mode of ['free', 'predefined'] as const) {
      await expect(
        resolveDeviceOrderTable(
          {
            serviceMode: 'table',
            eventTables: { mode },
            fulfillmentType: OrderFulfillmentType.COUNTER_PICKUP,
            tableId: T_A03,
          },
          lookup(),
        ),
      ).resolves.toEqual(counter);
    }
  });

  it('table_service in the body is ignored on a counter device', async () => {
    await expect(
      resolveDeviceOrderTable(
        {
          serviceMode: 'counter',
          eventTables: { mode: 'free' },
          fulfillmentType: OrderFulfillmentType.TABLE_SERVICE,
          tableNumber: '12',
        },
        lookup(),
      ),
    ).resolves.toEqual(counter);
  });

  describe('free (default when the event has no table settings)', () => {
    it('keeps a free number and links a matching table best effort', async () => {
      await expect(
        resolveDeviceOrderTable(
          {
            serviceMode: undefined,
            eventTables: undefined,
            tableNumber: 'a03',
          },
          lookup(),
        ),
      ).resolves.toEqual({
        fulfillmentType: OrderFulfillmentType.TABLE_SERVICE,
        tableNumber: 'a03',
        tableId: T_A03,
      });
    });

    it('keeps an unknown number without a table and never rejects', async () => {
      await expect(
        resolveDeviceOrderTable(
          { serviceMode: 'table', tableNumber: '12' },
          lookup(),
        ),
      ).resolves.toEqual({
        fulfillmentType: OrderFulfillmentType.TABLE_SERVICE,
        tableNumber: '12',
        tableId: null,
      });
    });

    it('uses a valid tableId and its label when no number is sent', async () => {
      await expect(
        resolveDeviceOrderTable(
          { serviceMode: 'table', tableId: T_B01 },
          lookup(),
        ),
      ).resolves.toEqual({
        fulfillmentType: OrderFulfillmentType.TABLE_SERVICE,
        tableNumber: 'B01',
        tableId: T_B01,
      });
    });

    it('ignores an inactive or unknown tableId', async () => {
      await expect(
        resolveDeviceOrderTable(
          { serviceMode: 'table', tableId: T_OFF, tableNumber: '7' },
          lookup(),
        ),
      ).resolves.toEqual({
        fulfillmentType: OrderFulfillmentType.TABLE_SERVICE,
        tableNumber: '7',
        tableId: null,
      });
    });

    it('allows table service without any number (as before)', async () => {
      await expect(
        resolveDeviceOrderTable({ serviceMode: 'table' }, lookup()),
      ).resolves.toEqual({
        fulfillmentType: OrderFulfillmentType.TABLE_SERVICE,
        tableNumber: null,
        tableId: null,
      });
    });
  });

  describe('predefined', () => {
    const predefined = { mode: 'predefined' as const, areaIds: [AREA_A] };

    it('requires a table', async () => {
      const call = resolveDeviceOrderTable(
        { serviceMode: 'table', eventTables: predefined },
        lookup(),
      );
      await expect(call).rejects.toBeInstanceOf(BadRequestException);
      expect(await reason(call)).toBe('TABLE_REQUIRED');
    });

    it('takes the label snapshot of the table', async () => {
      await expect(
        resolveDeviceOrderTable(
          {
            serviceMode: 'table',
            eventTables: predefined,
            tableId: T_A03,
            tableNumber: 'whatever',
          },
          lookup(),
        ),
      ).resolves.toEqual({
        fulfillmentType: OrderFulfillmentType.TABLE_SERVICE,
        tableNumber: 'A03',
        tableId: T_A03,
      });
    });

    it('resolves a number to the table when no tableId is sent', async () => {
      await expect(
        resolveDeviceOrderTable(
          {
            serviceMode: 'table',
            eventTables: predefined,
            tableNumber: 'a03 ',
          },
          lookup(),
        ),
      ).resolves.toMatchObject({ tableId: T_A03, tableNumber: 'A03' });
    });

    it.each([
      ['inactive', { tableId: T_OFF }],
      ['outside the event areas', { tableId: T_B01 }],
      ['unknown id', { tableId: '0f6b2a9e-1c1d-4c3e-9a51-6f4f3c2b1aff' }],
      ['unknown number', { tableNumber: '12' }],
    ])('rejects a table that is %s', async (_n, table) => {
      const call = resolveDeviceOrderTable(
        { serviceMode: 'table', eventTables: predefined, ...table },
        lookup(),
      );
      await expect(call).rejects.toBeInstanceOf(NotFoundException);
      expect(await reason(call)).toBe('TABLE_NOT_FOUND');
    });

    it('accepts every area when areaIds is null', async () => {
      await expect(
        resolveDeviceOrderTable(
          {
            serviceMode: 'table',
            eventTables: { mode: 'predefined', areaIds: null },
            tableId: T_B01,
          },
          lookup(),
        ),
      ).resolves.toMatchObject({ tableId: T_B01 });
    });
  });
});

// ---------------------------------------------------------------------------
// DeviceApiController.createOrder / getOpenOrders mit kleiner In-Memory-DB

type Row = Record<string, unknown> & { id: string };

function instance<T extends object>(
  entity: new () => T,
  data: Record<string, unknown>,
): T {
  return Object.assign(Object.create(entity.prototype as object) as T, data);
}

class FakeDb {
  orders: Row[] = [];
  items: Row[] = [];
  products: Row[] = [];
  events: Row[] = [];
  organizations: Row[] = [{ id: ORG, settings: {} }];
  payments: Row[] = [];
  tokenTransactions: Row[] = [];
  audits: Record<string, unknown>[] = [];
  orderEvents: Record<string, unknown>[] = [];
  private seq = 0;

  rowsOf(entity: unknown): Row[] {
    if (entity === Order) return this.orders;
    if (entity === OrderItem) return this.items;
    if (entity === Product) return this.products;
    if (entity === Event) return this.events;
    if (entity === Organization) return this.organizations;
    if (entity === Payment) return this.payments;
    if (entity === TokenTransaction) return this.tokenTransactions;
    throw new Error(`unexpected entity ${String(entity)}`);
  }

  private matches(row: Row, where: Record<string, unknown> = {}) {
    return Object.entries(where).every(([k, v]): boolean => {
      if (v instanceof FindOperator && v.type === 'in') {
        return (v.value as unknown as unknown[]).includes(row[k]);
      }
      // Transaktions-ID ohne Leerzeichen am Rand (`sameTransactionId`).
      if (v instanceof FindOperator && v.type === 'raw') {
        const id: unknown = v.objectLiteralParameters?.providerTransactionId;
        return typeof row[k] === 'string' && row[k].trim() === id;
      }
      // Relation filter, e.g. `event: { organizationId }`; die Bestellung
      // einer Zahlung (`order: { organizationId }`) ueber `orderId`.
      if (v && typeof v === 'object' && !(v instanceof FindOperator)) {
        const related =
          (row[k] as Row | null | undefined) ??
          (k === 'order'
            ? this.orders.find((o) => o.id === row.orderId)
            : undefined);
        return !!related && this.matches(related, v as Record<string, unknown>);
      }
      return row[k] === v;
    });
  }

  find(entity: unknown, opts: { where?: Record<string, unknown> } = {}) {
    return Promise.resolve(
      this.rowsOf(entity)
        .filter((r) => this.matches(r, opts.where))
        // Kopien mit Prototyp, damit save() die Tabelle erkennt.
        .map((r) =>
          entity === OrderItem
            ? instance(OrderItem, { ...r })
            : this.hydrate(entity, r),
        ),
    );
  }

  update(
    entity: unknown,
    criteria: Record<string, unknown>,
    patch: Record<string, unknown>,
  ) {
    for (const row of this.rowsOf(entity).filter((r) =>
      this.matches(r, criteria),
    )) {
      Object.assign(row, patch);
    }
    return Promise.resolve({ affected: 1 });
  }

  private hydrate(entity: unknown, row: Row) {
    if (entity !== Order) return row;
    return Object.assign(row, {
      items: this.items.filter((i) => i.orderId === row.id),
    });
  }

  repo(entity: unknown) {
    const rows = () => this.rowsOf(entity);
    return {
      manager: this.manager(),
      findOne: (opts: { where: Record<string, unknown> }) =>
        Promise.resolve(
          rows().find((r) => this.matches(r, opts.where))
            ? this.hydrate(
                entity,
                rows().find((r) => this.matches(r, opts.where))!,
              )
            : null,
        ),
      count: (opts: { where?: Record<string, unknown> } = {}) =>
        Promise.resolve(
          rows().filter((r) => this.matches(r, opts.where)).length,
        ),
      create: (data: Record<string, unknown>) =>
        instance(entity as new () => object, data),
      save: (row: Row | Row[]) => this.save(entity, row),
    };
  }

  save(entity: unknown, input: Row | Row[]) {
    const list = Array.isArray(input) ? input : [input];
    const rows = this.rowsOf(entity);
    for (const row of list) {
      if (
        entity === Order &&
        row.clientRequestId &&
        rows.some(
          (r) =>
            r.id !== row.id &&
            r.organizationId === row.organizationId &&
            r.clientRequestId === row.clientRequestId,
        )
      ) {
        throw new QueryFailedError('INSERT', [], {
          code: '23505',
          constraint: CLIENT_REQUEST_INDEX,
        } as unknown as Error);
      }
      if (!row.id)
        row.id = `${String((entity as { name: string }).name)}-${++this.seq}`;
      // Standardwert der Spalte (orders.paid_amount DEFAULT 0).
      if (entity === Order && row.paidAmount === undefined) row.paidAmount = 0;
      const { items: _items, ...plain } = row as Row & { items?: unknown };
      const index = rows.findIndex((r) => r.id === row.id);
      if (index >= 0) Object.assign(rows[index], plain);
      else rows.push(plain as Row);
    }
    return Promise.resolve(input);
  }

  private shared?: Record<string, unknown>;

  manager() {
    if (this.shared) return this.shared;
    const manager: Record<string, unknown> = {
      transaction: async (work: (m: unknown) => Promise<unknown>) => {
        const snapshot = JSON.stringify([
          this.orders,
          this.items,
          this.products,
          this.payments,
        ]);
        try {
          return await work(manager);
        } catch (error) {
          const [orders, items, products, payments] = JSON.parse(
            snapshot,
          ) as Row[][];
          this.orders.splice(0, this.orders.length, ...orders);
          this.items.splice(0, this.items.length, ...items);
          this.products.splice(0, this.products.length, ...products);
          this.payments.splice(0, this.payments.length, ...payments);
          throw error;
        }
      },
      query: (sql: string, params: unknown[]) => {
        if (sql.includes('dining_tables')) {
          const [, value] = params as string[];
          const hit = sql.includes('t.id = $2')
            ? TABLES.find((t) => t.id === value)
            : TABLES.find(
                (t) => t.label.toUpperCase() === value.trim().toUpperCase(),
              );
          if (sql.includes('AND is_active')) {
            return Promise.resolve(hit?.isActive ? [{ id: hit.id }] : []);
          }
          return Promise.resolve(hit ? [hit] : []);
        }
        // Status unter Sperre (saveOrderWithNumbers → isTestOrder)
        if (sql.includes('FROM events WHERE id')) {
          const row = this.events.find((e) => e.id === params[0]);
          return Promise.resolve(row ? [{ status: row.status }] : []);
        }
        // advisory lock + MAX() der Nummernvergabe
        return Promise.resolve([{ max: null }]);
      },
      getRepository: (entity: unknown) => this.repo(entity),
      findOne: (entity: unknown, opts: { where: Record<string, unknown> }) =>
        this.repo(entity).findOne(opts),
      find: (entity: unknown, opts: { where?: Record<string, unknown> }) =>
        this.find(entity, opts),
      update: (
        entity: unknown,
        criteria: Record<string, unknown>,
        patch: Record<string, unknown>,
      ) => this.update(entity, criteria, patch),
      create: (entity: new () => object, data: Record<string, unknown>) =>
        instance(entity, data),
      save: (input: Row | Row[]) => {
        const row = Array.isArray(input) ? input[0] : input;
        return this.save(
          (row as object).constructor === Object ? Order : row.constructor,
          input,
        );
      },
    };
    this.shared = manager;
    return manager;
  }
}

function makeController(deps: Record<number, unknown>): DeviceApiController {
  const args = Array.from({ length: 23 }, (_, i) => deps[i]);
  return new (DeviceApiController as unknown as new (
    ...a: unknown[]
  ) => DeviceApiController)(...args);
}

function setupController(
  options: {
    serviceMode?: 'table' | 'counter';
    tables?: Event['settings']['tables'];
    eventStatus?: EventStatus;
    /** Weitere Spalten der Veranstaltung (Abrechnung, Zeitraum, Verkauf). */
    event?: Record<string, unknown>;
    /** Kassiermodus der Veranstaltung; `null` = nicht gesetzt. Standard `tab`. */
    orderingMode?: 'immediate' | 'tab' | null;
    /** Kassiermodus der Organisation (Rückfall). */
    orgOrderingMode?: 'immediate' | 'tab';
    /** Weitere Einstellungen der Organisation (SumUp). */
    orgSettings?: Record<string, unknown>;
    /** Die echte Sammelzahlung (PaymentsBatchService) statt der Attrappe. */
    realSettle?: boolean;
    /** Spalten der Organisation (Land, Betriebsart, Bestand). */
    org?: {
      country?: string | null;
      operatingMode?: 'orders_only' | 'cashless' | 'full';
      operatingModeLegacy?: boolean;
    };
  } = {},
) {
  const db = new FakeDb();
  const orderingMode =
    options.orderingMode === undefined ? 'tab' : options.orderingMode;
  db.events.push({
    id: EVENT,
    organizationId: ORG,
    status: options.eventStatus ?? EventStatus.ACTIVE,
    settings: {
      ...(options.tables ? { tables: options.tables } : {}),
      ...(orderingMode ? { orderingMode } : {}),
    },
    ...(options.event ?? {}),
  });
  if (options.orgOrderingMode) {
    db.organizations[0].settings = {
      pos: { orderingMode: options.orgOrderingMode },
    };
  }
  Object.assign(db.organizations[0], {
    country: null,
    operatingMode: 'full',
    operatingModeLegacy: true,
    ...(options.org ?? {}),
  });
  if (options.orgSettings) {
    db.organizations[0].settings = {
      ...(db.organizations[0].settings as object),
      ...options.orgSettings,
    };
  }
  db.products.push({
    id: PRODUCT,
    eventId: EVENT,
    event: { organizationId: ORG },
    name: 'Bier',
    price: 4.5,
    taxRate: 19,
    isActive: true,
    isAvailable: true,
    trackInventory: true,
    stockQuantity: 10,
    categoryId: null,
    category: null,
    pfandType: null,
    pfandTypeId: null,
    productionStationId: null,
  });

  const manager = db.manager();
  const orderRepository = { ...db.repo(Order), manager };
  const eventRepository = db.repo(Event);
  const gatewayService = {
    notifyOrderCreated: jest.fn(),
    notifyProductUpdated: jest.fn(),
  };
  const orderPrintService = {
    handleOrderCreated: jest.fn(() => Promise.resolve()),
  };
  const configService = {
    get: jest.fn((key: string) =>
      key === 'billing.testEventMaxOrders' ? 25 : undefined,
    ),
  };
  // Zahlung mit der Anlage: wie PaymentsBatchService.settle, aber nur das,
  // was die Bestellung betrifft (Status, bezahlter Betrag).
  const paymentsBatchService = {
    settle: jest.fn(
      async (
        manager: { findOne: (e: unknown, o: unknown) => Promise<Row | null> },
        _org: string,
        _device: string,
        dto: { orderIds: string[]; amountReceived?: number },
      ) => {
        const orders: Row[] = [];
        for (const id of dto.orderIds) {
          const order = await manager.findOne(Order, { where: { id } });
          if (!order)
            throw new NotFoundException({ reason: 'ORDER_NOT_FOUND' });
          orders.push(order);
        }
        const due = orders.reduce(
          (sum, o) => sum + Number(o.total) - Number(o.paidAmount ?? 0),
          0,
        );
        if (dto.amountReceived !== undefined && dto.amountReceived < due) {
          throw new BadRequestException({ reason: 'PAYMENT_AMOUNT_MISMATCH' });
        }
        for (const order of orders) {
          order.paidAmount = order.total;
          order.paymentStatus = PaymentStatus.PAID;
          order.status = OrderStatus.COMPLETED;
          await db.save(Order, order);
        }
        return {
          orders,
          payments: [],
          totalPaid: due,
          change: 0,
          adjusted: new Map(),
          settledWithoutPayment: [],
        };
      },
    ),
    signSettled: jest.fn(),
    afterCommit: jest.fn(),
  };
  // Echte Sammelzahlung auf derselben In-Memory-DB (Protokoll und
  // Bestellverlauf landen in `db.audits` / `db.orderEvents`).
  const batchGateway = {
    notifyOrderUpdated: jest.fn(),
    notifyPaymentReceived: jest.fn(),
  };
  const batchPrint = {
    handlePaymentReceived: jest.fn(() => Promise.resolve()),
  };
  const log = (into: Record<string, unknown>[]) => ({
    create: (data: Record<string, unknown>) => ({ ...data }),
    save: (row: Record<string, unknown> | Record<string, unknown>[]) => {
      into.push(...(Array.isArray(row) ? row : [row]));
      return Promise.resolve(row);
    },
  });
  const realBatch = new PaymentsBatchService(
    {
      manager,
      transaction: (work: (m: unknown) => Promise<unknown>) =>
        (manager.transaction as (w: typeof work) => Promise<unknown>)(work),
      getRepository: (entity: unknown) =>
        entity === AdminAuditLog
          ? log(db.audits)
          : entity === OrderEvent
            ? log(db.orderEvents)
            : db.repo(entity),
    } as never,
    batchGateway as never,
    batchPrint as never,
  );
  // Konstruktor-Reihenfolge siehe DeviceApiController.
  const controller = makeController({
    0: db.repo(Organization),
    1: eventRepository,
    4: orderRepository,
    14: gatewayService,
    15: orderPrintService,
    21: configService,
    22: options.realSettle ? realBatch : paymentsBatchService,
  });

  const device = {
    id: 'device-1',
    name: 'Kasse 1',
    organizationId: ORG,
    settings: options.serviceMode ? { serviceMode: options.serviceMode } : {},
  } as unknown as Device;

  const response = () => ({ status: jest.fn() });

  return {
    db,
    controller,
    device,
    gatewayService,
    orderPrintService,
    paymentsBatchService,
    realBatch,
    batchPrint,
    response,
  };
}

function dto(extra: Partial<CreateDeviceOrderDto> = {}): CreateDeviceOrderDto {
  return {
    eventId: EVENT,
    items: [{ productId: PRODUCT, quantity: 2 }],
    ...extra,
  } as CreateDeviceOrderDto;
}

describe('DeviceApiController.createOrder', () => {
  it('stores the resolved table for predefined tables', async () => {
    const { controller, device, response } = setupController({
      tables: { mode: 'predefined', areaIds: [AREA_A] },
    });

    const { data } = await controller.createOrder(
      device,
      dto({ tableId: T_A03 }),
      response() as never,
    );

    expect(data).toMatchObject({
      tableId: T_A03,
      tableNumber: 'A03',
      fulfillmentType: OrderFulfillmentType.TABLE_SERVICE,
      total: 9,
    });
  });

  it('snapshots the VAT rate of the Pfand type on the item; taxTotal includes the deposit', async () => {
    const { controller, device, response, db } = setupController({
      serviceMode: 'counter',
      orgSettings: { vatExempt: false },
    });
    Object.assign(db.products[0], {
      pfandTypeId: 'pt-becher',
      pfandType: { id: 'pt-becher', amount: 2, vatRate: 19 },
    });

    const { data } = await controller.createOrder(
      device,
      dto(),
      response() as never,
    );

    // 2 x 4,50 Bier + 2 x 2,00 Pfand = 13,00 zu 19 % → 2,08
    expect(data).toMatchObject({ total: 13, pfandTotal: 4, taxTotal: 2.08 });
    expect(db.items[0]).toMatchObject({ depositAmount: 2, depositTaxRate: 19 });
  });

  it('rejects predefined without a table and leaves nothing behind', async () => {
    const { db, controller, device, response } = setupController({
      tables: { mode: 'predefined' },
    });

    const call = controller.createOrder(device, dto(), response() as never);
    expect(await reason(call)).toBe('TABLE_REQUIRED');
    expect(db.orders).toHaveLength(0);
  });

  it('rejects a table outside the event areas', async () => {
    const { controller, device, response } = setupController({
      tables: { mode: 'predefined', areaIds: [AREA_A] },
    });
    expect(
      await reason(
        controller.createOrder(
          device,
          dto({ tableId: T_B01 }),
          response() as never,
        ),
      ),
    ).toBe('TABLE_NOT_FOUND');
  });

  it('counter_pickup override at a table device: no table, Theke', async () => {
    const { controller, device, response } = setupController({
      tables: { mode: 'free' },
    });
    const { data } = await controller.createOrder(
      device,
      dto({
        tableNumber: '12',
        fulfillmentType: OrderFulfillmentType.COUNTER_PICKUP,
        notes: 'To-go',
      }),
      response() as never,
    );
    expect(data).toMatchObject({
      tableNumber: null,
      tableId: null,
      fulfillmentType: OrderFulfillmentType.COUNTER_PICKUP,
      notes: 'To-go',
    });
  });

  it('same clientRequestId twice → same order, HTTP 200, no second kitchen ticket', async () => {
    const {
      db,
      controller,
      device,
      gatewayService,
      orderPrintService,
      response,
    } = setupController({ tables: { mode: 'free' } });
    const clientRequestId = '9d4c1f0e-6a51-4b9e-8a0c-1f2e3d4c5b6a';

    const firstResponse = response();
    const first = await controller.createOrder(
      device,
      dto({ tableNumber: '12', clientRequestId }),
      firstResponse as never,
    );
    const secondResponse = response();
    const second = await controller.createOrder(
      device,
      dto({ tableNumber: '12', clientRequestId }),
      secondResponse as never,
    );

    expect(second.data.id).toBe(first.data.id);
    expect(firstResponse.status).not.toHaveBeenCalled();
    expect(secondResponse.status).toHaveBeenCalledWith(HttpStatus.OK);
    expect(db.orders).toHaveLength(1);
    expect(db.items).toHaveLength(1);
    expect(db.products[0].stockQuantity).toBe(8);
    expect(orderPrintService.handleOrderCreated).toHaveBeenCalledTimes(1);
    expect(gatewayService.notifyOrderCreated).toHaveBeenCalledTimes(1);
  });

  it('a concurrent duplicate (unique index) returns the order of the winner', async () => {
    const { db, controller, device, orderPrintService, response } =
      setupController();
    const clientRequestId = '9d4c1f0e-6a51-4b9e-8a0c-1f2e3d4c5b6b';
    // Die andere Anfrage hat zwischen Vorabpruefung und Insert gewonnen.
    const winner = {
      id: 'order-winner',
      organizationId: ORG,
      eventId: EVENT,
      clientRequestId,
      status: OrderStatus.OPEN,
      paymentStatus: PaymentStatus.UNPAID,
    };
    const repo = (
      controller as unknown as {
        orderRepository: { findOne: (o: unknown) => Promise<unknown> };
      }
    ).orderRepository;
    const findOne = repo.findOne;
    let calls = 0;
    repo.findOne = (opts) => {
      calls += 1;
      if (calls === 1) {
        db.orders.push(winner);
        return Promise.resolve(null);
      }
      return findOne(opts);
    };

    const res = response();
    const { data } = await controller.createOrder(
      device,
      dto({ clientRequestId }),
      res as never,
    );

    expect(data.id).toBe('order-winner');
    expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
    expect(db.orders).toHaveLength(1);
    expect(db.items).toHaveLength(0);
    expect(db.products[0].stockQuantity).toBe(10);
    expect(orderPrintService.handleOrderCreated).not.toHaveBeenCalled();
  });

  it('rolls the order back when an item fails (no empty order for a retry)', async () => {
    const { db, controller, device, response } = setupController();
    const clientRequestId = '9d4c1f0e-6a51-4b9e-8a0c-1f2e3d4c5b6c';

    const call = controller.createOrder(
      device,
      dto({
        clientRequestId,
        items: [
          { productId: PRODUCT, quantity: 1 },
          { productId: PRODUCT, quantity: 50 },
        ],
      }),
      response() as never,
    );
    expect(await reason(call)).toBe('INSUFFICIENT_STOCK_FOR_PRODUCT');
    expect(db.orders).toHaveLength(0);
    expect(db.items).toHaveLength(0);
    expect(db.products[0].stockQuantity).toBe(10);
  });
});

describe('DeviceApiController.createOrder — CHF Eingaben in 0.05-Schritten', () => {
  const swiss = {
    org: { country: 'CH' },
    orgSettings: { currency: 'CHF', vatExempt: false },
  };

  it.each([
    ['tipAmount', { tipAmount: 0.52 }],
    ['discountAmount', { discountAmount: 0.53 }],
  ])(
    'rejects %s off the step before anything is created',
    async (field, extra) => {
      const { db, controller, device, response } = setupController(swiss);
      await expect(
        controller.createOrder(device, dto(extra), response() as never),
      ).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        response: {
          code: 'AMOUNT_NOT_ON_STEP',
          params: { field, step: 0.05 },
        },
      });
      expect(db.orders).toHaveLength(0);
      expect(db.products[0].stockQuantity).toBe(10);
    },
  );

  it('accepts a tip of 0.50', async () => {
    const { controller, device, response } = setupController(swiss);
    const { data } = await controller.createOrder(
      device,
      dto({ tipAmount: 0.5 }),
      response() as never,
    );
    expect(data).toMatchObject({ tipAmount: 0.5 });
  });

  it('EUR: a tip of 0.52 is fine', async () => {
    const { controller, device, response } = setupController();
    const { data } = await controller.createOrder(
      device,
      dto({ tipAmount: 0.52 }),
      response() as never,
    );
    expect(data).toMatchObject({ tipAmount: 0.52 });
  });
});

describe('DeviceApiController.createOrder — Kassiermodus (F8)', () => {
  const pay = {
    paymentMethod: PaymentMethod.CASH as const,
    amountReceived: 10,
  };

  it.each([
    ['event immediate', { orderingMode: 'immediate' as const }],
    ['nothing set (default immediate)', { orderingMode: null }],
    [
      'event unset, organization immediate',
      { orderingMode: null, orgOrderingMode: 'immediate' as const },
    ],
  ])(
    '%s: an unpaid order is refused and nothing reaches kitchen or stations',
    async (_name, options) => {
      const {
        db,
        controller,
        device,
        gatewayService,
        orderPrintService,
        response,
      } = setupController(options);

      const call = controller.createOrder(device, dto(), response() as never);

      expect(await reason(call)).toBe('ORDER_PAYMENT_REQUIRED');
      expect(db.orders).toHaveLength(0);
      expect(db.items).toHaveLength(0);
      expect(db.products[0].stockQuantity).toBe(10);
      expect(orderPrintService.handleOrderCreated).not.toHaveBeenCalled();
      expect(gatewayService.notifyOrderCreated).not.toHaveBeenCalled();
    },
  );

  it('event unset, organization tab: sending an unpaid round is allowed', async () => {
    const { db, controller, device, response } = setupController({
      orderingMode: null,
      orgOrderingMode: 'tab',
    });
    const { data } = await controller.createOrder(
      device,
      dto(),
      response() as never,
    );
    expect(data).toMatchObject({ paymentStatus: PaymentStatus.UNPAID });
    expect(db.orders).toHaveLength(1);
  });

  it('the event overrides the organization', async () => {
    const { controller, device, response } = setupController({
      orderingMode: 'immediate',
      orgOrderingMode: 'tab',
    });
    expect(
      await reason(controller.createOrder(device, dto(), response() as never)),
    ).toBe('ORDER_PAYMENT_REQUIRED');
  });

  it('immediate: order and payment in one go, kitchen ticket after the payment', async () => {
    const {
      db,
      controller,
      device,
      gatewayService,
      orderPrintService,
      paymentsBatchService,
      response,
    } = setupController({ orderingMode: 'immediate' });

    const { data } = await controller.createOrder(
      device,
      dto({ payment: pay }),
      response() as never,
    );

    expect(data).toMatchObject({
      total: 9,
      paymentStatus: PaymentStatus.PAID,
      status: OrderStatus.COMPLETED,
    });
    expect(db.orders).toHaveLength(1);
    expect(paymentsBatchService.settle).toHaveBeenCalledWith(
      expect.anything(),
      ORG,
      'device-1',
      expect.objectContaining({
        paymentMethod: PaymentMethod.CASH,
        amountReceived: 10,
        orderIds: [data.id],
      }),
      { waiterId: null, userId: null, name: null },
      { offStep: {} },
    );
    // Erst nach der Transaktion: Bestellung melden, Küchenbon, dann Zahlung.
    expect(gatewayService.notifyOrderCreated).toHaveBeenCalledTimes(1);
    expect(orderPrintService.handleOrderCreated).toHaveBeenCalledTimes(1);
    expect(paymentsBatchService.afterCommit).toHaveBeenCalledTimes(1);
    const createdAt =
      gatewayService.notifyOrderCreated.mock.invocationCallOrder[0];
    const paidAt = paymentsBatchService.afterCommit.mock.invocationCallOrder[0];
    expect(createdAt).toBeLessThan(paidAt);
    // TSE vor dem Kuechenbon (Steuerberater 2026-11-10, Frage 19): erst die
    // Kassenbelege signieren, dann Kuechenbon, dann Zahlungsereignis/Bon.
    expect(paymentsBatchService.signSettled).toHaveBeenCalledTimes(1);
    const signedAt =
      paymentsBatchService.signSettled.mock.invocationCallOrder[0];
    const kitchenAt =
      orderPrintService.handleOrderCreated.mock.invocationCallOrder[0];
    expect(signedAt).toBeLessThan(kitchenAt);
    expect(kitchenAt).toBeLessThan(paidAt);
  });

  it('immediate: a failed payment rolls the order back (no order, no ticket)', async () => {
    const {
      db,
      controller,
      device,
      gatewayService,
      orderPrintService,
      response,
    } = setupController({ orderingMode: 'immediate' });

    const call = controller.createOrder(
      device,
      dto({
        payment: { paymentMethod: PaymentMethod.CASH, amountReceived: 5 },
      }),
      response() as never,
    );

    expect(await reason(call)).toBe('PAYMENT_AMOUNT_MISMATCH');
    expect(db.orders).toHaveLength(0);
    expect(db.items).toHaveLength(0);
    expect(db.products[0].stockQuantity).toBe(10);
    expect(orderPrintService.handleOrderCreated).not.toHaveBeenCalled();
    expect(gatewayService.notifyOrderCreated).not.toHaveBeenCalled();
  });

  it('immediate: other open orders of the table are settled in the same payment, the new one last', async () => {
    const { db, controller, device, paymentsBatchService, response } =
      setupController({ orderingMode: 'immediate' });
    db.orders.push({
      id: 'guest-order',
      organizationId: ORG,
      eventId: EVENT,
      total: 6,
      paidAmount: 0,
      status: OrderStatus.OPEN,
      paymentStatus: PaymentStatus.UNPAID,
    });

    const { data } = await controller.createOrder(
      device,
      dto({
        payment: {
          paymentMethod: PaymentMethod.CASH,
          amountReceived: 20,
          orderIds: ['guest-order'],
        },
      }),
      response() as never,
    );

    expect(paymentsBatchService.settle.mock.calls[0][3].orderIds).toEqual([
      'guest-order',
      data.id,
    ]);
    expect(db.orders.every((o) => o.paymentStatus === PaymentStatus.PAID)).toBe(
      true,
    );
  });

  it('immediate: a fully discounted order needs no payment', async () => {
    const { db, controller, device, response } = setupController({
      orderingMode: 'immediate',
    });
    const { data } = await controller.createOrder(
      device,
      dto({ discountAmount: 9 }),
      response() as never,
    );
    expect(data).toMatchObject({ paymentStatus: PaymentStatus.PAID });
    expect(db.orders).toHaveLength(1);
  });

  it('retry with payment of an order that arrived unpaid pays it now', async () => {
    const { db, controller, device, paymentsBatchService, response } =
      setupController({ orderingMode: 'tab' });
    const clientRequestId = '9d4c1f0e-6a51-4b9e-8a0c-1f2e3d4c5b6d';
    const first = await controller.createOrder(
      device,
      dto({ clientRequestId }),
      response() as never,
    );
    expect(first.data).toMatchObject({ paymentStatus: PaymentStatus.UNPAID });

    const res = response();
    const second = await controller.createOrder(
      device,
      dto({ clientRequestId, payment: pay }),
      res as never,
    );

    expect(second.data.id).toBe(first.data.id);
    expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
    expect(second.data).toMatchObject({ paymentStatus: PaymentStatus.PAID });
    expect(paymentsBatchService.afterCommit).toHaveBeenCalledTimes(1);
    expect(db.orders).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------

describe('DeviceApiController.getOpenOrders', () => {
  function setup(events: Row[]) {
    const where: { sql: string; params?: Record<string, unknown> }[] = [];
    const qb = {
      leftJoinAndSelect: () => qb,
      where: (sql: string, params?: Record<string, unknown>) => {
        where.push({ sql, params });
        return qb;
      },
      andWhere: (sql: string, params?: Record<string, unknown>) => {
        where.push({ sql, params });
        return qb;
      },
      orderBy: () => qb,
      addOrderBy: () => qb,
      getMany: () => Promise.resolve([{ id: 'o1' }]),
    };
    const eventRepository = {
      find: jest.fn((opts: { where: Record<string, unknown> }) =>
        Promise.resolve(
          events.filter((e) =>
            opts.where.id
              ? e.id === opts.where.id &&
                e.organizationId === opts.where.organizationId
              : e.organizationId === opts.where.organizationId &&
                [EventStatus.ACTIVE, EventStatus.TEST].includes(
                  e.status as EventStatus,
                ),
          ),
        ),
      ),
    };
    const orderRepository = { createQueryBuilder: jest.fn(() => qb) };
    const controller = makeController({
      1: eventRepository,
      4: orderRepository,
    });
    const device = { id: 'd1', organizationId: ORG } as Device;
    return { controller, device, where, orderRepository };
  }

  const param = (
    where: { sql: string; params?: Record<string, unknown> }[],
    key: string,
  ) => where.find((w) => w.params && key in w.params)?.params?.[key];

  it('without eventId only returns orders of the active/test event (no org-wide leak)', async () => {
    const { controller, device, where } = setup([
      { id: EVENT, organizationId: ORG, status: EventStatus.ACTIVE },
      { id: OTHER_EVENT, organizationId: ORG, status: EventStatus.INACTIVE },
    ]);

    await controller.getOpenOrders(device);

    expect(param(where, 'eventIds')).toEqual([EVENT]);
    expect(param(where, 'openPayment')).toEqual(['unpaid', 'partly_paid']);
    expect(param(where, 'closedStatus')).toEqual(['cancelled', 'completed']);
  });

  it('returns nothing when there is no active/test event', async () => {
    const { controller, device, orderRepository } = setup([
      { id: OTHER_EVENT, organizationId: ORG, status: EventStatus.INACTIVE },
    ]);
    await expect(controller.getOpenOrders(device)).resolves.toEqual({
      data: [],
    });
    expect(orderRepository.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('ignores an event of another organization', async () => {
    const { controller, device } = setup([
      {
        id: OTHER_EVENT,
        organizationId: 'other-org',
        status: EventStatus.ACTIVE,
      },
    ]);
    await expect(
      controller.getOpenOrders(device, OTHER_EVENT),
    ).resolves.toEqual({ data: [] });
  });

  it('filters by table key, table id and fulfillment type', async () => {
    const { controller, device, where } = setup([
      { id: EVENT, organizationId: ORG, status: EventStatus.TEST },
    ]);

    await controller.getOpenOrders(
      device,
      EVENT,
      ' a03 ',
      T_A03,
      'counter_pickup',
    );

    expect(param(where, 'eventIds')).toEqual([EVENT]);
    expect(param(where, 'tableKey')).toBe('a03');
    expect(param(where, 'tableId')).toBe(T_A03);
    expect(param(where, 'fulfillmentType')).toBe('counter_pickup');
  });
});

describe('DeviceApiController.createOrder — SumUp im Testmodus', () => {
  it('refuses a SumUp terminal payment while the event is in test mode', async () => {
    const { db, controller, device, paymentsBatchService, response } =
      setupController({
        eventStatus: EventStatus.TEST,
        orderingMode: 'immediate',
      });

    const call = controller.createOrder(
      device,
      dto({
        payment: {
          paymentMethod: PaymentMethod.SUMUP_TERMINAL,
          providerTransactionId: 'tx-1',
        },
      }),
      response() as never,
    );

    expect(await reason(call)).toBe('SUMUP_DISABLED_IN_TEST_MODE');
    expect(db.orders).toHaveLength(0);
    expect(db.products[0].stockQuantity).toBe(10);
    expect(paymentsBatchService.settle).not.toHaveBeenCalled();
  });

  it.each([
    [PaymentMethod.CASH, { amountReceived: 10 }],
    [PaymentMethod.CARD, {}],
  ])(
    'test mode: %s payments still work (bar, Karte ohne Terminal)',
    async (paymentMethod, extra) => {
      const { db, controller, device, response } = setupController({
        eventStatus: EventStatus.TEST,
        orderingMode: 'immediate',
      });

      const { data } = await controller.createOrder(
        device,
        dto({
          payment: {
            paymentMethod,
            ...extra,
          } as CreateDeviceOrderDto['payment'],
        }),
        response() as never,
      );

      expect(data).toMatchObject({ paymentStatus: PaymentStatus.PAID });
      expect(db.orders).toHaveLength(1);
    },
  );

  it('live event: a SumUp terminal payment is booked', async () => {
    const { controller, device, paymentsBatchService, response } =
      setupController({
        orderingMode: 'immediate',
        orgSettings: { integrations: { sumup: { enabled: true } } },
      });

    await controller.createOrder(
      device,
      dto({
        payment: {
          paymentMethod: PaymentMethod.SUMUP_TERMINAL,
          providerTransactionId: 'tx-1',
        },
      }),
      response() as never,
    );

    expect(paymentsBatchService.settle).toHaveBeenCalledTimes(1);
  });

  it('hands the charged amount (expectedTotal) to the batch settlement', async () => {
    const { controller, device, paymentsBatchService, response } =
      setupController({
        orderingMode: 'immediate',
        orgSettings: { integrations: { sumup: { enabled: true } } },
      });

    await controller.createOrder(
      device,
      dto({
        payment: {
          paymentMethod: PaymentMethod.SUMUP_TERMINAL,
          providerTransactionId: 'tx-1',
          expectedTotal: 9,
        },
      }),
      response() as never,
    );

    expect(paymentsBatchService.settle).toHaveBeenCalledWith(
      expect.anything(),
      ORG,
      'device-1',
      expect.objectContaining({ expectedTotal: 9 }),
      expect.anything(),
      expect.anything(),
    );
  });
});

describe('DeviceApiController.createOrder — Betriebsart „Bargeldlos“', () => {
  const cashless = {
    operatingMode: 'cashless' as const,
    operatingModeLegacy: false,
  };

  it('rejects an order paid in cash before anything is created', async () => {
    const {
      db,
      controller,
      device,
      paymentsBatchService,
      orderPrintService,
      response,
    } = setupController({ orderingMode: 'immediate', org: cashless });

    const call = controller.createOrder(
      device,
      dto({
        payment: {
          paymentMethod: PaymentMethod.CASH,
          amountReceived: 20,
          tipAmount: 1,
        },
      }),
      response() as never,
    );

    await expect(call).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      response: { code: 'CASH_PAYMENTS_DISABLED' },
    });
    expect(db.orders).toHaveLength(0);
    expect(db.products[0].stockQuantity).toBe(10);
    expect(paymentsBatchService.settle).not.toHaveBeenCalled();
    expect(orderPrintService.handleOrderCreated).not.toHaveBeenCalled();
  });

  it.each([
    ['card', { paymentMethod: PaymentMethod.CARD }],
    ['card with tip', { paymentMethod: PaymentMethod.CARD, tipAmount: 2 }],
  ])('books an order paid by %s', async (_label, payment) => {
    const { db, controller, device, paymentsBatchService, response } =
      setupController({ orderingMode: 'immediate', org: cashless });

    const { data } = await controller.createOrder(
      device,
      dto({ payment: payment as CreateDeviceOrderDto['payment'] }),
      response() as never,
    );

    expect(data).toMatchObject({ paymentStatus: PaymentStatus.PAID });
    expect(db.orders).toHaveLength(1);
    expect(paymentsBatchService.settle).toHaveBeenCalledWith(
      expect.anything(),
      ORG,
      'device-1',
      expect.objectContaining(payment),
      { waiterId: null, userId: null, name: null },
      { offStep: {} },
    );
  });

  it('books a SumUp terminal payment with tip when SumUp is on', async () => {
    const { controller, device, paymentsBatchService, response } =
      setupController({
        orderingMode: 'immediate',
        orgSettings: {
          ...cashless,
          integrations: { sumup: { enabled: true } },
        },
      });

    await controller.createOrder(
      device,
      dto({
        payment: {
          paymentMethod: PaymentMethod.SUMUP_TERMINAL,
          providerTransactionId: 'tx-1',
          tipAmount: 1,
        },
      }),
      response() as never,
    );

    expect(paymentsBatchService.settle).toHaveBeenCalledTimes(1);
  });

  it('still allows an unpaid round in tab mode (no payment, no cash)', async () => {
    const { db, controller, device, response } = setupController({
      orderingMode: 'tab',
      org: cashless,
    });

    await controller.createOrder(device, dto(), response() as never);

    expect(db.orders).toHaveLength(1);
  });
});

describe('DeviceApiController.createOrder — Betriebsart „Nur Bons“', () => {
  const orderOnly = {
    operatingMode: 'orders_only' as const,
    operatingModeLegacy: false,
  };

  it.each([
    ['cash', { paymentMethod: PaymentMethod.CASH, amountReceived: 20 }],
    ['card', { paymentMethod: PaymentMethod.CARD }],
    ['SumUp', { paymentMethod: PaymentMethod.SUMUP_TERMINAL }],
  ])(
    'rejects an order paid by %s before anything is created',
    async (_label, payment) => {
      const {
        db,
        controller,
        device,
        paymentsBatchService,
        orderPrintService,
        response,
      } = setupController({ org: orderOnly });

      const call = controller.createOrder(
        device,
        dto({ payment: payment as CreateDeviceOrderDto['payment'] }),
        response() as never,
      );

      await expect(call).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN,
        response: { code: 'ORDER_ONLY_MODE' },
      });
      expect(db.orders).toHaveLength(0);
      expect(db.products[0].stockQuantity).toBe(10);
      expect(paymentsBatchService.settle).not.toHaveBeenCalled();
      expect(orderPrintService.handleOrderCreated).not.toHaveBeenCalled();
    },
  );

  it('rejects a tip on the order', async () => {
    const { db, controller, device, response } = setupController({
      org: orderOnly,
    });
    await expect(
      controller.createOrder(
        device,
        dto({ tipAmount: 2 }),
        response() as never,
      ),
    ).rejects.toMatchObject({ response: { code: 'ORDER_ONLY_MODE' } });
    expect(db.orders).toHaveLength(0);
  });

  it('ignores „Sofort kassieren“: the order is created unpaid and goes to the kitchen', async () => {
    const { db, controller, device, orderPrintService, response } =
      setupController({
        orderingMode: 'immediate',
        serviceMode: 'table',
        org: orderOnly,
      });

    const { data } = await controller.createOrder(
      device,
      dto({ fulfillmentType: OrderFulfillmentType.TABLE_SERVICE }),
      response() as never,
    );

    expect(data).toMatchObject({
      paymentStatus: PaymentStatus.UNPAID,
      status: OrderStatus.OPEN,
    });
    expect(db.orders).toHaveLength(1);
    expect(orderPrintService.handleOrderCreated).toHaveBeenCalledTimes(1);
  });

  it('a counter order without stations is handed over and completed at once', async () => {
    const { controller, device, response } = setupController({
      serviceMode: 'counter',
      org: orderOnly,
    });

    const { data } = await controller.createOrder(
      device,
      dto({ fulfillmentType: OrderFulfillmentType.COUNTER_PICKUP }),
      response() as never,
    );

    expect(data).toMatchObject({
      status: OrderStatus.COMPLETED,
      paymentStatus: PaymentStatus.UNPAID,
    });
    expect((data as { completedAt: Date | null }).completedAt).toBeInstanceOf(
      Date,
    );
  });

  it('items without a station in a completed counter order do not stay open', async () => {
    const { db, controller, device, response } = setupController({
      serviceMode: 'counter',
      org: orderOnly,
    });

    await controller.createOrder(
      device,
      dto({ fulfillmentType: OrderFulfillmentType.COUNTER_PICKUP }),
      response() as never,
    );

    expect(db.items).toHaveLength(1);
    expect(db.items[0]).toMatchObject({ status: OrderItemStatus.DELIVERED });
    expect(db.items[0].deliveredAt).toBeInstanceOf(Date);
  });

  it('a table order stays open until „Abschließen“', async () => {
    const { controller, device, response } = setupController({
      serviceMode: 'table',
      org: orderOnly,
    });

    const { data } = await controller.createOrder(
      device,
      dto({ fulfillmentType: OrderFulfillmentType.TABLE_SERVICE }),
      response() as never,
    );

    expect(data).toMatchObject({ status: OrderStatus.OPEN });
  });
});

describe('DeviceApiController.createOrder — Alle Funktionen in Deutschland ohne TSE', () => {
  const germany = {
    country: 'DE',
    operatingMode: 'full' as const,
    operatingModeLegacy: false,
  };

  it('rejects cash before anything is created', async () => {
    const { db, controller, device, paymentsBatchService, response } =
      setupController({ orderingMode: 'immediate', org: germany });
    const call = controller.createOrder(
      device,
      dto({ payment: { paymentMethod: PaymentMethod.CASH } }),
      response() as never,
    );
    await expect(call).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      response: { code: 'TSE_REQUIRED_FOR_CASH' },
    });
    expect(db.orders).toHaveLength(0);
    expect(paymentsBatchService.settle).not.toHaveBeenCalled();
  });

  it('card still works', async () => {
    const { db, controller, device, paymentsBatchService, response } =
      setupController({ orderingMode: 'immediate', org: germany });
    await controller.createOrder(
      device,
      dto({ payment: { paymentMethod: PaymentMethod.CARD } }),
      response() as never,
    );
    expect(db.orders).toHaveLength(1);
    expect(paymentsBatchService.settle).toHaveBeenCalledTimes(1);
  });

  it('the former close-without-payment field closes nothing: payment required', async () => {
    const { db, controller, device, paymentsBatchService, response } =
      setupController({ orderingMode: 'immediate', org: germany });
    await expect(
      controller.createOrder(
        device,
        dto({ closeWithoutPayment: {} } as never),
        response() as never,
      ),
    ).rejects.toMatchObject({
      response: { reason: 'ORDER_PAYMENT_REQUIRED' },
    });
    expect(paymentsBatchService.settle).not.toHaveBeenCalled();
    expect(db.orders).toHaveLength(0);
  });
});

describe('DeviceApiController.createOrder — Phasen der Veranstaltung', () => {
  // Fest 16.–17.11.2026, bezahlt: Verkaufsfenster 15.11. 18:00 bis 18.11. 12:00
  const paid = {
    billingStatus: 'paid',
    startDate: new Date('2026-11-15T23:00:00Z'),
    endDate: new Date('2026-11-16T23:00:00Z'),
  };
  afterEach(() => jest.useRealTimers());
  const now = (iso: string) =>
    jest
      .useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
      .setSystemTime(new Date(iso));

  it('planned: the order is booked as a test order', async () => {
    now('2026-11-08T12:00:00Z');
    const { db, controller, device, response } = setupController({
      event: paid,
    });
    await controller.createOrder(device, dto(), response() as never);
    expect(db.orders).toHaveLength(1);
    expect(db.orders[0].isTest).toBe(true);
  });

  it('planned: no real SumUp terminal payment (test orders are removed later)', async () => {
    now('2026-11-08T12:00:00Z');
    const { db, controller, device, response } = setupController({
      event: paid,
      orderingMode: 'immediate',
    });
    const call = controller.createOrder(
      device,
      dto({
        payment: {
          paymentMethod: PaymentMethod.SUMUP_TERMINAL,
          providerTransactionId: 'tx-1',
        },
      }),
      response() as never,
    );
    expect(await reason(call)).toBe('SUMUP_DISABLED_IN_TEST_MODE');
    expect(db.orders).toHaveLength(0);
  });

  it('active (evening before, 18:00): real order', async () => {
    now('2026-11-15T17:00:00Z');
    const { db, controller, device, response } = setupController({
      event: paid,
    });
    await controller.createOrder(device, dto(), response() as never);
    expect(db.orders[0].isTest).toBe(false);
  });

  it('ended: 403 EVENT_ENDED, nothing is booked', async () => {
    now('2026-11-18T11:00:00Z');
    const { db, controller, device, response } = setupController({
      event: paid,
    });
    let code: string | undefined;
    try {
      await controller.createOrder(device, dto(), response() as never);
    } catch (error) {
      code = (error as { response: { code: string } }).response?.code;
      if (!code) throw error;
    }
    expect(code).toBe('EVENT_ENDED');
    expect(db.orders).toHaveLength(0);
    expect(db.products[0].stockQuantity).toBe(10);
  });
});

describe('DeviceApiController — Zuordnung zur Bedienung (bedienungen-plan.md §5)', () => {
  const anna = waiterOperator(
    {
      id: 'w-anna',
      name: 'Anna Berger',
      shortName: 'Anna',
      color: '#2563eb',
      role: 'service',
      permissions: {},
    },
    's-1',
  );

  it('records the server as creator, responsible server and round sender', async () => {
    const { controller, device, response, db } = setupController({
      serviceMode: 'counter',
    });
    await controller.createOrder(device, dto(), response() as never, anna);
    expect(db.orders[0]).toMatchObject({
      createdByDeviceId: 'device-1',
      createdByWaiterId: 'w-anna',
      waiterId: 'w-anna',
      createdByUserId: null,
    });
    expect(db.items[0]).toMatchObject({
      addedByWaiterId: 'w-anna',
      addedByUserId: null,
    });
  });

  it('records a member logged in with the member PIN as user', async () => {
    const { controller, device, response, db } = setupController({
      serviceMode: 'counter',
    });
    const member = memberOperator(
      { userId: 'u-1', role: OrganizationRole.MEMBER, permissions: {} },
      { firstName: 'Markus', lastName: 'Maier' },
      's-2',
    );
    await controller.createOrder(device, dto(), response() as never, member);
    expect(db.orders[0]).toMatchObject({
      createdByWaiterId: null,
      waiterId: null,
      createdByUserId: 'u-1',
    });
    expect(db.items[0]).toMatchObject({ addedByUserId: 'u-1' });
  });

  it('passes the server to the payment of an order paid right away', async () => {
    const { controller, device, response, paymentsBatchService } =
      setupController({ serviceMode: 'counter', orderingMode: 'immediate' });
    await controller.createOrder(
      device,
      dto({
        payment: { paymentMethod: PaymentMethod.CASH, amountReceived: 10 },
      } as Partial<CreateDeviceOrderDto>),
      response() as never,
      anna,
    );
    expect(paymentsBatchService.settle).toHaveBeenCalledWith(
      expect.anything(),
      ORG,
      'device-1',
      expect.anything(),
      { waiterId: 'w-anna', userId: null, name: 'Anna Berger' },
      { offStep: {} },
    );
  });

  it('keeps everything unattributed without a session (mode off, as before)', async () => {
    const { controller, device, response, db } = setupController({
      serviceMode: 'counter',
    });
    await controller.createOrder(device, dto(), response() as never);
    expect(db.orders[0]).toMatchObject({
      createdByWaiterId: null,
      waiterId: null,
      createdByUserId: null,
    });
    expect(db.items[0]).toMatchObject({
      addedByWaiterId: null,
      addedByUserId: null,
    });
  });

  it('refuses a discount from a server without the discount right', async () => {
    const { controller, device, response, db } = setupController({
      serviceMode: 'counter',
    });
    const noDiscount = {
      ...anna,
      permissions: { ...anna.permissions, discount: false },
    };
    expect(
      await reason(
        controller.createOrder(
          device,
          dto({ discountAmount: 1 }),
          response() as never,
          noDiscount,
        ),
      ),
    ).toBe('WAITER_NOT_PERMITTED');
    expect(db.orders).toHaveLength(0);
  });
});

describe('DeviceApiController.createOrder – product options', () => {
  const withOptions = (db: FakeDb) =>
    Object.assign(db.products[0], {
      options: {
        groups: [
          {
            name: 'Größe',
            type: 'single',
            required: true,
            options: [
              { name: '0,3 l', priceModifier: 0 },
              { name: '0,5 l', priceModifier: 1.5 },
            ],
          },
          {
            name: 'Zutaten',
            type: 'ingredients',
            required: false,
            options: [{ name: 'Zitrone', priceModifier: 0.5 }],
          },
        ],
      },
    });

  it('prices options from the product definition, not from the request', async () => {
    const { controller, device, response, db } = setupController({
      serviceMode: 'counter',
    });
    withOptions(db);

    const { data } = await controller.createOrder(
      device,
      dto({
        items: [
          {
            productId: PRODUCT,
            quantity: 2,
            selectedOptions: [
              { group: 'Größe', option: '0,5 l', priceModifier: -4.5 },
              {
                group: 'Zutaten',
                option: 'Zitrone',
                priceModifier: -1,
                excluded: true,
              },
            ],
          },
        ],
      }),
      response() as never,
    );

    // (4,50 + 1,50) × 2; die weggelassene Zutat kostet nichts.
    expect(data).toMatchObject({ total: 12 });
    expect(db.items[0]).toMatchObject({
      optionsPrice: 1.5,
      totalPrice: 12,
      options: {
        selected: [
          { group: 'Größe', option: '0,5 l', priceModifier: 1.5 },
          {
            group: 'Zutaten',
            option: 'Zitrone',
            priceModifier: 0,
            excluded: true,
          },
        ],
      },
    });
  });

  it('rejects an option the product does not define', async () => {
    const { controller, device, response, db } = setupController({
      serviceMode: 'counter',
    });
    withOptions(db);

    await expect(
      controller.createOrder(
        device,
        dto({
          items: [
            {
              productId: PRODUCT,
              quantity: 1,
              selectedOptions: [
                { group: 'Größe', option: 'Rabatt', priceModifier: -4 },
              ],
            },
          ],
        }),
        response() as never,
      ),
    ).rejects.toMatchObject({
      response: { reason: 'PRODUCT_OPTION_INVALID' },
    });
    expect(db.orders).toHaveLength(0);
  });

  it('does not resolve a product of another organization', async () => {
    const { controller, device, response, db } = setupController({
      serviceMode: 'counter',
    });
    db.products[0].event = { organizationId: 'other-organization' };

    await expect(
      controller.createOrder(device, dto(), response() as never),
    ).rejects.toMatchObject({ response: { reason: 'PRODUCT_NOT_FOUND' } });
  });
});

/*
 * Anlegen und Kassieren in einem (Design §3) mit der echten Sammelzahlung:
 * eine schon belastete Karte wird nie abgelehnt — gebucht wie belastet und
 * markiert; Bar mit veraltetem Betrag: 409, nichts angelegt. Wiederholungen
 * buchen dieselbe Belastung nie zweimal.
 */
describe('DeviceApiController.createOrder — charged card, real settlement (CHF)', () => {
  const CLIENT_REQUEST = '0f6b2a9e-1c1d-4c3e-9a51-6f4f3c2b1a99';

  function swiss() {
    return setupController({
      realSettle: true,
      orgSettings: {
        currency: 'CHF',
        integrations: { sumup: { enabled: true } },
      },
    });
  }
  const sumup = (extra: Record<string, unknown> = {}) => ({
    paymentMethod: PaymentMethod.SUMUP_TERMINAL,
    providerTransactionId: 'tx-1',
    expectedTotal: 8.5,
    ...extra,
  });
  const flagged = (row: Row) =>
    (row.metadata as { reviewRequired?: boolean } | undefined)
      ?.reviewRequired === true;

  it('SumUp charged less than the order: order saved, payment booked as charged, flagged', async () => {
    const { db, controller, device, response } = swiss();

    const { data } = await controller.createOrder(
      device,
      dto({ payment: sumup() as never }),
      response() as never,
    );

    expect(db.orders).toHaveLength(1);
    expect(data).toMatchObject({
      total: 9,
      paidAmount: 8.5,
      paymentStatus: PaymentStatus.PARTLY_PAID,
    });
    expect(flagged(db.orders[0])).toBe(true);
    expect(db.payments.map((p) => [p.amount, p.providerTransactionId])).toEqual(
      [[8.5, 'tx-1']],
    );
    expect(db.payments[0].metadata).toMatchObject({
      totalMismatch: { expected: 8.5, due: 9, charged: 8.5 },
    });
    expect(db.audits).toHaveLength(1);
    expect(db.orderEvents).toEqual([
      expect.objectContaining({
        orderId: db.orders[0].id,
        type: 'payment_total_mismatch',
      }),
    ]);
  });

  it('card with an off-step order tip and discount: booked as charged, flagged (no 400)', async () => {
    const { db, controller, device, response } = swiss();

    const { data } = await controller.createOrder(
      device,
      dto({
        tipAmount: 0.32,
        discountAmount: 0.53,
        payment: { paymentMethod: PaymentMethod.CARD } as never,
      }),
      response() as never,
    );

    // 9,00 − 0,53 = 8,47 → 8,45, dann 0,32 Trinkgeld.
    expect(data).toMatchObject({
      total: 8.77,
      paidAmount: 8.77,
      paymentStatus: PaymentStatus.PAID,
    });
    expect(db.payments.map((p) => p.amount)).toEqual([8.77]);
    expect(flagged(db.orders[0])).toBe(true);
    expect(db.payments[0].metadata).toMatchObject({
      totalMismatch: {
        expected: null,
        due: 8.77,
        charged: 8.77,
        offStep: { orderTipAmount: 0.32, orderDiscountAmount: 0.53 },
      },
    });
    expect(db.audits).toHaveLength(1);
  });

  it('cash with a stale expectedTotal: 409, the order is rolled back', async () => {
    const { db, controller, device, response } = swiss();

    await expect(
      controller.createOrder(
        device,
        dto({
          payment: {
            paymentMethod: PaymentMethod.CASH,
            amountReceived: 10,
            expectedTotal: 8.5,
          } as never,
        }),
        response() as never,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'PAYABLE_TOTAL_MISMATCH', params: { due: 9 } },
    });
    expect(db.orders).toHaveLength(0);
    expect(db.items).toHaveLength(0);
    expect(db.payments).toHaveLength(0);
    expect(db.audits).toHaveLength(0);
  });

  it('cash with an off-step order tip is still rejected (400)', async () => {
    const { db, controller, device, response } = swiss();
    await expect(
      controller.createOrder(
        device,
        dto({
          tipAmount: 0.32,
          payment: {
            paymentMethod: PaymentMethod.CASH,
            amountReceived: 10,
          } as never,
        }),
        response() as never,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'AMOUNT_NOT_ON_STEP' },
    });
    expect(db.orders).toHaveLength(0);
  });

  describe('retries of an undercharged card book nothing twice', () => {
    it.each([
      ['SumUp (transaction id)', sumup()],
      [
        'card without transaction id',
        { paymentMethod: PaymentMethod.CARD, expectedTotal: 8.5 },
      ],
    ])(
      'same clientRequestId again (%s): 200 with the first booking',
      async (_name, payment) => {
        const { db, controller, device, response, batchPrint } = swiss();
        const body = () =>
          dto({ clientRequestId: CLIENT_REQUEST, payment: payment as never });

        const first = await controller.createOrder(
          device,
          body(),
          response() as never,
        );
        expect(first.data).toMatchObject({ paymentReplayed: false });
        const retryResponse = response();
        const { data } = await controller.createOrder(
          device,
          body(),
          retryResponse as never,
        );

        expect(retryResponse.status).toHaveBeenCalledWith(HttpStatus.OK);
        expect(db.orders).toHaveLength(1);
        expect(db.payments).toHaveLength(1);
        expect(data).toMatchObject({
          total: 9,
          paidAmount: 8.5,
          paymentStatus: PaymentStatus.PARTLY_PAID,
        });
        expect(data).toMatchObject({ paymentReplayed: true });
        expect(db.audits).toHaveLength(1);
        expect(batchPrint.handlePaymentReceived).toHaveBeenCalledTimes(1);
        expect(db.orderEvents.map((e) => e.type)).toEqual([
          'payment_total_mismatch',
          'payment_repeat_ignored',
        ]);
        expect(db.orderEvents[1].data).toMatchObject({
          rule: 'request_id',
          requestId: CLIENT_REQUEST,
          bookedTotal: 8.5,
        });
      },
    );

    it('the till fallback (batch with the same SumUp payment) returns the booked state', async () => {
      const { db, controller, device, response, realBatch } = swiss();
      const { data } = await controller.createOrder(
        device,
        dto({ payment: sumup() as never }),
        response() as never,
      );

      const again = await realBatch.payBatch(ORG, 'device-1', {
        orderIds: [data.id],
        ...sumup(),
      } as never);

      expect(again.totalPaid).toBe(8.5);
      expect(again.replayed).toBe(true);
      expect(again.payments.map((p) => p.id)).toEqual(
        db.payments.map((p) => p.id),
      );
      expect(db.payments).toHaveLength(1);
      expect(db.orders[0]).toMatchObject({
        total: 9,
        tipAmount: 0,
        paidAmount: 8.5,
        paymentStatus: PaymentStatus.PARTLY_PAID,
      });
      expect(db.audits).toHaveLength(1);
    });

    it('a new order paid with the tx id of an earlier booking: 409, nothing committed', async () => {
      const { db, controller, device, response, orderPrintService } = swiss();
      const paidWithTx1 = {
        paymentMethod: PaymentMethod.SUMUP_TERMINAL,
        providerTransactionId: 'tx-1',
      };
      const { data: first } = await controller.createOrder(
        device,
        dto({ payment: paidWithTx1 as never }),
        response() as never,
      );
      expect(first).toMatchObject({ paymentStatus: PaymentStatus.PAID });

      await expect(
        controller.createOrder(
          device,
          dto({
            payment: { ...paidWithTx1, orderIds: [first.id] } as never,
          }),
          response() as never,
        ),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: 'PAYMENT_TRANSACTION_ALREADY_BOOKED' },
      });
      expect(db.orders).toHaveLength(1);
      expect(db.payments).toHaveLength(1);
      // Kein Kuechenbon fuer die zurueckgerollte Bestellung.
      expect(orderPrintService.handleOrderCreated).toHaveBeenCalledTimes(1);
      expect(
        db.orderEvents.filter((e) => e.type === 'payment_repeat_ignored'),
      ).toEqual([]);
    });

    /*
     * Eine gebuchte Transaktions-ID wird nie fuer eine neue Bestellung noch
     * einmal gebucht — auch nicht, wenn die erste Bestellung noch offen ist
     * (Unterdeckung) oder gar nicht mitgeschickt wird. 409, alles
     * zurueckgerollt: keine Bestellung, keine Positionen, kein Bestand, kein
     * Kuechenbon, kein Ereignis.
     */
    describe('a new order with an already booked transaction id is never committed', () => {
      async function expectNothingCommitted(
        ctx: ReturnType<typeof swiss>,
        payment: Record<string, unknown>,
      ) {
        const { db, controller, device, response } = ctx;
        const before = JSON.stringify([
          db.orders,
          db.items,
          db.products,
          db.payments,
          db.audits,
          db.orderEvents,
        ]);
        ctx.orderPrintService.handleOrderCreated.mockClear();
        ctx.gatewayService.notifyOrderCreated.mockClear();
        ctx.gatewayService.notifyProductUpdated.mockClear();
        ctx.batchPrint.handlePaymentReceived.mockClear();

        await expect(
          controller.createOrder(
            device,
            // Ohne clientRequestId (z. B. Antwort verloren, Kasse neu geladen).
            dto({ payment: payment as never }),
            response() as never,
          ),
        ).rejects.toMatchObject({
          status: 409,
          response: {
            code: 'PAYMENT_TRANSACTION_ALREADY_BOOKED',
            params: { providerTransactionId: 'tx-1' },
          },
        });

        expect(
          JSON.stringify([
            db.orders,
            db.items,
            db.products,
            db.payments,
            db.audits,
            db.orderEvents,
          ]),
        ).toBe(before);
        expect(db.orders).toHaveLength(1);
        expect(db.items).toHaveLength(1);
        expect(db.payments).toHaveLength(1);
        // Bestand: nur die erste Bestellung (10 − 2).
        expect(db.products[0].stockQuantity).toBe(8);
        expect(ctx.orderPrintService.handleOrderCreated).not.toHaveBeenCalled();
        expect(ctx.gatewayService.notifyOrderCreated).not.toHaveBeenCalled();
        expect(ctx.gatewayService.notifyProductUpdated).not.toHaveBeenCalled();
        expect(ctx.batchPrint.handlePaymentReceived).not.toHaveBeenCalled();
      }

      it('first order undercharged (still open), sent along as orderIds: 409', async () => {
        const ctx = swiss();
        const { data: first } = await ctx.controller.createOrder(
          ctx.device,
          dto({ payment: sumup() as never }),
          ctx.response() as never,
        );
        expect(first).toMatchObject({
          paidAmount: 8.5,
          paymentStatus: PaymentStatus.PARTLY_PAID,
        });

        await expectNothingCommitted(ctx, sumup({ orderIds: [first.id] }));
        await expectNothingCommitted(
          ctx,
          sumup({ orderIds: [first.id], expectedTotal: 9.5 }),
        );
        expect(ctx.db.orders[0]).toMatchObject({
          paidAmount: 8.5,
          paymentStatus: PaymentStatus.PARTLY_PAID,
        });
      });

      it.each([
        ['undercharged', sumup(), PaymentStatus.PARTLY_PAID],
        ['fully paid', sumup({ expectedTotal: undefined }), PaymentStatus.PAID],
      ])(
        'first order %s, retry without other orders: 409, no second order',
        async (_name, payment, paymentStatus) => {
          const ctx = swiss();
          const { data: first } = await ctx.controller.createOrder(
            ctx.device,
            dto({ payment: payment as never }),
            ctx.response() as never,
          );
          expect(first).toMatchObject({ paymentStatus });

          await expectNothingCommitted(ctx, payment);
          expect(ctx.db.orders[0]).toMatchObject({ paymentStatus });
        },
      );

      it('a different transaction id creates and pays the second order', async () => {
        const { db, controller, device, response } = swiss();
        const paid = sumup({ expectedTotal: undefined });
        await controller.createOrder(
          device,
          dto({ payment: paid as never }),
          response() as never,
        );

        const { data } = await controller.createOrder(
          device,
          dto({
            payment: { ...paid, providerTransactionId: 'tx-2' } as never,
          }),
          response() as never,
        );

        expect(data).toMatchObject({
          paymentStatus: PaymentStatus.PAID,
          paymentReplayed: false,
        });
        expect(db.orders).toHaveLength(2);
        expect(db.payments.map((p) => p.providerTransactionId)).toEqual([
          'tx-1',
          'tx-2',
        ]);
      });
    });

    it('guard: a replay reported for a newly created order rolls it back (409)', async () => {
      const { db, controller, device, response, orderPrintService, realBatch } =
        swiss();
      jest.spyOn(realBatch, 'settle').mockResolvedValueOnce({
        orders: [],
        payments: [{ orderId: 'Order-x' }],
        totalPaid: 4,
        change: 0,
        adjusted: new Map(),
        settledWithoutPayment: [],
        replayed: true,
      } as never);

      await expect(
        controller.createOrder(
          device,
          dto({ payment: sumup() as never }),
          response() as never,
        ),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: 'ORDER_ALREADY_PAID' },
      });
      expect(db.orders).toHaveLength(0);
      expect(db.items).toHaveLength(0);
      expect(orderPrintService.handleOrderCreated).not.toHaveBeenCalled();
    });

    it('a fully paid order retried with its payment: 200, paymentReplayed true', async () => {
      const { db, controller, device, response } = swiss();
      const body = () =>
        dto({
          clientRequestId: CLIENT_REQUEST,
          payment: {
            paymentMethod: PaymentMethod.SUMUP_TERMINAL,
            providerTransactionId: 'tx-1',
          } as never,
        });

      const { data: first } = await controller.createOrder(
        device,
        body(),
        response() as never,
      );
      expect(first).toMatchObject({
        paymentStatus: PaymentStatus.PAID,
        paymentReplayed: false,
      });
      const retryResponse = response();
      const { data } = await controller.createOrder(
        device,
        body(),
        retryResponse as never,
      );

      expect(retryResponse.status).toHaveBeenCalledWith(HttpStatus.OK);
      expect(data).toMatchObject({
        paymentStatus: PaymentStatus.PAID,
        paymentReplayed: true,
      });
      expect(db.payments).toHaveLength(1);
    });

    it('a different transaction id on the partly paid order books normally', async () => {
      const { db, controller, device, response, realBatch } = swiss();
      const { data } = await controller.createOrder(
        device,
        dto({ payment: sumup() as never }),
        response() as never,
      );

      const rest = await realBatch.payBatch(ORG, 'device-1', {
        orderIds: [data.id],
        ...sumup({ providerTransactionId: 'tx-2', expectedTotal: 0.5 }),
      } as never);

      expect(rest.totalPaid).toBe(0.5);
      expect(db.payments.map((p) => p.providerTransactionId)).toEqual([
        'tx-1',
        'tx-2',
      ]);
      expect(db.orders[0]).toMatchObject({
        total: 9,
        paidAmount: 9,
        paymentStatus: PaymentStatus.PAID,
      });
    });
  });
});
