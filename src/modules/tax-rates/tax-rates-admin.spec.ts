import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';

import { AdminAuditLog } from '../../database/entities/admin-audit-log.entity';
import type { TaxRate } from '../../database/entities/tax-rate.entity';
import type { User } from '../../database/entities';
import { TaxRatesAdminService } from './tax-rates-admin.service';

const NOW = new Date('2026-12-05T10:00:00Z');
const admin = { id: 'admin-1' } as User;
const client = { ipAddress: '1.2.3.4' };

const row = (over: Partial<TaxRate>) =>
  ({
    id: 'r1',
    country: 'CH',
    rate: 8.1,
    labelKey: 'standard',
    validFrom: '2024-01-01',
    validTo: null,
    ...over,
  }) as TaxRate;

const create = (over: Record<string, unknown>) => ({
  country: 'CH',
  rate: 8.5,
  labelKey: 'standard' as const,
  validFrom: '2030-01-01',
  ...over,
});

/** Wie `invalidWhereValuesBehavior` der Anwendung: rohes null/undefined wirft. */
function noNull(where: Record<string, unknown>) {
  for (const [k, v] of Object.entries(where)) {
    if (v === null || v === undefined) {
      throw new Error(
        `Null value encountered in property '${k}' of a where condition`,
      );
    }
  }
}

function setup(rows: TaxRate[]) {
  const audit: Record<string, unknown>[] = [];
  const manager = {
    find: jest.fn(
      (_e: unknown, { where }: { where: Record<string, unknown> }) => {
        noNull(where);
        return Promise.resolve(
          rows
            .filter((r) =>
              Object.entries(where).every(([k, v]) => r[k as 'id'] === v),
            )
            .sort((x, y) => x.validFrom.localeCompare(y.validFrom)),
        );
      },
    ),
    findOne: jest.fn(
      (_e: unknown, { where }: { where: Record<string, unknown> }) => {
        noNull(where);
        return Promise.resolve(
          rows.find((r) =>
            Object.entries(where).every(([k, v]) => r[k as 'id'] === v),
          ) ?? null,
        );
      },
    ),
    update: jest.fn((_e: unknown, id: string, patch: Partial<TaxRate>) => {
      Object.assign(rows.find((r) => r.id === id)!, patch);
      return Promise.resolve({ affected: 1 });
    }),
    save: jest.fn((_e: unknown, entity: Partial<TaxRate>) => {
      const saved = { id: 'new', ...entity } as TaxRate;
      rows.push(saved);
      return Promise.resolve(saved);
    }),
    insert: jest.fn((entity: unknown, value: Record<string, unknown>) => {
      if (entity === AdminAuditLog) audit.push(value);
      return Promise.resolve();
    }),
  };
  const dataSource = {
    transaction: (cb: (m: typeof manager) => Promise<unknown>) => cb(manager),
    getRepository: () => ({
      find: () => Promise.resolve(rows),
    }),
  } as unknown as DataSource;
  return { rows, audit, service: new TaxRatesAdminService(dataSource) };
}

describe('TaxRatesAdminService', () => {
  beforeAll(() => {
    jest.useFakeTimers().setSystemTime(NOW);
  });
  afterAll(() => jest.useRealTimers());

  it('creates CH standard 8.5 from 2030-01-01 and closes the open 8.1 row', async () => {
    const { service, rows, audit } = setup([row({})]);
    const created = await service.create(
      create({ replacesId: 'r1' }),
      admin,
      client,
    );
    expect(rows[0].validTo).toBe('2030-01-01');
    expect(rows[1].replacesId).toBe('r1');
    expect(created).toMatchObject({ rate: 8.5, validFrom: '2030-01-01' });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'tax_rate_created',
      adminUserId: 'admin-1',
      resourceType: 'tax_rate',
    });
  });

  it('rejects a validFrom in the past', async () => {
    const { service, rows } = setup([row({})]);
    await expect(
      service.create(
        create({ validFrom: '2026-12-04', replacesId: 'r1' }),
        admin,
        client,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(rows[0].validTo).toBeNull();
  });

  it('rejects unknown label key and country', async () => {
    const { service } = setup([]);
    await expect(
      service.create(create({ labelKey: 'bogus' }), admin, client),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.create(create({ country: 'XX' }), admin, client),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a successor starting before the open row', async () => {
    const { service } = setup([row({ validFrom: '2031-01-01' })]);
    await expect(
      service.create(create({ replacesId: 'r1' }), admin, client),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects overlap with an already closed latest row (CH special 3.8)', async () => {
    const { service } = setup([
      row({ id: 's', rate: 3.8, labelKey: 'special', validTo: '2028-01-01' }),
    ]);
    await expect(
      service.create(
        create({
          labelKey: 'special',
          rate: 3.5,
          validFrom: '2027-06-01',
          replacesNone: true,
        }),
        admin,
        client,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('allows a gap after an already closed latest row', async () => {
    const { service, rows } = setup([
      row({ id: 's', rate: 3.8, labelKey: 'special', validTo: '2028-01-01' }),
    ]);
    const created = await service.create(
      create({
        labelKey: 'special',
        rate: 3.5,
        validFrom: '2029-01-01',
        replacesId: 's',
      }),
      admin,
      client,
    );
    expect(created.validFrom).toBe('2029-01-01');
    expect(rows[0].validTo).toBe('2028-01-01');
    expect(rows[1].replacesId).toBe('s');
  });

  describe('explicit choice (BE/SE)', () => {
    const se = (over: Partial<TaxRate>) =>
      row({ country: 'SE', labelKey: 'reduced', ...over });
    const seRows = () => [
      se({ id: 'se12', rate: 12 }),
      se({
        id: 'se6',
        rate: 6,
        validFrom: '2026-04-01',
        validTo: '2028-01-01',
      }),
    ];
    const seCreate = (over: Record<string, unknown>) =>
      create({
        country: 'SE',
        labelKey: 'reduced',
        rate: 6,
        validFrom: '2028-01-01',
        ...over,
      });

    it('SE extension with replacesNone closes nothing', async () => {
      const { service, rows, audit } = setup(seRows());
      const created = await service.create(
        seCreate({ replacesNone: true }),
        admin,
        client,
      );
      expect(rows[0].validTo).toBeNull();
      expect(rows[1].validTo).toBe('2028-01-01');
      expect(created.replacesId).toBeNull();
      expect(audit[0]).toMatchObject({ details: { closed: null } });
    });

    it('SE replacement with replacesId closes exactly that row', async () => {
      const { service, rows } = setup(seRows());
      const created = await service.create(
        seCreate({ rate: 13, replacesId: 'se12' }),
        admin,
        client,
      );
      expect(rows[0].validTo).toBe('2028-01-01');
      expect(rows[1].validTo).toBe('2028-01-01');
      expect(created.replacesId).toBe('se12');
    });

    it('BE with two open reduced rows: choice required, replacesId picks one', async () => {
      const be = (over: Partial<TaxRate>) =>
        row({ country: 'BE', labelKey: 'reduced', ...over });
      const { service, rows } = setup([
        be({ id: 'be12', rate: 12 }),
        be({ id: 'be6', rate: 6 }),
      ]);
      const input = create({ country: 'BE', labelKey: 'reduced', rate: 7 });
      await expect(service.create(input, admin, client)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await service.create({ ...input, replacesId: 'be6' }, admin, client);
      expect(rows.map((r) => r.validTo)).toEqual([null, '2030-01-01', null]);
    });

    it('rejects a missing choice with TAX_RATE_INVALID and changes nothing', async () => {
      const { service, rows } = setup(seRows());
      await expect(
        service.create(seCreate({}), admin, client),
      ).rejects.toMatchObject({
        response: { reason: 'TAX_RATE_INVALID' },
      });
      expect(rows).toHaveLength(2);
      expect(rows[0].validTo).toBeNull();
    });

    it('rejects both choices, an unknown replacesId and a second successor', async () => {
      const { service } = setup(seRows());
      await expect(
        service.create(
          seCreate({ replacesId: 'se12', replacesNone: true }),
          admin,
          client,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.create(seCreate({ replacesId: 'nope' }), admin, client),
      ).rejects.toBeInstanceOf(BadRequestException);
      await service.create(seCreate({ replacesId: 'se12' }), admin, client);
      await expect(
        service.create(
          seCreate({ rate: 14, validFrom: '2029-01-01', replacesId: 'se12' }),
          admin,
          client,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('needs no choice when the country and label have no rate yet', async () => {
      const { service, rows } = setup([]);
      await service.create(seCreate({}), admin, client);
      expect(rows).toHaveLength(1);
    });
  });

  it('closes a rate and audits it', async () => {
    const { service, rows, audit } = setup([row({})]);
    await service.close('r1', { validTo: '2030-01-01' }, admin, client);
    expect(rows[0].validTo).toBe('2030-01-01');
    expect(audit[0]).toMatchObject({ action: 'tax_rate_closed' });
  });

  it('refuses to close unknown, already closed or past', async () => {
    const { service } = setup([
      row({ id: 'c', validTo: '2029-01-01' }),
      row({}),
    ]);
    await expect(
      service.close('nope', { validTo: '2030-01-01' }, admin, client),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.close('c', { validTo: '2030-01-01' }, admin, client),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.close('r1', { validTo: '2026-12-01' }, admin, client),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
