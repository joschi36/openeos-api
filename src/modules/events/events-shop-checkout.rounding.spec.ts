import { EventStatus } from '../../database/entities/event.entity';
import type { Order } from '../../database/entities/order.entity';
import type { OrderItem } from '../../database/entities/order-item.entity';
import { EventsShopCheckoutController } from './events-shop-checkout.controller';

jest.mock('uuid', () => ({
  v4: () => jest.requireActual<typeof import('crypto')>('crypto').randomUUID(),
}));

/*
 * 5-Rappen-Rundung im Shop (Design §3): SumUp belastet den gerundeten
 * Betrag, die Bestellung traegt die Rundung als eigene Zeile und ihr
 * `total` ist genau der belastete Betrag.
 */

const EVENT_ID = '0b9e2a8c-6a0f-4f53-9d3a-3a4f1c2b7e10';
const ORG_ID = '5d1c7f3e-2b8a-4e6d-9c1f-7a2b3c4d5e6f';

function checkoutSetup(currency: 'CHF' | 'EUR') {
  const event = {
    id: EVENT_ID,
    organizationId: ORG_ID,
    name: 'Fest',
    status: EventStatus.TEST,
    settings: { shop: { enabled: true } },
  };
  const organization = {
    id: ORG_ID,
    name: 'FC Muster',
    country: currency === 'CHF' ? 'CH' : 'DE',
    operatingMode: 'cashless',
    settings: {
      currency,
      integrations: { sumup: { enabled: true } },
      sumup: { apiKey: 'k', merchantCode: 'M1' },
      legal: {
        imprintUrl: 'https://fc.example/impressum',
        privacyText: 'Datenschutz',
      },
    },
  };
  const repo = () => ({
    findOne: jest.fn(),
    find: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    save: jest.fn((x: unknown) => Promise.resolve(x)),
    create: jest.fn((x: Record<string, unknown>) => ({ id: 'co-1', ...x })),
  });
  const eventRepository = repo();
  eventRepository.findOne.mockResolvedValue(event);
  const organizationRepository = repo();
  organizationRepository.findOne.mockResolvedValue(organization);
  const productRepository = repo();
  productRepository.find.mockResolvedValue([
    { id: 'p1', name: 'Wurst', price: '7.11' },
    { id: 'p2', name: 'Bier', price: 5.22 },
  ]);
  const shopCheckoutRepository = repo();
  const sumupApi = {
    createOnlineCheckout: jest.fn(() =>
      Promise.resolve({ id: 'sumup-1', checkoutUrl: 'https://pay' }),
    ),
  };
  const controller = new EventsShopCheckoutController(
    eventRepository as never,
    organizationRepository as never,
    productRepository as never,
    repo() as never,
    repo() as never,
    repo() as never,
    repo() as never,
    shopCheckoutRepository as never,
    sumupApi as never,
    {} as never,
    {} as never,
    { get: jest.fn((_key: string, fallback: unknown) => fallback) } as never,
    {} as never,
  );
  return { controller, shopCheckoutRepository, sumupApi };
}

const body = {
  email: 'gast@example.org',
  customerName: { firstName: 'Max', lastName: 'Muster' },
  items: [
    { productId: 'p1', quantity: 1 },
    { productId: 'p2', quantity: 1 },
  ],
};

describe('EventsShopCheckoutController.createCheckout — rounding', () => {
  it('CHF: SumUp charges the total rounded to 0.05 (12.33 → 12.35)', async () => {
    const { controller, shopCheckoutRepository, sumupApi } =
      checkoutSetup('CHF');
    await controller.createCheckout(EVENT_ID, body);
    expect(sumupApi.createOnlineCheckout).toHaveBeenCalledWith(
      'k',
      'M1',
      expect.objectContaining({ amount: 12.35, currency: 'CHF' }),
    );
    expect(shopCheckoutRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ totalAmount: '12.35' }),
    );
  });

  it('EUR: unchanged (12.33)', async () => {
    const { controller, sumupApi } = checkoutSetup('EUR');
    await controller.createCheckout(EVENT_ID, body);
    expect(sumupApi.createOnlineCheckout).toHaveBeenCalledWith(
      'k',
      'M1',
      expect.objectContaining({ amount: 12.33, currency: 'EUR' }),
    );
  });
});

describe('EventsShopCheckoutController.createOrderFromCheckout — rounding', () => {
  async function run(checkout: Record<string, unknown>, currency: string) {
    const resolved = <T>(value: T) => jest.fn(() => Promise.resolve(value));
    const savedOrders: Order[] = [];
    const payments: Record<string, unknown>[] = [];
    const self = {
      logger: { error: jest.fn(), warn: jest.fn() },
      productRepository: {
        find: resolved([
          { id: 'p1', categoryId: null, taxRate: 8.1 },
          { id: 'p2', categoryId: null, taxRate: 2.6 },
        ]),
      },
      categoryRepository: { find: resolved([]) },
      organizationRepository: {
        findOne: resolved({
          id: 'org-1',
          country: currency === 'CHF' ? 'CH' : 'DE',
          settings: { vatExempt: false, currency },
        }),
      },
      orderRepository: {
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
        save: jest.fn((o: Order) => {
          savedOrders.push({ ...o } as Order);
          return Promise.resolve(o);
        }),
      },
      orderItemRepository: {
        create: (i: Partial<OrderItem>) => i,
        save: jest.fn((items: OrderItem[]) => Promise.resolve(items)),
      },
      paymentRepository: {
        create: (p: Record<string, unknown>) => {
          payments.push(p);
          return { id: 'pay-1', ...p };
        },
        save: jest.fn((p: object) => Promise.resolve(p)),
      },
      gatewayService: { notifyOrderCreated: jest.fn() },
    };
    const create = (
      EventsShopCheckoutController.prototype as unknown as {
        createOrderFromCheckout: (
          this: unknown,
          c: unknown,
        ) => Promise<{ order: Order }>;
      }
    ).createOrderFromCheckout;
    const { order } = await create.call(self, {
      organizationId: 'org-1',
      eventId: 'event-1',
      serviceFee: 0,
      currency,
      email: 'gast@example.org',
      items: [
        { productId: 'p1', name: 'Wurst', quantity: 1, unitPrice: 7.11 },
        { productId: 'p2', name: 'Bier', quantity: 1, unitPrice: 5.22 },
      ],
      ...checkout,
    });
    return { order, payment: payments[0] };
  }

  it('CHF: order total = charged amount, rounding as its own line', async () => {
    const { order, payment } = await run({ totalAmount: '12.35' }, 'CHF');
    expect(order).toMatchObject({
      subtotal: 12.33,
      roundingAmount: 0.02,
      total: 12.35,
      paidAmount: 12.35,
    });
    expect(payment).toMatchObject({ amount: 12.35 });
    // 7,11 + 0,02 = 7,13 @ 8,1 % = 0,53; 5,22 @ 2,6 % = 0,13.
    expect(order.taxTotal).toBe(0.66);
  });

  it('a checkout created before rounding (charged unrounded) keeps its charged total', async () => {
    const { order, payment } = await run({ totalAmount: '12.33' }, 'CHF');
    expect(order).toMatchObject({
      subtotal: 12.33,
      roundingAmount: 0,
      total: 12.33,
    });
    expect(payment).toMatchObject({ amount: 12.33 });
  });

  it('EUR: no rounding', async () => {
    const { order } = await run({ totalAmount: '12.33' }, 'EUR');
    expect(order).toMatchObject({
      subtotal: 12.33,
      roundingAmount: 0,
      total: 12.33,
    });
  });
});

describe('EventsShopCheckoutController.sendOrderConfirmation — rounding', () => {
  async function mail(currency: string, roundingAmount: number) {
    const resolved = <T>(value: T) => jest.fn(() => Promise.resolve(value));
    const emailService = { sendShopOrderConfirmationEmail: resolved(true) };
    const self = {
      logger: { log: jest.fn(), warn: jest.fn() },
      eventRepository: { findOne: resolved({ id: 'event-1', name: 'Fest' }) },
      organizationRepository: {
        findOne: resolved({ id: 'org-1', name: 'FC Muster', settings: {} }),
      },
      emailService,
    };
    const send = (
      EventsShopCheckoutController.prototype as unknown as {
        sendOrderConfirmation: (
          this: unknown,
          checkout: unknown,
          order: unknown,
        ) => Promise<void>;
      }
    ).sendOrderConfirmation;
    await send.call(
      self,
      {
        eventId: 'event-1',
        organizationId: 'org-1',
        email: 'gast@example.org',
        currency,
        serviceFee: 0,
        totalAmount: currency === 'CHF' ? '12.35' : '12.33',
        items: [
          { productId: 'p1', name: 'Wurst', quantity: 1, unitPrice: 7.11 },
          { productId: 'p2', name: 'Bier', quantity: 1, unitPrice: 5.22 },
        ],
      },
      { orderNumber: 'S-1', roundingAmount },
    );
    const [options] = emailService.sendShopOrderConfirmationEmail.mock
      .calls[0] as unknown as [{ itemsHtml: string; totalFormatted: string }];
    return options;
  }

  it('CHF: a „Rundung“ row explains lines vs. the charged total', async () => {
    const options = await mail('CHF', 0.02);
    expect(options.itemsHtml).toMatch(/Rundung[\s\S]*0\.02/);
    expect(options.totalFormatted).toMatch(/12\.35/);
  });

  it('EUR (no rounding): no row', async () => {
    const options = await mail('EUR', 0);
    expect(options.itemsHtml).not.toContain('Rundung');
  });
});
