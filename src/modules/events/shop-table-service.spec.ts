import { BadRequestException } from '@nestjs/common';

import { EventStatus } from '../../database/entities/event.entity';
import { EventsShopCheckoutController } from './events-shop-checkout.controller';
import { EventsShopPublicController } from './events-shop-public.controller';

/*
 * „Keine Tische (Thekenbetrieb)“ gilt auch im Online-Shop: der Shop bietet
 * dann kein „An den Tisch“ an, und die API nimmt keine Tischbestellung an.
 */

const EVENT_ID = '0b9e2a8c-6a0f-4f53-9d3a-3a4f1c2b7e10';
const ORG_ID = '5d1c7f3e-2b8a-4e6d-9c1f-7a2b3c4d5e6f';

const organization = {
  id: ORG_ID,
  name: 'TSV Musterstadt',
  country: 'DE',
  operatingMode: 'cashless',
  settings: { timezone: 'Europe/Berlin' },
};

function eventWith(tables: unknown) {
  return {
    id: EVENT_ID,
    organizationId: ORG_ID,
    name: 'Sommerfest',
    // Testmodus ueberspringt die Oeffnungszeiten.
    status: EventStatus.TEST,
    startDate: new Date('2026-10-24T08:00:00Z'),
    endDate: new Date('2026-10-24T20:00:00Z'),
    settings: { shop: { enabled: true }, ...(tables ? { tables } : {}) },
  };
}

describe('EventsShopPublicController.getShop — table service', () => {
  it.each([
    ['no table setting (legacy: free)', undefined, true],
    ['free table numbers', { mode: 'free' }, true],
    ['predefined tables', { mode: 'predefined' }, true],
    ['no tables (counter service)', { mode: 'none' }, false],
  ])('%s', async (_label, tables, expected) => {
    const controller = new EventsShopPublicController(
      { findOne: () => Promise.resolve(eventWith(tables)) } as never,
      { findOne: () => Promise.resolve(organization) } as never,
      undefined as never,
      undefined as never,
      { platformLegal: {} } as never,
    );

    const { data } = await controller.getShop(EVENT_ID);

    expect(data.shop.tableService).toBe(expected);
  });
});

describe('EventsShopCheckoutController — table service', () => {
  function setup(tables: unknown) {
    const repo = () => ({
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      save: jest.fn(),
      create: jest.fn(),
    });
    const eventRepository = repo();
    eventRepository.findOne.mockResolvedValue(eventWith(tables));
    const organizationRepository = repo();
    organizationRepository.findOne.mockResolvedValue(organization);
    const shopCheckoutRepository = repo();
    const controller = new EventsShopCheckoutController(
      eventRepository as never,
      organizationRepository as never,
      repo() as never,
      repo() as never,
      repo() as never,
      repo() as never,
      repo() as never,
      shopCheckoutRepository as never,
      { createCheckout: jest.fn() } as never,
      {} as never,
      {} as never,
      { get: jest.fn((_key: string, fallback: unknown) => fallback) } as never,
      {} as never,
    );
    return { controller, shopCheckoutRepository };
  }

  const body = {
    email: 'gast@example.org',
    customerName: { firstName: 'Max', lastName: 'Muster' },
    items: [{ productId: 'p1', quantity: 1 }],
    fulfillmentType: 'table_service',
    tableNumber: '12',
  };

  async function errorOf(promise: Promise<unknown>) {
    try {
      await promise;
    } catch (error) {
      return error as { getResponse?: () => unknown };
    }
    throw new Error('expected createCheckout to throw');
  }

  it('rejects a table order when the event has no tables', async () => {
    const { controller, shopCheckoutRepository } = setup({ mode: 'none' });

    const error = await errorOf(
      controller.createCheckout(EVENT_ID, body as never),
    );

    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.getResponse?.()).toMatchObject({
      code: 'TABLE_SERVICE_UNAVAILABLE',
    });
    expect(shopCheckoutRepository.save).not.toHaveBeenCalled();
  });

  it('lets a table order pass this check when the event uses tables', async () => {
    const { controller } = setup({ mode: 'free' });

    // Die naechste Pruefung (Impressum fehlt) antwortet — die Tischpruefung lief durch.
    const error = await errorOf(
      controller.createCheckout(EVENT_ID, body as never),
    );
    expect(error.getResponse?.()).toMatchObject({ code: 'LEGAL_INFO_MISSING' });
  });
});
