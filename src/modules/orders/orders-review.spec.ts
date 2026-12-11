import { ForbiddenException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Order } from '../../database/entities/order.entity';
import { OrderEvent } from '../../database/entities/order-event.entity';
import {
  AdminAction,
  AdminAuditLog,
} from '../../database/entities/admin-audit-log.entity';
import { OrganizationRole } from '../../database/entities/user-organization.entity';
import { QueryOrdersDto } from './dto/query-orders.dto';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

/*
 * Zur Pruefung markierte Bestellungen (Design §3: schon belastete Karte mit
 * abweichendem Betrag): filtern, zaehlen und die Pruefung erledigen.
 */
const ORG = 'org-1';
const FLAG = JSON.stringify({ reviewRequired: true });

function filterSql(query: Partial<QueryOrdersDto>) {
  const calls: { sql: string; params?: Record<string, unknown> }[] = [];
  const qb = {
    andWhere: (sql: string, params?: Record<string, unknown>) => {
      calls.push({ sql, params });
      return qb;
    },
  };
  const service = Object.create(OrdersService.prototype) as {
    applyOrderFilters: (qb: unknown, alias: string, q: unknown) => void;
  };
  service.applyOrderFilters(qb, 'ord', query);
  return calls;
}

describe('orders needing review: list filter', () => {
  it('reviewRequired=true keeps flagged orders, false the others, unset all', () => {
    expect(filterSql({ reviewRequired: true })).toEqual([
      {
        sql: 'ord.metadata @> CAST(:reviewRequiredJson AS jsonb)',
        params: { reviewRequiredJson: FLAG },
      },
    ]);
    expect(filterSql({ reviewRequired: false })).toEqual([
      {
        sql: 'NOT (ord.metadata @> CAST(:reviewRequiredJson AS jsonb))',
        params: { reviewRequiredJson: FLAG },
      },
    ]);
    expect(filterSql({})).toEqual([]);
  });

  it('the query string is read as a boolean ("false" is false)', async () => {
    for (const [raw, expected] of [
      ['true', true],
      ['false', false],
    ] as const) {
      const dto = plainToInstance(
        QueryOrdersDto,
        { reviewRequired: raw },
        { enableImplicitConversion: true },
      );
      expect(await validate(dto)).toEqual([]);
      expect(dto.reviewRequired).toBe(expected);
    }
    const bad = plainToInstance(QueryOrdersDto, { reviewRequired: 'yes' });
    expect((await validate(bad)).map((e) => e.property)).toEqual([
      'reviewRequired',
    ]);
  });
});

describe('orders needing review: count in the order stats', () => {
  it('getStats returns the number of flagged orders', async () => {
    const selects: string[] = [];
    const params: Record<string, unknown> = {};
    const qb: Record<string, unknown> = {};
    Object.assign(qb, {
      where: () => qb,
      andWhere: () => qb,
      innerJoin: () => qb,
      select: (sql: string) => (selects.push(sql), qb),
      addSelect: (sql: string) => (selects.push(sql), qb),
      setParameter: (key: string, value: unknown) => {
        params[key] = value;
        return qb;
      },
      getRawOne: jest
        .fn()
        .mockResolvedValueOnce({
          count: '5',
          countedCount: '5',
          revenue: '50',
          pfand: '0',
          reviewRequired: '2',
        })
        .mockResolvedValueOnce({ amount: '0', pfand: '0' }),
    });
    const service = Object.create(OrdersService.prototype) as OrdersService;
    Object.assign(service, {
      orderRepository: { createQueryBuilder: () => qb },
      userOrganizationRepository: {
        findOne: () => Promise.resolve({ role: OrganizationRole.MEMBER }),
      },
    });

    const stats = await service.getStats(
      ORG,
      { id: 'u1' } as never,
      {} as QueryOrdersDto,
    );

    expect(stats).toMatchObject({ count: 5, reviewRequired: 2 });
    expect(selects).toContain(
      'COUNT(CASE WHEN ord.metadata @> CAST(:reviewRequiredJson AS jsonb) THEN ord.id END)',
    );
    expect(params.reviewRequiredJson).toBe(FLAG);
  });
});

describe('POST /organizations/:organizationId/orders/:orderId/review/resolve', () => {
  const MISMATCH = { expected: 4, due: 4.3, charged: 4, batchId: 'b1' };

  function setup(
    options: {
      role?: OrganizationRole;
      ordersPermission?: boolean;
      metadata?: Record<string, unknown>;
      /** Stand unter der Zeilensperre (sonst wie `metadata`). */
      lockedMetadata?: Record<string, unknown>;
    } = {},
  ) {
    const order = {
      id: 'o1',
      organizationId: ORG,
      eventId: 'e1',
      orderNumber: 'B-0001',
      metadata: options.metadata ?? {
        reviewRequired: true,
        totalMismatch: MISMATCH,
      },
    };
    const updates: unknown[][] = [];
    const saved: { entity: unknown; row: Record<string, unknown> }[] = [];
    const lockedReads: unknown[] = [];
    const manager = {
      findOne: (entity: unknown, opts: { lock?: unknown }) => {
        lockedReads.push([entity, opts.lock]);
        return Promise.resolve({
          ...order,
          metadata: options.lockedMetadata ?? order.metadata,
        });
      },
      update: (...args: unknown[]) => {
        updates.push(args);
        return Promise.resolve({ affected: 1 });
      },
      getRepository: (entity: unknown) => ({
        create: (data: Record<string, unknown>) => ({ ...data }),
        save: (row: Record<string, unknown>) => {
          saved.push({ entity, row });
          return Promise.resolve(row);
        },
      }),
    };
    const gateway = { notifyOrderUpdated: jest.fn() };
    const service = Object.create(OrdersService.prototype) as OrdersService;
    Object.assign(service, {
      orderRepository: {
        findOne: () => Promise.resolve(order),
        manager: {
          transaction: (work: (m: typeof manager) => Promise<unknown>) =>
            work(manager),
        },
      },
      userOrganizationRepository: {
        findOne: () =>
          Promise.resolve({
            role: options.role ?? OrganizationRole.ADMIN,
            permissions: { orders: options.ordersPermission ?? false },
          }),
      },
      gatewayService: gateway,
    });
    jest
      .spyOn(service, 'findOne')
      .mockResolvedValue({ id: 'o1', resolved: true } as never);
    const user = {
      id: 'u1',
      firstName: 'Petra',
      lastName: 'Muster',
      email: 'p@example.org',
    } as never;
    return { service, updates, saved, gateway, user, lockedReads };
  }

  it('is POST organizations/:organizationId/orders/:orderId/review/resolve', () => {
    const handler = Object.getOwnPropertyDescriptor(
      OrdersController.prototype,
      'resolveReview',
    )?.value as object;
    expect(Reflect.getMetadata(PATH_METADATA, OrdersController)).toBe(
      'organizations/:organizationId/orders',
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      ':orderId/review/resolve',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.POST,
    );
  });

  it('re-reads the order under a row lock: a mismatch flagged meanwhile is what gets resolved', async () => {
    const NEWER = { expected: 8, due: 8.3, charged: 8, batchId: 'b2' };
    const { service, updates, saved, lockedReads, user } = setup({
      lockedMetadata: {
        reviewRequired: true,
        totalMismatch: NEWER,
        other: 'kept',
      },
    });

    await service.resolveReview(ORG, 'o1', user);

    expect(lockedReads).toEqual([[Order, { mode: 'pessimistic_write' }]]);
    const patch = (updates[0] as { metadata: Record<string, unknown> }[])[2];
    expect(patch.metadata).toMatchObject({
      reviewRequired: false,
      totalMismatch: NEWER,
      other: 'kept',
    });
    expect(saved[0].row).toMatchObject({
      data: { totalMismatch: NEWER, note: null },
    });
  });

  it('resolved meanwhile by someone else (no flag under the lock): nothing written', async () => {
    const { service, updates, saved, gateway, user } = setup({
      lockedMetadata: { reviewRequired: false, totalMismatch: MISMATCH },
    });

    const result = await service.resolveReview(ORG, 'o1', user);

    expect(result).toEqual({ id: 'o1', resolved: true });
    expect(updates).toEqual([]);
    expect(saved).toEqual([]);
    expect(gateway.notifyOrderUpdated).not.toHaveBeenCalled();
  });

  it('clears the flag, keeps the mismatch, records who/when, writes history and audit', async () => {
    const { service, updates, saved, gateway, user } = setup();

    const result = await service.resolveReview(
      ORG,
      'o1',
      user,
      { note: ' Rest bar nachkassiert ' },
      { ipAddress: '10.0.0.1', userAgent: 'Browser' },
    );

    expect(result).toEqual({ id: 'o1', resolved: true });
    expect(updates).toHaveLength(1);
    const [entity, where, patch] = updates[0] as [
      unknown,
      unknown,
      { metadata: Record<string, unknown> },
    ];
    expect(entity).toBe(Order);
    expect(where).toEqual({ id: 'o1', organizationId: ORG });
    expect(patch.metadata).toEqual({
      reviewRequired: false,
      totalMismatch: MISMATCH,
      reviewResolvedAt: expect.any(String) as unknown,
      reviewResolvedBy: 'u1',
      reviewNote: 'Rest bar nachkassiert',
    });
    expect(saved).toEqual([
      {
        entity: OrderEvent,
        row: expect.objectContaining({
          organizationId: ORG,
          orderId: 'o1',
          type: 'review_resolved',
          userId: 'u1',
          actorName: 'Petra Muster',
          data: { totalMismatch: MISMATCH, note: 'Rest bar nachkassiert' },
        }) as unknown,
      },
      {
        entity: AdminAuditLog,
        row: expect.objectContaining({
          adminUserId: 'u1',
          organizationId: ORG,
          action: AdminAction.PAYMENT_REVIEW_RESOLVED,
          resourceType: 'order',
          resourceId: 'o1',
          reason: 'Rest bar nachkassiert',
          ipAddress: '10.0.0.1',
          userAgent: 'Browser',
        }) as unknown,
      },
    ]);
    expect(gateway.notifyOrderUpdated).toHaveBeenCalledWith(ORG, 'e1', 'o1', {
      reviewRequired: false,
    });
  });

  it('members need the orders permission (403), with it they may resolve', async () => {
    const plain = setup({ role: OrganizationRole.MEMBER });
    await expect(
      plain.service.resolveReview(ORG, 'o1', plain.user),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(plain.updates).toHaveLength(0);

    const permitted = setup({
      role: OrganizationRole.MEMBER,
      ordersPermission: true,
    });
    await permitted.service.resolveReview(ORG, 'o1', permitted.user);
    expect(permitted.updates).toHaveLength(1);
  });

  it('an order that is not flagged is left alone', async () => {
    const { service, updates, saved, user } = setup({ metadata: {} });
    await service.resolveReview(ORG, 'o1', user);
    expect(updates).toHaveLength(0);
    expect(saved).toHaveLength(0);
  });
});
