import { BadRequestException, ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { ErrorReasons } from '../../../common/constants/error-codes';
import { User } from '../../../database/entities/user.entity';
import { CountryService } from './country.service';

jest.mock('uuid', () => ({
  v4: () => jest.requireActual<typeof import('crypto')>('crypto').randomUUID(),
}));

const ORG_ID = '7d0c7a52-4f43-4a3e-9f8e-0f2b8f3f1a11';
const user = { id: 'u1', email: 'a@example.com' } as User;
const admin = { id: 'a1', email: 'support@example.com' } as User;

function service(opts: {
  country: string | null;
  settings?: Record<string, unknown>;
  moved?: boolean;
}) {
  const writes: { sql: string; params: unknown[] }[] = [];
  const manager = {
    query: jest.fn((sql: string, params: unknown[]) => {
      if (sql.includes('FOR UPDATE')) {
        return Promise.resolve([
          { country: opts.country, settings: opts.settings ?? {} },
        ]);
      }
      writes.push({ sql, params });
      return Promise.resolve([]);
    }),
    insert: jest.fn(() => Promise.resolve({})),
  };
  const dataSource = {
    transaction: (fn: (m: unknown) => Promise<unknown>) => fn(manager),
  } as unknown as DataSource;
  const organizationsService = {
    findOne: jest.fn(() => Promise.resolve({ id: ORG_ID })),
    checkRole: jest.fn(),
    hasMoneyMovement: jest.fn(() => Promise.resolve(opts.moved === true)),
  };
  const gateway = { notifyOrganizationSettingsUpdated: jest.fn() };
  const svc = new CountryService(
    dataSource,
    organizationsService as never,
    gateway as never,
  );
  return { svc, writes };
}

function reasonOf(error: unknown): string | undefined {
  return (error as BadRequestException).getResponse
    ? ((error as BadRequestException).getResponse() as { reason: string })
        .reason
    : undefined;
}

const writesCurrency = (writes: { sql: string }[], code: string) =>
  writes.some(
    (w) => /currency/.test(w.sql) && JSON.stringify(w).includes(code),
  );

describe('CountryService.setCountryOnce: currency', () => {
  it("setCountryOnce('CH') sets currency CHF when no money movement", async () => {
    const { svc, writes } = service({
      country: null,
      settings: { currency: 'EUR' },
    });
    await svc.setCountryOnce(ORG_ID, 'CH', user);
    expect(writesCurrency(writes, 'CHF')).toBe(true);
  });

  it('is 409 CURRENCY_LOCKED with money movement, country not set', async () => {
    const { svc, writes } = service({
      country: null,
      settings: { currency: 'EUR' },
      moved: true,
    });
    const promise = svc.setCountryOnce(ORG_ID, 'CH', user);
    await expect(promise).rejects.toBeInstanceOf(ConflictException);
    await promise.catch((e) =>
      expect(reasonOf(e)).toBe(ErrorReasons.CURRENCY_LOCKED),
    );
    expect(writes).toHaveLength(0);
  });

  it('keeps going when the currency already matches, even with money movement', async () => {
    const { svc } = service({
      country: null,
      settings: { currency: 'EUR' },
      moved: true,
    });
    await expect(svc.setCountryOnce(ORG_ID, 'DE', user)).resolves.toEqual({
      country: 'DE',
    });
  });
});

describe('CountryService.adminSetCountry: currency', () => {
  it('is refused when the current currency does not match the new country', async () => {
    const { svc, writes } = service({
      country: 'DE',
      settings: { currency: 'EUR' },
    });
    const promise = svc.adminSetCountry(
      ORG_ID,
      'CH',
      'Umzug des Vereins',
      admin,
    );
    await expect(promise).rejects.toBeInstanceOf(BadRequestException);
    await promise.catch((e) =>
      expect(reasonOf(e)).toBe(ErrorReasons.CURRENCY_NOT_ALLOWED),
    );
    expect(writes).toHaveLength(0);
  });

  it('succeeds when the call carries the matching currency', async () => {
    const { svc, writes } = service({
      country: 'DE',
      settings: { currency: 'EUR' },
    });
    await svc.adminSetCountry(
      ORG_ID,
      'CH',
      'Umzug des Vereins',
      admin,
      {},
      'CHF',
    );
    expect(writesCurrency(writes, 'CHF')).toBe(true);
  });

  it('rejects a carried currency that does not match the new country', async () => {
    const { svc } = service({ country: 'DE', settings: { currency: 'EUR' } });
    await expect(
      svc.adminSetCountry(ORG_ID, 'AT', 'Umzug des Vereins', admin, {}, 'CHF'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('passes without a currency when it already matches (DE to AT)', async () => {
    const { svc } = service({ country: 'DE', settings: { currency: 'EUR' } });
    await expect(
      svc.adminSetCountry(ORG_ID, 'AT', 'Umzug des Vereins', admin),
    ).resolves.toEqual({ country: 'AT' });
  });

  it('skips the check while a super-admin currency override is set', async () => {
    const { svc } = service({
      country: 'DE',
      settings: { currency: 'CHF', currencyOverride: true },
    });
    await expect(
      svc.adminSetCountry(ORG_ID, 'AT', 'Umzug des Vereins', admin),
    ).resolves.toEqual({ country: 'AT' });
  });
});
