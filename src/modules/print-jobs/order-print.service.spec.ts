import { Repository } from 'typeorm';

import { Device } from '../../database/entities/device.entity';
import { Event } from '../../database/entities/event.entity';
import {
  OrderItem,
  OrderItemStatus,
} from '../../database/entities/order-item.entity';
import { Order } from '../../database/entities/order.entity';
import { Organization } from '../../database/entities/organization.entity';
import type { PfandReturn } from '../../database/entities/pfand-return.entity';
import type { Refund } from '../../database/entities/refund.entity';
import type { TokenTransaction } from '../../database/entities/token-transaction.entity';
import { blocksToText, receiptBlocks } from '../receipts/receipt-blocks';
import { receiptDocumentFromPayload } from '../receipts/receipt-document';
import { OrderPrintService } from './order-print.service';
import { PrintJobsService } from './print-jobs.service';
import { PrintRoutingService } from './print-routing.service';
import {
  buildReceiptTax,
  cashChange,
  cashReceivedMetadata,
  orderTaxTotal,
} from './receipt-tax.util';
import { serviceFeeOf } from '../refunds/refund-calc';
import { DE_VAT_RULES } from '../../common/vat/country-vat-rules';

jest.mock('uuid', () => ({
  v4: () => jest.requireActual<typeof import('crypto')>('crypto').randomUUID(),
}));

type ItemInput = Partial<OrderItem> & {
  totalPrice: number;
  taxRate: number;
};

function item(input: ItemInput): OrderItem {
  return {
    status: OrderItemStatus.PENDING,
    quantity: 1,
    productName: 'Artikel',
    options: { selected: [] },
    depositAmount: 0,
    notes: null,
    ...input,
  } as OrderItem;
}

describe('buildReceiptTax', () => {
  it('breaks mixed 19 % / 7 % orders down per rate (VAT included in gross)', () => {
    const result = buildReceiptTax(
      [
        item({ totalPrice: 11.9, taxRate: 19 }),
        item({ totalPrice: 10.7, taxRate: 7 }),
        item({ totalPrice: 5.35, taxRate: 7 }),
      ],
      0,
      false,
      DE_VAT_RULES,
    );

    expect(result.tax_rate).toBeUndefined();
    expect(result.tax_lines).toEqual([
      { rate: 19, net: 10, tax: 1.9, gross: 11.9 },
      { rate: 7, net: 15, tax: 1.05, gross: 16.05 },
    ]);
    expect(result.tax_amount).toBe(2.95);
  });

  it('sets tax_rate when every taxed item shares one rate', () => {
    const result = buildReceiptTax(
      [
        item({ totalPrice: 11.9, taxRate: 19 }),
        // 0 % positions carry no tax and do not make the rate "mixed".
        item({ totalPrice: 3, taxRate: 0 }),
      ],
      0,
      false,
      DE_VAT_RULES,
    );

    expect(result.tax_rate).toBe(19);
    expect(result.tax_amount).toBe(1.9);
    expect(result.tax_lines).toHaveLength(1);
  });

  it('accepts decimal columns as strings and ignores cancelled items', () => {
    const result = buildReceiptTax(
      [
        item({ totalPrice: '11.90' as unknown as number, taxRate: 19 }),
        item({
          totalPrice: 100,
          taxRate: 19,
          status: OrderItemStatus.CANCELLED,
        }),
      ],
      0,
      false,
      DE_VAT_RULES,
    );

    expect(result.tax_amount).toBe(1.9);
  });

  it('spreads a discount proportionally across the rates', () => {
    const result = buildReceiptTax(
      [
        item({ totalPrice: 11.9, taxRate: 19 }),
        item({ totalPrice: 10.7, taxRate: 7 }),
      ],
      // Half of the 22.60 subtotal.
      11.3,
      false,
      DE_VAT_RULES,
    );

    expect(result.tax_lines).toEqual([
      { rate: 19, net: 5, tax: 0.95, gross: 5.95 },
      { rate: 7, net: 5, tax: 0.35, gross: 5.35 },
    ]);
  });

  it('prints no VAT for exempt organizations (and when the flag is unset)', () => {
    const items = [item({ totalPrice: 11.9, taxRate: 19 })];
    expect(buildReceiptTax(items, 0, true, DE_VAT_RULES)).toEqual({});
    expect(buildReceiptTax(items, 0, undefined, DE_VAT_RULES)).toEqual({});
  });

  it('prints no VAT when nothing is taxed', () => {
    expect(
      buildReceiptTax(
        [item({ totalPrice: 5, taxRate: 0 })],
        0,
        false,
        DE_VAT_RULES,
      ),
    ).toEqual({});
  });
});

describe('cash change helpers', () => {
  it('computes change only for cash payments with a larger received amount', () => {
    expect(cashChange('cash', 13.4, 20)).toBe(6.6);
    expect(cashChange('cash', 13.4, 13.4)).toBeUndefined();
    expect(cashChange('card', 13.4, 20)).toBeUndefined();
    expect(cashChange('cash', 13.4, undefined)).toBeUndefined();
    expect(cashChange('cash', 13.4, '20')).toBeUndefined();
  });

  it('stores the received amount only for plausible cash payments', () => {
    expect(cashReceivedMetadata('cash', 13.4, 20)).toEqual({
      amountReceived: 20,
    });
    expect(cashReceivedMetadata('cash', 13.4, 10)).toEqual({});
    expect(cashReceivedMetadata('card', 13.4, 20)).toEqual({});
    expect(cashReceivedMetadata('cash', 13.4, undefined)).toEqual({});
  });
});

describe('OrderPrintService receipt payload', () => {
  function setup(
    vatExempt: boolean | undefined,
    items: OrderItem[],
    extraSettings: Record<string, unknown> = {},
  ) {
    const organization = {
      id: 'org-1',
      name: 'Verein',
      settings: {
        vatExempt,
        orderFlow: { receiptPrinting: { enabled: true } },
        ...extraSettings,
      },
    } as unknown as Organization;
    const organizationRepository = {
      findOne: jest.fn(() => Promise.resolve(organization)),
    } as unknown as Repository<Organization>;
    const orderItemRepository = {
      find: jest.fn(() => Promise.resolve(items)),
    } as unknown as Repository<OrderItem>;
    const eventRepository = {
      findOne: jest.fn(() => Promise.resolve(null)),
    } as unknown as Repository<Event>;
    const createFromWorkflow = jest.fn(() => Promise.resolve({}));
    const printJobsService = {
      createFromWorkflow,
    } as unknown as PrintJobsService;
    const printRoutingService = {
      resolveOrderPrinter: jest.fn(() =>
        Promise.resolve({ printerId: 'printer-1' }),
      ),
    } as unknown as PrintRoutingService;

    const service = new OrderPrintService(
      organizationRepository,
      orderItemRepository,
      {} as Repository<Device>,
      eventRepository,
      printJobsService,
      printRoutingService,
    );
    const payload = () => {
      const calls = createFromWorkflow.mock.calls as unknown as unknown[][];
      return calls[0][5] as Record<string, unknown>;
    };
    return { service, payload };
  }

  const order = {
    id: 'order-1',
    orderNumber: 'A-1',
    eventId: null,
    createdByDeviceId: null,
    subtotal: 22.6,
    discountAmount: 0,
    // 2 x 1.00 Pfand on top of the subtotal.
    pfandTotal: 2,
    total: 24.6,
    paidAmount: 24.6,
  } as unknown as Order;

  const items = [
    item({ totalPrice: 11.9, taxRate: 19 }),
    item({ totalPrice: 10.7, taxRate: 7, quantity: 2, depositAmount: 1 }),
  ];

  it('fills VAT from the items, excluding Pfand, and the cash change', async () => {
    const { service, payload } = setup(false, items);

    await service.handlePaymentReceived('org-1', {
      orderId: 'order-1',
      orderNumber: 'A-1',
      paymentId: 'pay-1',
      amount: 24.6,
      paymentMethod: 'cash',
      isFullyPaid: true,
      order,
      amountReceived: 50,
    });

    const p = payload();
    // 1.90 + 0.70 — the 2.00 Pfand is not part of the taxable amount.
    expect(p.tax_amount).toBe(2.6);
    expect(p.tax_rate).toBeUndefined();
    expect(p.tax_lines).toEqual([
      { rate: 19, net: 10, tax: 1.9, gross: 11.9 },
      { rate: 7, net: 10, tax: 0.7, gross: 10.7 },
    ]);
    expect(p.pfand_total).toBe(2);
    expect(p.change).toBe(25.4);
  });

  it('omits the VAT keys for exempt organizations', async () => {
    const { service, payload } = setup(true, items);

    await service.handlePaymentReceived('org-1', {
      orderId: 'order-1',
      orderNumber: 'A-1',
      paymentId: 'pay-1',
      amount: 24.6,
      paymentMethod: 'card',
      isFullyPaid: true,
      order,
    });

    const p = payload();
    // The printer templates test `tax_amount is defined` — the key must be
    // absent, not 0.
    expect('tax_amount' in p).toBe(false);
    expect('tax_lines' in p).toBe(false);
    expect(p.change).toBeUndefined();
  });

  it('sends a German payment label next to the raw method', async () => {
    const { service, payload } = setup(true, items);
    await service.handlePaymentReceived('org-1', {
      orderId: 'order-1',
      orderNumber: 'A-1',
      paymentId: 'pay-1',
      amount: 24.6,
      paymentMethod: 'cash',
      isFullyPaid: true,
      order,
    });
    const p = payload();
    expect(p.payment_method).toBe('cash');
    expect(p.payment_label).toBe('Bar');
  });

  it('leaves an empty address out of the header instead of printing undefined', async () => {
    const { service, payload } = setup(true, items, {
      address: {},
      contact: { email: 'a@b.de', phone: '  ' },
    });
    await service.handlePaymentReceived('org-1', {
      orderId: 'order-1',
      orderNumber: 'A-1',
      paymentId: 'pay-1',
      amount: 24.6,
      paymentMethod: 'sumup_terminal',
      isFullyPaid: true,
      order,
    });
    const p = payload();
    const organization = JSON.parse(JSON.stringify(p.organization)) as Record<
      string,
      unknown
    >;
    expect(organization).toEqual({ name: 'Verein' });
    expect(JSON.stringify(p)).not.toContain('undefined');
    expect(p.payment_label).toBe('Karte (SumUp)');
  });

  it('prints only the address parts that exist', async () => {
    const { service, payload } = setup(true, items, {
      address: { street: '', zip: '12345', city: 'Musterstadt' },
    });
    await service.handlePaymentReceived('org-1', {
      orderId: 'order-1',
      orderNumber: 'A-1',
      paymentId: 'pay-1',
      amount: 24.6,
      paymentMethod: 'card',
      isFullyPaid: true,
      order,
    });
    expect(payload().organization).toMatchObject({
      address: '12345 Musterstadt',
    });
  });

  it('prints on „Bon drucken“ even when the automatic receipt is off', async () => {
    const { service } = setup(true, items, {
      orderFlow: { receiptPrinting: { enabled: false } },
    });
    const data = {
      orderId: 'order-1',
      orderNumber: 'A-1',
      paymentId: 'pay-1',
      amount: 24.6,
      paymentMethod: 'card',
      isFullyPaid: true,
      order,
    };
    // automatisch: nichts
    await expect(service.handlePaymentReceived('org-1', data)).resolves.toBe(
      false,
    );
    // von Hand: gedruckt
    await expect(
      service.handlePaymentReceived('org-1', { ...data, onDemand: true }),
    ).resolves.toBe(true);
  });

  it('sends the rounding line on the order ticket (GESAMT includes it)', async () => {
    const { service, payload } = setup(false, items, {
      orderFlow: {
        kitchenTicketPrinting: { enabled: false },
        orderTicketPrinting: { enabled: true },
      },
    });
    await service.handleOrderCreated('org-1', {
      order: { ...order, roundingAmount: 0.03 } as unknown as Order,
      orderId: 'order-1',
      orderNumber: 'A-1',
      total: 24.63,
      source: 'pos',
    });
    expect(payload()).toMatchObject({ total: 24.63, rounding_amount: 0.03 });
  });

  it('builds the same payload for print and digital receipt', async () => {
    const { service, payload } = setup(false, items);
    const data = {
      orderId: 'order-1',
      orderNumber: 'A-1',
      paymentId: 'pay-1',
      amount: 24.6,
      paymentMethod: 'cash',
      isFullyPaid: true,
      order,
      amountReceived: 50,
    };
    await service.handlePaymentReceived('org-1', data);
    expect(await service.receiptPayload('org-1', data)).toEqual(payload());
  });
});

describe('OrderPrintService receipt payload: tip per payment, service fee', () => {
  /** Zahlungen der Bestellung, wie `payments` sie liefert. */
  function setup(
    payments: Array<{ id: string; tip_amount: string }>,
    vatExempt = false,
  ) {
    const organization = {
      id: 'org-1',
      name: 'Verein',
      settings: {
        vatExempt,
        orderFlow: { receiptPrinting: { enabled: true } },
      },
    } as unknown as Organization;
    const query = jest.fn((sql: string) =>
      Promise.resolve(sql.includes('tip_amount') ? payments : []),
    );
    const organizationRepository = {
      findOne: jest.fn(() => Promise.resolve(organization)),
      manager: { query },
    } as unknown as Repository<Organization>;
    const orderItemRepository = {
      find: jest.fn(() =>
        Promise.resolve([
          item({ id: 'i-1', totalPrice: 11.9, taxRate: 19 }),
          item({ id: 'i-2', totalPrice: 10.7, taxRate: 7 }),
        ]),
      ),
    } as unknown as Repository<OrderItem>;
    const service = new OrderPrintService(
      organizationRepository,
      orderItemRepository,
      {} as Repository<Device>,
      {
        findOne: jest.fn(() => Promise.resolve(null)),
      } as unknown as Repository<Event>,
      {} as PrintJobsService,
      {} as PrintRoutingService,
    );
    return { service };
  }

  const order = (extra: Partial<Order> = {}) =>
    ({
      id: 'order-1',
      orderNumber: 'A-1',
      eventId: null,
      subtotal: 22.6,
      discountAmount: 0,
      pfandTotal: 0,
      tipAmount: 2,
      total: 24.6,
      paidAmount: 24.6,
      paymentStatus: 'paid',
      ...extra,
    }) as unknown as Order;

  const data = (paymentId: string, o: Order) => ({
    orderId: 'order-1',
    orderNumber: 'A-1',
    paymentId,
    amount: 10,
    paymentMethod: 'cash',
    isFullyPaid: true,
    order: o,
  });

  it('split payment: only the partial payment that carried the tip prints it', async () => {
    const { service } = setup([
      { id: 'pay-1', tip_amount: '0.00' },
      { id: 'pay-2', tip_amount: '2.00' },
    ]);

    const first = await service.receiptPayload('org-1', data('pay-1', order()));
    const second = await service.receiptPayload(
      'org-1',
      data('pay-2', order()),
    );

    expect(first.tip_amount).toBe(0);
    expect(second.tip_amount).toBe(2);
    // Steuer ohne Trinkgeld auf dem ersten Teilbeleg: nur die Ware.
    expect(first.tax_amount).toBe(2.6);
    expect(Number(second.tax_amount)).toBeGreaterThan(2.6);
  });

  it('tip only on the order (older data): printed on the payment that completed the order', async () => {
    const { service } = setup([
      { id: 'pay-1', tip_amount: '0.00' },
      { id: 'pay-2', tip_amount: '0.00' },
    ]);

    const first = await service.receiptPayload('org-1', data('pay-1', order()));
    const last = await service.receiptPayload('org-1', data('pay-2', order()));
    const notYetPaid = await service.receiptPayload(
      'org-1',
      data('pay-2', order({ paidAmount: 10, paymentStatus: 'partly_paid' })),
    );

    expect(first.tip_amount).toBe(0);
    expect(last.tip_amount).toBe(2);
    expect(notYetPaid.tip_amount).toBe(0);
  });

  it('single payment keeps the order tip', async () => {
    const { service } = setup([{ id: 'pay-1', tip_amount: '0.00' }]);
    const p = await service.receiptPayload('org-1', data('pay-1', order()));
    expect(p.tip_amount).toBe(2);
  });

  it('shop service fee: own receipt line and its own 19 % VAT line', async () => {
    const { service } = setup([{ id: 'pay-1', tip_amount: '0.00' }]);
    const p = await service.receiptPayload(
      'org-1',
      data(
        'pay-1',
        order({
          tipAmount: 0,
          total: 23.1,
          serviceFee: 0.5,
          serviceFeeTaxRate: 19,
        }),
      ),
    );

    expect(p.service_fee).toBe(0.5);
    // 11,90 + 0,50 zu 19 %, 10,70 zu 7 %.
    expect(p.tax_lines).toEqual([
      { rate: 19, net: 10.42, tax: 1.98, gross: 12.4 },
      { rate: 7, net: 10, tax: 0.7, gross: 10.7 },
    ]);
  });
});

/*
 * Laenderregeln auf dem Bon (Design §4a): Schweizer Organisationen weisen
 * Pfand und Trinkgeld ohne MWST aus. Die Servicegebuehr traegt ihren
 * gespeicherten Satz; Bestand ohne Satz wie ueberall 19 %.
 */
describe('OrderPrintService receipt payload: country VAT rules', () => {
  function setup(country: string | null, vatExempt = false) {
    const organization = {
      id: 'org-1',
      name: 'Verein',
      country,
      settings: {
        vatExempt,
        orderFlow: { receiptPrinting: { enabled: true } },
      },
    } as unknown as Organization;
    const query = jest.fn((sql: string) =>
      Promise.resolve(
        sql.includes('tip_amount') ? [{ id: 'pay-1', tip_amount: '1.00' }] : [],
      ),
    );
    const organizationRepository = {
      findOne: jest.fn(() => Promise.resolve(organization)),
      manager: { query },
    } as unknown as Repository<Organization>;
    const orderItemRepository = {
      find: jest.fn(() =>
        Promise.resolve([
          item({
            id: 'i-1',
            totalPrice: 5,
            taxRate: 8.1,
            depositAmount: 2,
            depositTaxRate: 8.1,
          }),
        ]),
      ),
    } as unknown as Repository<OrderItem>;
    const service = new OrderPrintService(
      organizationRepository,
      orderItemRepository,
      {} as Repository<Device>,
      {
        findOne: jest.fn(() => Promise.resolve(null)),
      } as unknown as Repository<Event>,
      {} as PrintJobsService,
      {} as PrintRoutingService,
    );
    return { service };
  }

  const data = (extra: Partial<Order> = {}) => ({
    orderId: 'order-1',
    orderNumber: 'A-1',
    paymentId: 'pay-1',
    amount: 9,
    paymentMethod: 'cash',
    isFullyPaid: true,
    order: {
      id: 'order-1',
      orderNumber: 'A-1',
      eventId: null,
      subtotal: 5,
      discountAmount: 0,
      pfandTotal: 2,
      tipAmount: 1,
      total: 8,
      paidAmount: 8,
      paymentStatus: 'paid',
      ...extra,
    } as unknown as Order,
  });

  it('CH: Pfand and tip print without MWST — one 8.1 line over the beer', async () => {
    const { service } = setup('CH');
    const p = await service.receiptPayload('org-1', data());
    expect(p.tip_amount).toBe(1);
    expect(p.pfand_total).toBe(2);
    expect(p.tax_lines).toEqual([
      { rate: 8.1, gross: 5, tax: 0.37, net: 4.63 },
    ]);
    expect(p.tax_rate).toBe(8.1);
  });

  it('DE: same order keeps Pfand and club tip in the VAT', async () => {
    const { service } = setup('DE');
    const p = await service.receiptPayload('org-1', data());
    // 5,00 + 2,00 Pfand + 1,00 Trinkgeld an den Verein = 8,00 zu 8,1 %
    expect(p.tax_lines).toEqual([{ rate: 8.1, gross: 8, tax: 0.6, net: 7.4 }]);
  });

  it('service fee with its stored rate (new CH shop orders: 8.1)', async () => {
    const { service } = setup('CH');
    const p = await service.receiptPayload(
      'org-1',
      data({ serviceFee: 1, serviceFeeTaxRate: 8.1, total: 9 }),
    );
    // 5,00 Bier + 1,00 Gebuehr zu 8,1 % (Pfand und Trinkgeld ohne MWST)
    expect(p.tax_lines).toEqual([
      { rate: 8.1, gross: 6, tax: 0.45, net: 5.55 },
    ]);
  });

  it('sends the rounding line of the order for the Rundung row (0 without)', async () => {
    const { service } = setup('CH');
    // Rundungszeile der Bestellung (steckt in `total`).
    const rounded = await service.receiptPayload(
      'org-1',
      data({ roundingAmount: -0.02, total: 7.98 }),
    );
    expect(rounded.rounding_amount).toBe(-0.02);
    const plain = await service.receiptPayload('org-1', data());
    expect(plain.rounding_amount).toBe(0);
  });

  it('service fee without stored rate (legacy): 19 % as in taxTotal, TSE and refunds', async () => {
    const { service } = setup('CH');
    const p = await service.receiptPayload(
      'org-1',
      data({ serviceFee: 1, serviceFeeTaxRate: null, total: 9 }),
    );
    expect(p.tax_lines).toEqual([
      { rate: 19, gross: 1, tax: 0.16, net: 0.84 },
      { rate: 8.1, gross: 5, tax: 0.37, net: 4.63 },
    ]);
  });

  it('org without country (VAT-liable): legacy fee at 19 %, same as the stored taxTotal', async () => {
    const { service } = setup(null);
    const order = data({
      serviceFee: 1,
      serviceFeeTaxRate: null,
      total: 9,
    });
    const p = await service.receiptPayload('org-1', order);
    const lines = p.tax_lines as { rate: number; gross: number; tax: number }[];
    // Bier 5,00 + Pfand 2,00 + Trinkgeld 1,00 (deutsch) zu 8,1 %, Gebuehr 19 %
    expect(lines).toEqual([
      { rate: 19, gross: 1, tax: 0.16, net: 0.84 },
      { rate: 8.1, gross: 8, tax: 0.6, net: 7.4 },
    ]);
    // orderTaxTotal/orderComposition (gespeichert) rechnen mit demselben Satz.
    expect(serviceFeeOf(order.order)?.rate).toBe(19);
    expect(
      orderTaxTotal([], 0, false, DE_VAT_RULES, serviceFeeOf(order.order)),
    ).toBe(lines[0].tax);
  });
});

/*
 * Schweizer Belege (Design §4b, Art. 26/27 MWSTG): kein § 19-Hinweis,
 * „MWST“ statt „MwSt“, die MWST-Nummer eingetragener Organisationen im Kopf.
 */
describe('OrderPrintService: Swiss receipt content', () => {
  function setup(
    country: string | null,
    settings: Record<string, unknown>,
    items: OrderItem[] = [item({ totalPrice: 5, taxRate: 8.1 })],
    /** Wertmarken der Zahlung (`payments.token_lines`). */
    tokenLines: unknown[] = [],
  ) {
    const organization = {
      id: 'org-1',
      name: 'FC Muster',
      country,
      settings: {
        orderFlow: { receiptPrinting: { enabled: true } },
        ...settings,
      },
    } as unknown as Organization;
    const query = jest.fn((sql: string) =>
      Promise.resolve(
        sql.includes('token_lines') ? [{ token_lines: tokenLines }] : [],
      ),
    );
    const organizationRepository = {
      findOne: jest.fn(() => Promise.resolve(organization)),
      manager: { query },
    } as unknown as Repository<Organization>;
    const createFromWorkflow = jest.fn(() => Promise.resolve({}));
    const service = new OrderPrintService(
      organizationRepository,
      {
        find: jest.fn(() => Promise.resolve(items)),
      } as unknown as Repository<OrderItem>,
      {} as Repository<Device>,
      {
        findOne: jest.fn(() => Promise.resolve(null)),
      } as unknown as Repository<Event>,
      { createFromWorkflow } as unknown as PrintJobsService,
      {
        resolveOrderPrinter: jest.fn(() =>
          Promise.resolve({ printerId: 'printer-1' }),
        ),
      } as unknown as PrintRoutingService,
    );
    const job = () => {
      const calls = createFromWorkflow.mock.calls as unknown as unknown[][];
      return calls[calls.length - 1][5] as Record<string, unknown>;
    };
    return { service, job };
  }

  const registered = { vatExempt: false, vatId: 'CHE-123.456.789 MWST' };
  const notRegistered = { vatExempt: true, vatId: 'CHE-123.456.789 MWST' };

  const data = {
    orderId: 'order-1',
    orderNumber: 'A-1',
    paymentId: 'pay-1',
    amount: 5,
    paymentMethod: 'cash',
    isFullyPaid: true,
    order: {
      id: 'order-1',
      orderNumber: 'A-1',
      eventId: null,
      subtotal: 5,
      discountAmount: 0,
      pfandTotal: 0,
      total: 5,
      paidAmount: 5,
    } as unknown as Order,
  };

  const refund = {
    id: 'r1',
    refundNumber: 'S-1',
    kind: 'refund',
    items: [],
    taxLines: [{ rate: 8.1, net: -4.63, tax: -0.37, gross: -5 }],
    amount: -5,
    isTest: false,
    createdAt: new Date(),
  } as unknown as Refund;

  const pfandReturn = {
    id: 'pr-1',
    returnNumber: 'P-1',
    createdAt: new Date(),
    totalAmount: 2,
    lines: [
      {
        pfandTypeId: 'a',
        name: 'Becher',
        unitAmount: 2,
        quantity: 1,
        vatRate: null,
      },
    ],
    taxLines: [],
    deviceId: null,
    eventId: null,
    isTest: false,
  } as unknown as PfandReturn;

  const tokenSale = {
    id: 't',
    kind: 'sale',
    transactionNumber: 'W-1',
    createdAt: new Date(),
    lines: [
      {
        tokenTypeId: 'a',
        name: 'Marke',
        kind: 'multi_purpose',
        unitValue: 2,
        count: 1,
        amount: 2,
        vatRate: null,
      },
    ],
    totalAmount: 2,
    taxLines: [],
    paymentMethod: 'cash',
    amountReceived: null,
    reason: null,
    deviceId: null,
    eventId: null,
    isTest: false,
  } as unknown as TokenTransaction;

  it('VAT-registered: MWST number in the header, MWST label, no § 19 notice', async () => {
    const { service } = setup('CH', registered);
    const p = await service.receiptPayload('org-1', data);
    expect(p.organization).toMatchObject({
      name: 'FC Muster',
      vat_number: 'CHE-123.456.789 MWST',
    });
    expect(p.tax_label).toBe('MWST');
    expect(p.tax_lines).toEqual([
      { rate: 8.1, net: 4.63, tax: 0.37, gross: 5 },
    ]);
    expect('vat_exempt_notice' in p).toBe(false);
  });

  it('not registered: no tax lines, no notice, no number — nothing about VAT', async () => {
    const { service } = setup('CH', notRegistered);
    const p = await service.receiptPayload('org-1', data);
    expect('tax_lines' in p).toBe(false);
    expect('tax_amount' in p).toBe(false);
    expect('vat_exempt_notice' in p).toBe(false);
    expect('vat_number' in (p.organization as object)).toBe(false);
    expect(JSON.stringify(p)).not.toMatch(/MwSt|UStG|CHE-/);
  });

  it('DE stays as before: § 19 notice, MwSt, no number in the header', async () => {
    const { service } = setup('DE', {
      vatExempt: true,
      vatId: 'DE123456789',
    });
    const p = await service.receiptPayload('org-1', data);
    expect(p.tax_label).toBe('MwSt');
    expect(p.vat_exempt_notice).toBe(
      'Steuerfrei nach § 19 Abs. 1 UStG (Kleinunternehmer)',
    );
    expect('vat_number' in (p.organization as object)).toBe(false);
  });

  it('refund receipt: MWST label and number, no notice', async () => {
    const { service, job } = setup('CH', registered);
    await service.printRefundReceipt('org-1', {
      refund,
      order: data.order,
      deviceId: null,
    });
    const p = job();
    expect(p.tax_label).toBe('MWST');
    expect(p.organization).toMatchObject({
      vat_number: 'CHE-123.456.789 MWST',
    });
    expect('vat_exempt_notice' in p).toBe(false);
  });

  it('refund receipt of a non-registered org: no notice, no number', async () => {
    const { service, job } = setup('CH', notRegistered);
    await service.printRefundReceipt('org-1', {
      refund: { ...refund, taxLines: [] } as unknown as Refund,
      order: data.order,
      deviceId: null,
    });
    const p = job();
    expect('vat_exempt_notice' in p).toBe(false);
    expect('vat_number' in (p.organization as object)).toBe(false);
  });

  it('Pfand return and token receipts: no § 19 notice in Switzerland', async () => {
    const { service, job } = setup('CH', notRegistered);
    await service.printPfandReturnReceipt('org-1', { pfandReturn });
    expect('vat_exempt_notice' in job()).toBe(false);
    expect(job().tax_label).toBe('MWST');
    await service.printTokenReceipt('org-1', { tokenTransaction: tokenSale });
    expect('vat_exempt_notice' in job()).toBe(false);
    expect(job().tax_label).toBe('MWST');
  });

  // Wertmarken in Schweizer Begriffen: keine USt, keine deutschen
  // Paragraphen, nicht eingetragen gar kein Steuerhinweis.
  const GERMAN_VAT = /USt|UStG|Par\.|§|steuerbar/;
  const leistungsgutschein = {
    tokenTypeId: 'b',
    name: 'Menue',
    kind: 'single_purpose',
    unitValue: 10,
    count: 1,
    amount: 10,
    vatRate: 8.1,
  };
  const mixedSale = {
    ...tokenSale,
    lines: [...tokenSale.lines, leistungsgutschein],
    totalAmount: 12,
  } as unknown as TokenTransaction;

  it('token sale receipt of a registered CH org: Wertgutschein / Leistungsgutschein with MWST', async () => {
    const { service, job } = setup('CH', registered);
    await service.printTokenReceipt('org-1', { tokenTransaction: mixedSale });
    const p = job();
    expect(
      (p.items as { kind_label: string }[]).map((i) => i.kind_label),
    ).toEqual([
      'Wertmarken (Wertgutschein)',
      'Wertmarken (Leistungsgutschein, 8.1 % MWST)',
    ]);
    expect(p.token_note).toBe(
      'Wertgutschein: Die MWST wird bei der Einloesung mit dem Satz der Ware abgerechnet.',
    );
    expect(JSON.stringify(p)).not.toMatch(GERMAN_VAT);
  });

  it('token sale receipt of a non-registered CH org: no tax clause, no footnote', async () => {
    const { service, job } = setup('CH', notRegistered);
    await service.printTokenReceipt('org-1', { tokenTransaction: mixedSale });
    const p = job();
    expect(
      (p.items as { kind_label: string }[]).map((i) => i.kind_label),
    ).toEqual([
      'Wertmarken (Wertgutschein)',
      'Wertmarken (Leistungsgutschein)',
    ]);
    expect('token_note' in p).toBe(false);
    expect(JSON.stringify(p)).not.toMatch(GERMAN_VAT);
  });

  const paidWithTokens = [
    {
      name: 'Marke',
      kind: 'multi_purpose',
      unitValue: 2,
      count: 1,
      amount: 2,
    },
    {
      name: 'Menue',
      kind: 'single_purpose',
      unitValue: 3,
      count: 1,
      amount: 3,
      vatRate: 8.1,
    },
  ];

  it('order receipt paid with tokens, registered CH org: MWST note in print and digital receipt', async () => {
    const { service } = setup('CH', registered, undefined, paidWithTokens);
    const p = await service.receiptPayload('org-1', data);
    expect(p.token_note).toBe(
      'Wertmarken (Wertgutschein): MWST mit dieser Einloesung. Leistungsgutscheine: MWST bereits beim Kauf ausgewiesen.',
    );
    expect(JSON.stringify(p)).not.toMatch(GERMAN_VAT);
    const doc = receiptDocumentFromPayload(p, { showWaiter: false });
    expect(doc.tokenNote).toBe(
      'Wertmarken (Wertgutschein): MWST mit dieser Einlösung. Leistungsgutscheine: MWST bereits beim Kauf ausgewiesen.',
    );
    expect(blocksToText(receiptBlocks(doc))).not.toMatch(GERMAN_VAT);
  });

  it('order receipt paid with tokens, non-registered CH org: no token note', async () => {
    const { service } = setup('CH', notRegistered, undefined, paidWithTokens);
    const p = await service.receiptPayload('org-1', data);
    expect(p.tokens).toHaveLength(2);
    expect('token_note' in p).toBe(false);
    expect(JSON.stringify(p)).not.toMatch(GERMAN_VAT);
  });

  it('order receipt paid with tokens, DE: German note unchanged', async () => {
    const { service } = setup(
      'DE',
      { vatExempt: false },
      undefined,
      paidWithTokens,
    );
    const p = await service.receiptPayload('org-1', data);
    expect(p.token_note).toBe(
      'Wertmarken (Mehrzweck-Gutschein): USt mit dieser Einloesung. Einzweck-Wertmarken: USt bereits beim Kauf der Marken ausgewiesen.',
    );
  });

  it('Pfand return and token receipts in Germany keep the notice', async () => {
    const { service, job } = setup('DE', { vatExempt: true });
    await service.printPfandReturnReceipt('org-1', { pfandReturn });
    expect(job().vat_exempt_notice).toContain('§ 19');
    expect(job().tax_label).toBe('MwSt');
    await service.printTokenReceipt('org-1', { tokenTransaction: tokenSale });
    expect(job().vat_exempt_notice).toContain('§ 19');
  });
});
