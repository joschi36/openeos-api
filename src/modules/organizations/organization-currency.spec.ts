/* expect.objectContaining() liefert any */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { ErrorReasons } from '../../common/constants/error-codes';
import { AdminAction } from '../../database/entities/admin-audit-log.entity';
import { Organization } from '../../database/entities/organization.entity';
import { User } from '../../database/entities/user.entity';
import { AdminService } from '../admin/admin.service';
import { OrganizationsService } from './organizations.service';

jest.mock('uuid', () => ({
  v4: () => jest.requireActual<typeof import('crypto')>('crypto').randomUUID(),
}));

const ORG_ID = '7d0c7a52-4f43-4a3e-9f8e-0f2b8f3f1a11';
const user = { id: 'user-1', email: 'a@example.com' } as User;

function reasonOf(error: unknown): string | undefined {
  return (error as BadRequestException).getResponse
    ? ((error as BadRequestException).getResponse() as { reason: string })
        .reason
    : undefined;
}

function orgService(opts: { moved?: boolean } = {}) {
  const queries: string[] = [];
  const queryRunner = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    manager: {
      save: jest.fn((e: unknown) => Promise.resolve(e)),
      query: jest.fn(() => Promise.resolve([])),
      insert: jest.fn(() => Promise.resolve({})),
    },
  };
  const dataSource = {
    createQueryRunner: () => queryRunner,
    query: jest.fn((sql: string) => {
      queries.push(sql);
      return Promise.resolve([{ moved: opts.moved === true }]);
    }),
  } as unknown as DataSource;
  const organizationRepository = {
    create: jest.fn((e: object) => ({ id: ORG_ID, ...e })),
    save: jest.fn((e: unknown) => Promise.resolve(e)),
  };
  const userOrganizationRepository = { create: jest.fn((e: object) => e) };
  const limits = { assertCanJoinOrganization: jest.fn() };
  const service = new OrganizationsService(
    organizationRepository as never,
    {} as never,
    userOrganizationRepository as never,
    {} as never,
    dataSource,
    {} as never,
    {} as never,
    {} as never,
    { isSelfHosted: false } as never,
    limits as never,
  );
  const internals = service as unknown as Record<string, jest.Mock>;
  internals.assertAdditionalOrganizationAllowed = jest.fn();
  internals.generateSlug = jest.fn(() => Promise.resolve('slug'));
  internals.generateSupportPin = jest.fn(() => '1234');
  internals.notifyAdminOfOrganizationCreated = jest.fn();
  return { service, organizationRepository, queries, internals };
}

describe('OrganizationsService.create: currency', () => {
  it('defaults settings.currency to CHF for country CH', async () => {
    const { service, organizationRepository } = orgService();
    await service.create({ name: 'Verein', country: 'CH' }, user);
    const arg = organizationRepository.create.mock.calls[0][0] as {
      settings: { currency: string };
    };
    expect(arg.settings.currency).toBe('CHF');
  });

  it('defaults settings.currency to EUR for country DE', async () => {
    const { service, organizationRepository } = orgService();
    await service.create({ name: 'Verein', country: 'DE' }, user);
    const arg = organizationRepository.create.mock.calls[0][0] as {
      settings: { currency: string };
    };
    expect(arg.settings.currency).toBe('EUR');
  });

  it('drops a client-supplied currencyOverride', async () => {
    const { service, organizationRepository } = orgService();
    await service.create(
      { name: 'Verein', country: 'DE', settings: { currencyOverride: true } },
      user,
    );
    const arg = organizationRepository.create.mock.calls[0][0] as {
      settings: { currencyOverride?: boolean };
    };
    expect(arg.settings.currencyOverride).toBeUndefined();
  });

  it('rejects currency CHF for country DE with 400 CURRENCY_NOT_ALLOWED', async () => {
    const { service } = orgService();
    const promise = service.create(
      { name: 'Verein', country: 'DE', settings: { currency: 'CHF' } },
      user,
    );
    await expect(promise).rejects.toBeInstanceOf(BadRequestException);
    await promise.catch((e) =>
      expect(reasonOf(e)).toBe(ErrorReasons.CURRENCY_NOT_ALLOWED),
    );
  });
});

describe('OrganizationsService.hasMoneyMovement', () => {
  it('ignores test payments and test rows in the query', async () => {
    const { service, queries } = orgService({ moved: false });
    await expect(service.hasMoneyMovement(ORG_ID)).resolves.toBe(false);
    expect(queries[0]).toContain("NOT IN ('test_cash', 'test_card')");
    expect(queries[0]).toContain('token_transactions');
    expect(queries[0]).toContain('pfand_returns');
    expect(queries[0]).toContain('cashbook_entries');
  });

  it('is true when money moved', async () => {
    const { service } = orgService({ moved: true });
    await expect(service.hasMoneyMovement(ORG_ID)).resolves.toBe(true);
  });
});

describe('OrganizationsService.update: currency rules', () => {
  function updatable(opts: {
    moved: boolean;
    country?: string;
    currency?: string;
  }) {
    const ctx = orgService({ moved: opts.moved });
    const organization = {
      id: ORG_ID,
      name: 'Verein',
      country: opts.country ?? 'CH',
      settings: {
        currency: opts.currency ?? 'EUR',
        timezone: 'x',
        locale: 'de',
      },
    } as unknown as Organization;
    ctx.internals.findOne = jest.fn(() => Promise.resolve(organization));
    ctx.internals.checkRole = jest.fn();
    ctx.internals.assertVatStatusChangeAllowed = jest.fn();
    ctx.internals.assertOrderFlowReferences = jest.fn();
    return { ...ctx, organization };
  }

  it('org admin cannot set CHF for a DE organization (400 CURRENCY_NOT_ALLOWED)', async () => {
    const { service } = updatable({ moved: false, country: 'DE' });
    const promise = service.update(
      ORG_ID,
      { settings: { currency: 'CHF' } } as never,
      user,
    );
    await expect(promise).rejects.toBeInstanceOf(BadRequestException);
    await promise.catch((e) =>
      expect(reasonOf(e)).toBe(ErrorReasons.CURRENCY_NOT_ALLOWED),
    );
  });

  it('org admin cannot change currency after money movement (409 CURRENCY_LOCKED)', async () => {
    const { service, organizationRepository } = updatable({ moved: true });
    const promise = service.update(
      ORG_ID,
      { settings: { currency: 'CHF' } } as never,
      user,
    );
    await expect(promise).rejects.toBeInstanceOf(ConflictException);
    await promise.catch((e) =>
      expect(reasonOf(e)).toBe(ErrorReasons.CURRENCY_LOCKED),
    );
    expect(organizationRepository.save).not.toHaveBeenCalled();
  });

  it('allows the change when only test payments exist', async () => {
    const { service, organizationRepository } = updatable({ moved: false });
    await service.update(
      ORG_ID,
      { settings: { currency: 'CHF' } } as never,
      user,
    );
    expect(organizationRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({ currency: 'CHF' }),
      }),
    );
  });

  it('does not consult money movement when the currency is unchanged', async () => {
    const { service, queries } = updatable({ moved: true, currency: 'CHF' });
    await service.update(
      ORG_ID,
      { settings: { currency: 'CHF', timezone: 'Europe/Zurich' } } as never,
      user,
    );
    expect(queries).toHaveLength(0);
  });
});

describe('AdminService.setOrganizationCurrency (super-admin override)', () => {
  function adminService(
    opts: {
      country?: string | null;
      settings?: Record<string, unknown>;
      moved?: boolean;
    } = {},
  ) {
    const organization = {
      id: ORG_ID,
      country: opts.country === undefined ? 'LI' : opts.country,
      settings: opts.settings ?? { currency: 'EUR' },
    } as unknown as Organization;
    const query = jest.fn((sql: string) =>
      Promise.resolve(
        sql.includes('AS moved') ? [{ moved: opts.moved === true }] : [],
      ),
    );
    const organizationRepository = {
      findOne: jest.fn(() => Promise.resolve(organization)),
      save: jest.fn((e: unknown) => Promise.resolve(e)),
      manager: { query },
    };
    const auditLogRepository = {
      create: jest.fn((e: object) => e),
      save: jest.fn((e: unknown) => Promise.resolve(e)),
    };
    const gateway = { notifyOrganizationSettingsUpdated: jest.fn() };
    const service = new AdminService(
      organizationRepository as never,
      {} as never,
      {} as never,
      {} as never,
      auditLogRepository as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      gateway as never,
      {} as never,
    );
    return { service, organizationRepository, auditLogRepository, query };
  }

  const set = (
    service: AdminService,
    dto: { currency: string; confirmMoneyMoved?: boolean },
  ) =>
    service.setOrganizationCurrency(
      ORG_ID,
      { reason: 'Antrag per E-Mail', ...dto },
      'admin-1',
      '203.0.113.1',
      'jest',
    );

  it('sets a registry currency off the country (Liechtenstein: CHF), flags the override and writes an admin audit log entry', async () => {
    const { service, organizationRepository, auditLogRepository } =
      adminService();
    await service.setOrganizationCurrency(
      ORG_ID,
      { currency: 'CHF', reason: 'Verein mit Konto in der Schweiz' },
      'admin-1',
      '203.0.113.1',
      'jest',
    );
    expect(organizationRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({
          currency: 'CHF',
          currencyOverride: true,
        }),
      }),
    );
    expect(auditLogRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        adminUserId: 'admin-1',
        organizationId: ORG_ID,
        action: AdminAction.ORGANIZATION_CURRENCY_OVERRIDE,
        reason: 'Verein mit Konto in der Schweiz',
        details: expect.objectContaining({
          before: { currency: 'EUR' },
          after: { currency: 'CHF' },
          currencyOverride: { before: false, after: true },
          moneyMoved: false,
        }),
      }),
    );
    expect(AdminAction.ORGANIZATION_CURRENCY_OVERRIDE).toBe(
      'organization_currency_override',
    );
  });

  it('rejects any currency but EUR for a German organization (400 CURRENCY_NOT_ALLOWED)', async () => {
    for (const country of ['DE', 'de', null]) {
      const { service, organizationRepository, auditLogRepository } =
        adminService({ country });
      const error: unknown = await set(service, { currency: 'CHF' }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(BadRequestException);
      expect(reasonOf(error)).toBe(ErrorReasons.CURRENCY_NOT_ALLOWED);
      expect(organizationRepository.save).not.toHaveBeenCalled();
      expect(auditLogRepository.save).not.toHaveBeenCalled();
    }
  });

  it('German organization: EUR stays possible and clears a stale override', async () => {
    const { service, organizationRepository } = adminService({
      country: 'DE',
      settings: { currency: 'EUR', currencyOverride: true, vatExempt: false },
    });
    await set(service, { currency: 'EUR' });
    const saved = organizationRepository.save.mock.calls[0][0] as Organization;
    expect(saved.settings).toEqual({ currency: 'EUR', vatExempt: false });
  });

  it('after money movement: 409 CURRENCY_LOCKED without confirmMoneyMoved, nothing written', async () => {
    const { service, organizationRepository, auditLogRepository, query } =
      adminService({ moved: true });
    const error: unknown = await set(service, { currency: 'CHF' }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConflictException);
    expect(reasonOf(error)).toBe(ErrorReasons.CURRENCY_LOCKED);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('AS moved'), [
      ORG_ID,
    ]);
    expect(organizationRepository.save).not.toHaveBeenCalled();
    expect(auditLogRepository.save).not.toHaveBeenCalled();
  });

  it('after money movement: with confirmMoneyMoved the change is made and the confirmation logged', async () => {
    const { service, organizationRepository, auditLogRepository } =
      adminService({ moved: true });
    await set(service, { currency: 'CHF', confirmMoneyMoved: true });
    expect(organizationRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({ currency: 'CHF' }),
      }),
    );
    expect(auditLogRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({
          moneyMoved: true,
          confirmMoneyMoved: true,
        }),
      }),
    );
  });

  it('the country default clears the override flag', async () => {
    const { service, organizationRepository, auditLogRepository } =
      adminService({
        country: 'CH',
        settings: { currency: 'EUR', currencyOverride: true },
      });
    await set(service, { currency: 'CHF' });
    const saved = organizationRepository.save.mock.calls[0][0] as Organization;
    expect(saved.settings).toEqual({ currency: 'CHF' });
    expect(auditLogRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({
          currencyOverride: { before: true, after: false },
        }),
      }),
    );
  });

  it('does not look at money movement when the currency stays the same', async () => {
    const { service, query } = adminService({
      settings: { currency: 'CHF' },
      moved: true,
    });
    await expect(set(service, { currency: 'CHF' })).resolves.toBeDefined();
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects codes outside the registry', async () => {
    const { service, organizationRepository } = adminService();
    await expect(
      service.setOrganizationCurrency(
        ORG_ID,
        { currency: 'USD', reason: 'x' },
        'admin-1',
        '203.0.113.1',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(organizationRepository.save).not.toHaveBeenCalled();
  });
});
