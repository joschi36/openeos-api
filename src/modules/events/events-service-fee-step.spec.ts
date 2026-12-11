import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';

import { DeploymentService } from '../../common/services/deployment.service';
import { Event, EventStatus } from '../../database/entities/event.entity';
import { Order } from '../../database/entities/order.entity';
import { Organization } from '../../database/entities/organization.entity';
import type { User } from '../../database/entities/user.entity';
import { GatewayService } from '../gateway/gateway.service';
import { EventPhaseService } from './event-phase.service';
import { EventsService } from './events.service';
import { TestOrderCleanupService } from './test-order-cleanup.service';

/* CHF: feste Servicegebuehr des Shops in 0.05-Schritten (Design §3). */

const user = { id: 'user-1' } as User;

function setup(currency: 'CHF' | 'EUR') {
  const event = {
    id: 'event-1',
    organizationId: 'org-1',
    name: 'Fest',
    status: EventStatus.INACTIVE,
    billingStatus: 'none',
    startDate: new Date('2027-06-01T08:00:00Z'),
    endDate: new Date('2027-06-02T08:00:00Z'),
    settings: { shop: { enabled: true, serviceFee: 0.5 } },
    salesStartedAt: null,
  } as unknown as Event;
  const organizationRepository = {
    findOne: jest.fn().mockResolvedValue({
      id: 'org-1',
      settings: { timezone: 'Europe/Zurich', currency },
      country: currency === 'CHF' ? 'CH' : 'DE',
      operatingMode: 'full',
    }),
  } as unknown as Repository<Organization>;
  const saved: Partial<Event>[] = [];
  const eventRepository = {
    create: jest.fn((e: Partial<Event>) => ({ ...e })),
    findOne: jest.fn().mockResolvedValue(event),
    save: jest.fn((e: Event) => {
      saved.push({ ...e });
      return Promise.resolve(e);
    }),
  } as unknown as Repository<Event>;
  const orderRepository = {
    count: jest.fn().mockResolvedValue(0),
  } as unknown as Repository<Order>;
  const deployment = { billingEnabled: false } as DeploymentService;
  const config = { get: () => undefined } as unknown as ConfigService;
  const unused = {} as never;
  const service = new EventsService(
    eventRepository,
    organizationRepository,
    {
      findOne: jest.fn().mockResolvedValue({ role: 'admin', permissions: {} }),
    } as never,
    unused,
    unused,
    orderRepository,
    unused,
    unused,
    {
      notifyMenuRefresh: jest.fn(),
      notifyEventStatusChanged: jest.fn(),
    } as unknown as GatewayService,
    deployment,
    unused as unknown as TestOrderCleanupService,
    config,
    new EventPhaseService(
      config,
      deployment,
      organizationRepository,
      orderRepository,
    ),
  );
  return { service, saved };
}

const notOnStep = {
  response: {
    code: 'AMOUNT_NOT_ON_STEP',
    params: { field: 'serviceFee', step: 0.05 },
  },
};

describe('EventsService: CHF service fee in 0.05 steps', () => {
  it('CHF: service fee 0.42 is rejected on create and update', async () => {
    const { service, saved } = setup('CHF');
    await expect(
      service.create(
        'org-1',
        {
          name: 'Fest',
          startDate: '2027-06-01T08:00:00Z',
          settings: { shop: { serviceFee: 0.42 } },
        } as never,
        user,
      ),
    ).rejects.toMatchObject(notOnStep);
    await expect(
      service.update(
        'org-1',
        'event-1',
        { settings: { shop: { enabled: true, serviceFee: 0.42 } } } as never,
        user,
      ),
    ).rejects.toMatchObject(notOnStep);
    expect(saved).toEqual([]);
  });

  it('CHF: service fee 0.50 is accepted', async () => {
    const { service, saved } = setup('CHF');
    await service.update(
      'org-1',
      'event-1',
      { settings: { shop: { enabled: true, serviceFee: 0.5 } } } as never,
      user,
    );
    expect(saved).toHaveLength(1);
  });

  it('EUR: service fee 0.42 is fine', async () => {
    const { service, saved } = setup('EUR');
    await service.update(
      'org-1',
      'event-1',
      { settings: { shop: { enabled: true, serviceFee: 0.42 } } } as never,
      user,
    );
    expect(saved).toHaveLength(1);
  });
});
