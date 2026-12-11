import type { Repository } from 'typeorm';

import { OnlineOrderSession } from '../../database/entities/online-order-session.entity';
import type { Order } from '../../database/entities/order.entity';
import { OnlineOrdersService } from './online-orders.service';

jest.mock('uuid', () => ({
  v4: () => jest.requireActual<typeof import('crypto')>('crypto').randomUUID(),
}));

/*
 * QR-Bestellung (Design §3): die Summe einer CHF-Bestellung ist auf 0.05
 * gerundet, die Rundung steht als eigene Zeile an der Bestellung; bezahlt
 * wird spaeter `order.total`.
 */
function setup(currency: 'CHF' | 'EUR') {
  const organization = {
    id: 'org-1',
    name: 'FC Muster',
    country: currency === 'CHF' ? 'CH' : 'DE',
    settings: {
      currency,
      vatExempt: false,
      legal: {
        imprintUrl: 'https://fc.example/impressum',
        privacyText: 'Datenschutz',
      },
    },
  };
  const s = new OnlineOrderSession();
  Object.assign(s, {
    id: 'session-1',
    organizationId: 'org-1',
    eventId: 'event-1',
    tableNumber: '12',
    status: 'active',
    cart: {
      items: [
        { productId: 'p1', quantity: 1, unitPrice: 7.11 },
        { productId: 'p2', quantity: 1, unitPrice: 5.22 },
      ],
      updatedAt: new Date().toISOString(),
    },
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    organization,
  });
  const resolved = <T>(value: T) => jest.fn(() => Promise.resolve(value));
  const saved: Order[] = [];
  const products: Record<string, object> = {
    p1: { id: 'p1', name: 'Wurst', taxRate: 8.1, category: null },
    p2: { id: 'p2', name: 'Bier', taxRate: 2.6, category: null },
  };
  const sessionRepository = {
    findOne: resolved(s),
    save: jest.fn((x: OnlineOrderSession) => Promise.resolve(x)),
  } as unknown as Repository<OnlineOrderSession>;
  let current: Order | null = null;
  const orderRepository = {
    manager: {
      getRepository: () => ({ findOne: resolved({ id: 'event-1' }) }),
      query: resolved([]),
      transaction: <T>(work: (manager: unknown) => Promise<T>) =>
        work({
          query: resolved([{ max: null }]),
          findOne: resolved({ id: 'org-1', settings: {} }),
          create: (_entity: unknown, o: Partial<Order>) => {
            current = { id: 'order-1', ...o } as Order;
            return current;
          },
          save: (o: Order) => Promise.resolve(o),
        }),
    },
    save: jest.fn((o: Order) => {
      saved.push({ ...o } as Order);
      return Promise.resolve(o);
    }),
    findOne: jest.fn(() => Promise.resolve({ ...current, items: [] })),
  };
  const productRepository = {
    findOne: jest.fn((opts: { where: { id: string } }) =>
      Promise.resolve(products[opts.where.id]),
    ),
  };
  const orderItemRepository = {
    create: (i: object) => i,
    save: jest.fn((i: object) => Promise.resolve(i)),
  };
  const organizationRepository = { findOne: resolved(organization) };
  const none = undefined as never;
  const svc = new OnlineOrdersService(
    sessionRepository,
    none,
    productRepository as never,
    none,
    orderRepository as never,
    orderItemRepository as never,
    organizationRepository as never,
    none,
    none,
    none,
    none,
    { notifyOrderCreated: jest.fn() } as never,
    { prepareOrder: resolved({ plannedTest: false }) } as never,
  );
  return { svc, saved };
}

describe('QR order — rounding', () => {
  it('CHF: total rounded to 0.05, rounding stored on the order', async () => {
    const { svc, saved } = setup('CHF');
    await svc.submitOrder('token', {});
    const order = saved[saved.length - 1];
    expect(order).toMatchObject({
      subtotal: 12.33,
      roundingAmount: 0.02,
      total: 12.35,
    });
    // 7,13 @ 8,1 % = 0,53; 5,22 @ 2,6 % = 0,13.
    expect(order.taxTotal).toBe(0.66);
  });

  it('EUR: unchanged', async () => {
    const { svc, saved } = setup('EUR');
    await svc.submitOrder('token', {});
    expect(saved[saved.length - 1]).toMatchObject({
      subtotal: 12.33,
      roundingAmount: 0,
      total: 12.33,
    });
  });
});
