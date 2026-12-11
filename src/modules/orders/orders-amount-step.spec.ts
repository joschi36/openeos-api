import { Logger } from '@nestjs/common';

import type { User } from '../../database/entities';
import {
  OrderStatus,
  PaymentStatus,
} from '../../database/entities/order.entity';
import type { CreateOrderDto } from './dto';
import { saveOrderWithNumbers } from './order-numbering';
import { OrdersService } from './orders.service';

jest.mock('uuid', () => ({
  v4: () => jest.requireActual<typeof import('crypto')>('crypto').randomUUID(),
}));
jest.mock('./order-numbering', () => ({
  saveOrderWithNumbers: jest.fn(),
}));

/*
 * CHF: Trinkgeld und Rabatt in der Verwaltung in 0.05-Schritten (Design
 * §3) — das Trinkgeld kommt nach der Rundung auf die Summe, ein krummes
 * Trinkgeld haette eine krumme Summe zur Folge.
 */

const ORG = 'org-1';
const user = { id: 'user-1' } as User;
type Row = Record<string, unknown>;

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});

function setup(currency: 'CHF' | 'EUR') {
  const order: Row = {
    id: 'order-1',
    organizationId: ORG,
    orderNumber: 'N-1',
    status: OrderStatus.OPEN,
    paymentStatus: PaymentStatus.UNPAID,
    createdByUserId: user.id,
    items: [],
  };
  const orderRepository = {
    save: jest.fn((o: Row) => Promise.resolve(o)),
  };
  const organizationRepository = {
    findOne: jest.fn(() =>
      Promise.resolve({
        id: ORG,
        country: currency === 'CHF' ? 'CH' : 'DE',
        operatingMode: 'full',
        settings: { currency },
      }),
    ),
  };
  const none = undefined as never;
  const service = new OrdersService(
    orderRepository as never,
    none,
    none,
    organizationRepository as never,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
  );
  const internals = service as unknown as Record<string, unknown>;
  internals.checkMembership = jest.fn(() =>
    Promise.resolve({ role: 'admin', permissions: {} }),
  );
  internals.findOne = jest.fn(() => Promise.resolve({ ...order }));
  internals.recalculateOrderTotals = jest.fn(() => Promise.resolve());
  (saveOrderWithNumbers as jest.Mock).mockClear();
  return { service, orderRepository };
}

const notOnStep = (field: string) => ({
  status: 400,
  response: { code: 'AMOUNT_NOT_ON_STEP', params: { field, step: 0.05 } },
});

describe('OrdersService: CHF tip and discount in 0.05 steps', () => {
  it('update: tip 0.52 and discount 0.53 are rejected, nothing is saved', async () => {
    const { service, orderRepository } = setup('CHF');
    await expect(
      service.update(ORG, 'order-1', { tipAmount: 0.52 }, user),
    ).rejects.toMatchObject(notOnStep('tipAmount'));
    await expect(
      service.update(ORG, 'order-1', { discountAmount: 0.53 }, user),
    ).rejects.toMatchObject(notOnStep('discountAmount'));
    expect(orderRepository.save).not.toHaveBeenCalled();
  });

  it('update: tip 0.50 is saved; EUR tip 0.52 too', async () => {
    const chf = setup('CHF');
    await chf.service.update(ORG, 'order-1', { tipAmount: 0.5 }, user);
    expect(chf.orderRepository.save).toHaveBeenCalledTimes(1);
    const eur = setup('EUR');
    await eur.service.update(ORG, 'order-1', { tipAmount: 0.52 }, user);
    expect(eur.orderRepository.save).toHaveBeenCalledTimes(1);
  });

  it('create: discount 0.53 is rejected before the order is created', async () => {
    const { service } = setup('CHF');
    await expect(
      service.create(
        ORG,
        { items: [], discountAmount: 0.53 } as unknown as CreateOrderDto,
        user,
      ),
    ).rejects.toMatchObject(notOnStep('discountAmount'));
    expect(saveOrderWithNumbers).not.toHaveBeenCalled();
  });
});
