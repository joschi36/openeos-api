import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EntityManager, Repository } from 'typeorm';
import { CronLockService } from '../../../common/redis/cron-lock.service';
import { Event, EventStatus } from '../../../database/entities/event.entity';
import { User } from '../../../database/entities';
import { GatewayService } from '../../gateway/gateway.service';
import { OrganizationsService } from '../../organizations/organizations.service';
import { PinCredentialsService } from '../../waiters/pin-credentials.service';
import { seededTaxRatesService } from '../../tax-rates/testing/seeded-tax-rates';
import { EventPhaseService } from '../event-phase.service';
import { TestOrderCleanupService } from '../test-order-cleanup.service';
import { DemoEventService } from './demo-event.service';

const ORG = '00000000-0000-4000-8000-000000000001';
const user = { id: 'user-1', preferences: {} } as unknown as User;

function demo(overrides: Partial<Event> = {}): Event {
  return {
    id: '00000000-0000-4000-8000-0000000000d1',
    organizationId: ORG,
    name: 'Sommerfest Musterverein',
    status: EventStatus.TEST,
    isDemo: true,
    settings: {},
    createdAt: new Date('2026-11-01T10:00:00Z'),
    ...overrides,
  } as Event;
}

function build(
  options: {
    existing?: Event | null;
    expired?: Event[];
    active?: Event[];
    phase?: string;
    retentionDays?: number;
  } = {},
) {
  const managerRepo = {
    findOne: jest.fn().mockResolvedValue(options.existing ?? null),
    findOneOrFail: jest.fn(),
    count: jest.fn().mockResolvedValue(0),
  };
  const manager = {
    query: jest
      .fn()
      .mockResolvedValue([
        { categories: '5', products: '17', orders: '30', shifts: '9' },
      ]),
    getRepository: jest.fn(() => managerRepo),
  } as unknown as EntityManager & { query: jest.Mock };
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(options.expired ?? []),
  };
  const eventRepository = {
    findOne: jest.fn().mockResolvedValue(options.existing ?? null),
    find: jest.fn().mockResolvedValue(options.active ?? []),
    createQueryBuilder: jest.fn(() => qb),
    manager: {
      transaction: jest.fn((work: (m: EntityManager) => Promise<unknown>) =>
        work(manager),
      ),
    },
  } as unknown as Repository<Event>;
  const organizations = {
    checkPermission: jest.fn().mockResolvedValue({}),
  } as unknown as OrganizationsService & { checkPermission: jest.Mock };
  const cleanup = {
    purge: jest.fn().mockResolvedValue({
      organizationId: ORG,
      eventId: 'e',
      deletedOrderIds: ['o1'],
      deletedPfandReturns: 0,
      restockedProducts: [],
    }),
    notify: jest.fn(),
  } as unknown as TestOrderCleanupService & { purge: jest.Mock };
  const gateway = {
    notifyEventStatusChanged: jest.fn(),
    notifyWaiterUpdated: jest.fn(),
    notifyTablesUpdated: jest.fn(),
  } as unknown as GatewayService;
  const config = {
    get: jest.fn((key: string, fallback: unknown) =>
      key === 'demoEvents.retentionDays'
        ? (options.retentionDays ?? fallback)
        : fallback,
    ),
  } as unknown as ConfigService;
  const cronLock = {
    runExclusive: jest.fn((_name: string, job: () => Promise<void>) => job()),
  } as unknown as CronLockService & { runExclusive: jest.Mock };
  const phase = {
    resolve: jest.fn().mockResolvedValue({ phase: options.phase ?? 'active' }),
  } as unknown as EventPhaseService;
  const service = new DemoEventService(
    eventRepository,
    organizations,
    {} as PinCredentialsService,
    cleanup,
    config,
    gateway,
    seededTaxRatesService(),
    cronLock,
    phase,
  );
  return {
    service,
    manager,
    organizations,
    cleanup,
    cronLock,
    qb,
    eventRepository,
  };
}

describe('DemoEventService', () => {
  it('returns the existing demo instead of creating a second one', async () => {
    const existing = demo();
    const { service, manager, organizations } = build({ existing });

    const result = await service.create(ORG, user);

    expect(organizations.checkPermission).toHaveBeenCalledWith(
      ORG,
      user,
      'events',
    );
    expect(result.created).toBe(false);
    expect(result.event).toBe(existing);
    expect(result.waiters).toEqual([]);
    expect(result.started).toBe(true);
    // Die Organisation wird gesperrt, bevor nach der Demo gesucht wird.
    expect((manager.query.mock.calls[0] as [string])[0]).toContain(
      'FOR UPDATE',
    );
  });

  it('checks the events permission before reading the demo', async () => {
    const { service, organizations } = build();
    organizations.checkPermission.mockRejectedValueOnce(
      new ForbiddenException(),
    );
    await expect(service.find(ORG, user)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('answers 404 when there is no demo to delete', async () => {
    const { service } = build();
    await expect(service.remove(ORG, user)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('refuses to hard-delete a regular event', async () => {
    const { service, cleanup } = build();
    await expect(
      service.removeEvent(demo({ isDemo: false })),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(cleanup.purge).not.toHaveBeenCalled();
  });

  it('hard-deletes the demo with its test orders, but never with real orders', async () => {
    const { service, manager, cleanup } = build();
    manager.query.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('NOT is_test') ? [{ n: '0' }] : []),
    );

    await service.removeEvent(demo());

    expect(cleanup.purge).toHaveBeenCalled();
    const sql = (manager.query.mock.calls as [string][]).map((c) => c[0]);
    expect(sql.some((s) => s.includes('DELETE FROM events'))).toBe(true);
    expect(sql.find((s) => s.includes('DELETE FROM events'))).toContain(
      'is_demo',
    );

    manager.query.mockImplementation((s: string) =>
      Promise.resolve(s.includes('NOT is_test') ? [{ n: '3' }] : []),
    );
    cleanup.purge.mockClear();
    await expect(service.removeEvent(demo())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(cleanup.purge).not.toHaveBeenCalled();
  });

  it('deletes demos older than the retention period under the cron lock and keeps going after a failure', async () => {
    const a = demo({ id: 'a' });
    const b = demo({ id: 'b' });
    const { service, cronLock, qb } = build({
      expired: [a, b],
      retentionDays: 30,
    });
    const remove = jest
      .spyOn(service, 'removeEvent')
      .mockRejectedValueOnce(new Error('locked'))
      .mockResolvedValueOnce(undefined);

    const now = new Date('2026-12-02T03:50:00Z');
    await expect(service.purgeExpired(now)).resolves.toBe(1);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(qb.where).toHaveBeenCalledWith('event.isDemo = true');
    expect(qb.andWhere).toHaveBeenCalledWith('event.createdAt < :cutoff', {
      cutoff: new Date('2026-11-02T03:50:00Z'),
    });

    remove.mockResolvedValue(undefined);
    await service.job();
    expect(cronLock.runExclusive).toHaveBeenCalledWith(
      'demo-event-cleanup',
      expect.any(Function),
    );
  });

  it('does not start while a real event is selling', async () => {
    const real = demo({
      id: 'real',
      isDemo: false,
      name: 'Echtes Fest',
      status: EventStatus.ACTIVE,
    });
    const { service } = build({ active: [real], phase: 'active' });
    await expect(
      service.assertNoRealSalesRunning(ORG, 'demo'),
    ).rejects.toMatchObject({
      response: { reason: 'DEMO_EVENT_REAL_SALES_RUNNING' },
    });

    const planned = build({ active: [real], phase: 'planned' });
    await expect(
      planned.service.assertNoRealSalesRunning(ORG, 'demo'),
    ).resolves.toBeUndefined();
  });
});
