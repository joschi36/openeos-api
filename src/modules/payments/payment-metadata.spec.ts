import { Logger } from '@nestjs/common';

import { Order } from '../../database/entities/order.entity';
import { OrderItem } from '../../database/entities/order-item.entity';
import { OrderItemPayment } from '../../database/entities/order-item-payment.entity';
import { Organization } from '../../database/entities/organization.entity';
import { Payment, PaymentMethod } from '../../database/entities/payment.entity';
import type { User } from '../../database/entities/user.entity';
import {
  SERVER_OWNED_PAYMENT_METADATA_KEYS,
  clientPaymentMetadata,
} from './payment-metadata';
import { PaymentsService } from './payments.service';
import { transactionManager } from './testing/transaction-manager';

/*
 * Pruef- und Wiederholungsschluessel in `payments.metadata` setzt nur der
 * Server (Befund 5 im Review von #224): eine Zahlung der Verwaltung mit
 * `requestId`/`batchOrderIds` liesse sonst eine spaetere Sammelzahlung
 * der Kasse als Wiederholung erscheinen — nichts gebucht, Bestellungen
 * offen.
 */

const ORG_ID = '7d0c7a52-4f43-4a3e-9f8e-0f2b8f3f1a11';

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});

const forged = {
  terminalId: 'T001',
  receiptNumber: '12345',
  totalMismatch: { charged: 1, due: 2 },
  reviewRequired: true,
  requestId: '11111111-2222-4333-8444-555555555555',
  batchId: 'forged-batch',
  batchOrderIds: ['order-1', 'order-2'],
  batchOrderCount: 2,
  offStep: { tipAmount: 0.32 },
};

describe('clientPaymentMetadata', () => {
  it('drops every server-owned key and keeps the rest', () => {
    expect(clientPaymentMetadata(forged)).toEqual({
      terminalId: 'T001',
      receiptNumber: '12345',
    });
  });

  it('lists review and replay keys as server-owned', () => {
    expect([...SERVER_OWNED_PAYMENT_METADATA_KEYS].sort()).toEqual([
      'batchId',
      'batchOrderCount',
      'batchOrderIds',
      'offStep',
      'requestId',
      'reviewRequired',
      'totalMismatch',
    ]);
  });

  it('tolerates missing metadata', () => {
    expect(clientPaymentMetadata(undefined)).toEqual({});
    expect(clientPaymentMetadata(null)).toEqual({});
  });
});

function adminSetup() {
  const organization = {
    id: ORG_ID,
    country: 'DE',
    operatingMode: 'full',
    operatingModeLegacy: false,
    tseActive: false,
    settings: { currency: 'EUR' },
  } as unknown as Organization;
  const order = {
    id: 'order-1',
    organizationId: ORG_ID,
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
  const organizationRepository = {
    findOne: jest.fn(() => Promise.resolve(organization)),
  };
  const orderRepository = {
    findOne: jest.fn(() => Promise.resolve({ ...order })),
    save: jest.fn((o: Order) => Promise.resolve(o)),
  };
  const orderItemRepository = {
    save: jest.fn((i: OrderItem) => Promise.resolve(i)),
  };
  const orderItemPaymentRepository = {
    create: jest.fn((x: object) => x),
    save: jest.fn((x: object) => Promise.resolve(x)),
  };
  const paymentRepository = {
    create: jest.fn((p: Partial<Payment>) => ({ id: 'payment-1', ...p })),
    save: jest.fn((p: Payment) => Promise.resolve(p)),
    findOne: jest.fn(() =>
      Promise.resolve({ id: 'payment-1', order: { organizationId: ORG_ID } }),
    ),
  };
  Object.assign(orderRepository, {
    manager: transactionManager([
      [Order, orderRepository],
      [OrderItem, orderItemRepository],
      [OrderItemPayment, orderItemPaymentRepository],
      [Payment, paymentRepository],
    ]),
  });
  const service = new PaymentsService(
    paymentRepository as never,
    orderRepository as never,
    orderItemRepository as never,
    orderItemPaymentRepository as never,
    { findOne: jest.fn(() => Promise.resolve({ role: 'admin' })) } as never,
    organizationRepository as never,
    {
      handlePaymentReceived: jest.fn(() => Promise.resolve()),
    } as never,
  );
  const user = { id: 'user-1' } as User;
  const savedMetadata = () =>
    paymentRepository.save.mock.calls[0][0].metadata as Record<string, unknown>;
  return { service, user, savedMetadata };
}

describe('dashboard payments keep only the client part of metadata', () => {
  it('POST /organizations/:id/payments', async () => {
    const { service, user, savedMetadata } = adminSetup();
    await service.create(
      ORG_ID,
      {
        orderId: 'order-1',
        amount: 5,
        paymentMethod: PaymentMethod.CARD,
        metadata: forged,
      },
      user,
    );
    expect(savedMetadata()).toEqual({
      terminalId: 'T001',
      receiptNumber: '12345',
    });
  });

  it('POST /organizations/:id/payments/split', async () => {
    const { service, user, savedMetadata } = adminSetup();
    await service.createSplitPayment(
      ORG_ID,
      {
        orderId: 'order-1',
        amount: 5,
        paymentMethod: PaymentMethod.CARD,
        items: [{ orderItemId: 'item-1', quantity: 1 }],
        metadata: forged,
      },
      user,
    );
    expect(savedMetadata()).toEqual({
      terminalId: 'T001',
      receiptNumber: '12345',
    });
  });
});
