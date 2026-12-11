import type { Repository } from 'typeorm';

import { Organization } from '../../database/entities/organization.entity';
import type { TokenType } from '../../database/entities/token-type.entity';
import {
  OrganizationRole,
  type UserOrganization,
} from '../../database/entities/user-organization.entity';
import type { User } from '../../database/entities/user.entity';
import { TokenTypesService } from './token-types.service';

/*
 * CHF: Nennwert der Wertmarken in 0.05-Schritten (Design §3). Markenverkauf
 * ist keine Bestellung und wird nicht gerundet — nur diese Pruefung haelt
 * ihn auf dem Schritt.
 */
describe('TokenTypesService: CHF unit value in 0.05 steps', () => {
  const user = { id: 'user-1' } as User;

  function setup(currency: 'CHF' | 'EUR') {
    const saved: Partial<TokenType>[] = [];
    const existing: Partial<TokenType> = {
      id: 'tt-1',
      organizationId: 'org-1',
      name: 'Getränk',
      value: 3,
      kind: 'multi_purpose',
      vatRate: null,
      eventId: null,
      allowedCategoryIds: [],
      allowedProductIds: [],
    };
    const repository = {
      create: jest.fn((v: Partial<TokenType>) => ({ ...v })),
      save: jest.fn((v: Partial<TokenType>) => {
        saved.push({ ...v });
        return Promise.resolve(v);
      }),
      findOne: jest.fn(() => Promise.resolve({ ...existing })),
      manager: {
        findOne: jest.fn((entity: unknown) =>
          Promise.resolve(
            entity === Organization
              ? {
                  id: 'org-1',
                  country: currency === 'CHF' ? 'CH' : 'DE',
                  settings: { currency },
                }
              : null,
          ),
        ),
        // usedTypeIds: noch nichts gebucht
        query: jest.fn(() => Promise.resolve([])),
      },
    } as unknown as Repository<TokenType>;
    const service = new TokenTypesService(repository, {
      findOne: jest.fn(() =>
        Promise.resolve({ role: OrganizationRole.ADMIN, permissions: {} }),
      ),
    } as unknown as Repository<UserOrganization>);
    return { service, saved };
  }

  const notOnStep = {
    response: {
      code: 'AMOUNT_NOT_ON_STEP',
      message: '«value» muss ein Vielfaches von CHF 0.05 sein.',
      params: { field: 'value', step: 0.05 },
    },
  };

  it('CHF: value 2.02 is rejected on create and update, 2.50 accepted', async () => {
    const { service, saved } = setup('CHF');
    await expect(
      service.create('org-1', { name: 'Marke', value: 2.02 }, user),
    ).rejects.toMatchObject(notOnStep);
    await expect(
      service.update('org-1', 'tt-1', { value: 2.02 }, user),
    ).rejects.toMatchObject(notOnStep);
    expect(saved).toEqual([]);
    await service.create('org-1', { name: 'Marke', value: 2.5 }, user);
    expect(saved).toHaveLength(1);
  });

  it('CHF: an update without value does not check the stored value', async () => {
    const { service, saved } = setup('CHF');
    await service.update('org-1', 'tt-1', { name: 'Bier' }, user);
    expect(saved).toHaveLength(1);
  });

  it('EUR: value 2.02 is fine', async () => {
    const { service, saved } = setup('EUR');
    await service.create('org-1', { name: 'Marke', value: 2.02 }, user);
    expect(saved).toHaveLength(1);
  });
});
