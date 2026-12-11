import type { Repository } from 'typeorm';

import {
  type DiscountVoucher,
  DiscountVoucherType,
} from '../../database/entities/discount-voucher.entity';
import { Organization } from '../../database/entities/organization.entity';
import {
  OrganizationRole,
  type UserOrganization,
} from '../../database/entities/user-organization.entity';
import type { User } from '../../database/entities/user.entity';
import { DiscountVouchersService } from './discount-vouchers.service';

/* CHF: feste Rabatt-Bons in 0.05-Schritten (Design §3). */
describe('DiscountVouchersService: CHF amounts in 0.05 steps', () => {
  const user = { id: 'user-1' } as User;

  function setup(currency: 'CHF' | 'EUR') {
    const saved: Partial<DiscountVoucher>[] = [];
    const repository = {
      create: jest.fn((v: Partial<DiscountVoucher>) => ({ ...v })),
      save: jest.fn((v: Partial<DiscountVoucher>) => {
        saved.push({ ...v });
        return Promise.resolve(v);
      }),
      findOne: jest.fn(() =>
        Promise.resolve({
          id: 'dv-1',
          organizationId: 'org-1',
          name: 'Künstler',
          type: DiscountVoucherType.FIXED,
          amount: 3,
        }),
      ),
      manager: {
        findOne: jest.fn((entity: unknown) =>
          Promise.resolve(
            entity === Organization
              ? { id: 'org-1', settings: { currency } }
              : null,
          ),
        ),
      },
    } as unknown as Repository<DiscountVoucher>;
    const service = new DiscountVouchersService(repository, {
      findOne: jest.fn(() =>
        Promise.resolve({ role: OrganizationRole.ADMIN, permissions: {} }),
      ),
    } as unknown as Repository<UserOrganization>);
    return { service, saved };
  }

  const notOnStep = {
    response: {
      code: 'AMOUNT_NOT_ON_STEP',
      params: { field: 'amount', step: 0.05 },
    },
  };

  it('CHF: fixed voucher 3.03 is rejected with 400 on create and update', async () => {
    const { service, saved } = setup('CHF');
    await expect(
      service.create(
        'org-1',
        { name: 'Künstler', type: DiscountVoucherType.FIXED, amount: 3.03 },
        user,
      ),
    ).rejects.toMatchObject({ status: 400, ...notOnStep });
    await expect(
      service.update('org-1', 'dv-1', { amount: 3.03 }, user),
    ).rejects.toMatchObject(notOnStep);
    expect(saved).toEqual([]);
    await service.create(
      'org-1',
      { name: 'Künstler', type: DiscountVoucherType.FIXED, amount: 3.05 },
      user,
    );
    expect(saved).toHaveLength(1);
  });

  it('CHF: manual vouchers and updates without amount are not checked', async () => {
    const { service, saved } = setup('CHF');
    await service.create(
      'org-1',
      { name: 'Freiessen', type: DiscountVoucherType.MANUAL, amount: 3.03 },
      user,
    );
    await service.update('org-1', 'dv-1', { name: 'Künstlerin' }, user);
    expect(saved).toHaveLength(2);
  });

  it('EUR: fixed voucher 3.03 is fine', async () => {
    const { service, saved } = setup('EUR');
    await service.create(
      'org-1',
      { name: 'Künstler', type: DiscountVoucherType.FIXED, amount: 3.03 },
      user,
    );
    expect(saved).toHaveLength(1);
  });
});
