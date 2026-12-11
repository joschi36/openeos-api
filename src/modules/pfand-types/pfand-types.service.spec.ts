import { BadRequestException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { Organization } from '../../database/entities/organization.entity';
import type { PfandType } from '../../database/entities/pfand-type.entity';
import {
  OrganizationRole,
  type UserOrganization,
} from '../../database/entities/user-organization.entity';
import type { User } from '../../database/entities/user.entity';
import { seededTaxRatesService } from '../tax-rates/testing/seeded-tax-rates';
import { PfandTypesService } from './pfand-types.service';

/*
 * Satz einer Pfandart nach den Regeln des Landes (Design §4a):
 * - Schweiz: Pfand ist kein Entgelt (Art. 18 Abs. 2 lit. h MWSTG) — die
 *   Pfandart hat keinen Satz; jeder angegebene Wert ist ein Fehler.
 * - Sonst: die Saetze des Landes (heute), unabhaengig von vatExempt — der
 *   Satz wird auch bei Kleinunternehmern festgehalten, `vatExempt`
 *   entscheidet erst die Auswertung. Ohne bzw. mit unbekanntem Land nur 0.
 *   Ohne Angabe der Normalsatz (sonst 0). Der gespeicherte Satz bleibt beim
 *   Aendern zulaessig.
 */
describe('PfandTypesService: VAT rate by country', () => {
  const user = { id: 'user-1' } as User;

  function setup(org: Partial<Organization>) {
    const saved: Partial<PfandType>[] = [];
    const existing: Partial<PfandType> = {
      id: 'pt-1',
      organizationId: 'org-1',
      name: 'Becher',
      amount: 2,
      vatRate: 19,
    };
    const pfandTypeRepository = {
      create: jest.fn((v: Partial<PfandType>) => ({ ...v })),
      save: jest.fn((v: Partial<PfandType>) => {
        saved.push({ ...v });
        return Promise.resolve(v);
      }),
      findOne: jest.fn(() => Promise.resolve({ ...existing })),
      manager: {
        findOne: jest.fn((entity: unknown) =>
          Promise.resolve(
            entity === Organization ? { id: 'org-1', ...org } : null,
          ),
        ),
      },
    } as unknown as Repository<PfandType>;
    const membershipRepository = {
      findOne: jest.fn(() =>
        Promise.resolve({ role: OrganizationRole.ADMIN, permissions: {} }),
      ),
    } as unknown as Repository<UserOrganization>;
    // Echte Logik ueber den Saetzen der Migration (kein Antwort-Mock).
    const taxRates = seededTaxRatesService();
    const service = new PfandTypesService(
      pfandTypeRepository,
      membershipRepository,
      taxRates,
    );
    return { service, saved };
  }

  const swiss = { country: 'CH', settings: { vatExempt: false } } as never;
  const german = { country: 'DE', settings: { vatExempt: false } } as never;

  it('CH: no rate stored when omitted or null (Pfand outside VAT)', async () => {
    const { service, saved } = setup(swiss);
    await service.create('org-1', { name: 'Becher', amount: 2 }, user);
    await service.create(
      'org-1',
      { name: 'Flasche', amount: 0.5, vatRate: null },
      user,
    );
    expect(saved.map((s) => s.vatRate)).toEqual([0, 0]);
  });

  it('CH: any rate is rejected with 400', async () => {
    const { service, saved } = setup(swiss);
    for (const vatRate of [8.1, 0, 19]) {
      await expect(
        service.create('org-1', { name: 'Becher', amount: 2, vatRate }, user),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(
      service.update('org-1', 'pt-1', { vatRate: 8.1 }, user),
    ).rejects.toMatchObject({
      response: { reason: 'TAX_RATE_NOT_ALLOWED' },
    });
    expect(saved).toEqual([]);
  });

  it('CH: updating a type clears an old rate', async () => {
    const { service, saved } = setup(swiss);
    await service.update('org-1', 'pt-1', { name: 'Becher 0,3' }, user);
    expect(saved[0]).toMatchObject({ name: 'Becher 0,3', vatRate: 0 });
  });

  it('DE: defaults to the standard rate and accepts only allowed rates', async () => {
    const { service, saved } = setup(german);
    await service.create('org-1', { name: 'Becher', amount: 2 }, user);
    await service.create(
      'org-1',
      { name: 'Teller', amount: 3, vatRate: 7 },
      user,
    );
    expect(saved.map((s) => s.vatRate)).toEqual([19, 7]);
    await expect(
      service.create('org-1', { name: 'Glas', amount: 2, vatRate: 8.1 }, user),
    ).rejects.toMatchObject({
      response: { reason: 'TAX_RATE_NOT_ALLOWED', params: { rate: 8.1 } },
    });
    await expect(
      service.update('org-1', 'pt-1', { vatRate: 16 }, user),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('DE: an update without rate keeps the stored rate', async () => {
    const { service, saved } = setup(german);
    await service.update('org-1', 'pt-1', { amount: 2.5 }, user);
    expect(saved[0]).toMatchObject({ amount: 2.5, vatRate: 19 });
  });

  it('DE small business: rate still recorded — default 19, stored 19 echoed on edit', async () => {
    const exemptDe = { country: 'DE', settings: { vatExempt: true } } as never;
    const { service, saved } = setup(exemptDe);
    await service.create('org-1', { name: 'Becher', amount: 2 }, user);
    await service.create(
      'org-1',
      { name: 'Glas', amount: 2, vatRate: 19 },
      user,
    );
    // Die Web-Maske schickt beim Umbenennen den gespeicherten Satz mit.
    await service.update(
      'org-1',
      'pt-1',
      { name: 'Becher 0,4', vatRate: 19 },
      user,
    );
    expect(saved.map((s) => s.vatRate)).toEqual([19, 19, 19]);
    await expect(
      service.create('org-1', { name: 'Krug', amount: 2, vatRate: 8.1 }, user),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('org without country (VAT-liable or not): only 0, default 0; a stored 19 stays on edit', async () => {
    for (const settings of [{ vatExempt: false }, {}]) {
      const { service, saved } = setup({ country: null, settings } as never);
      await service.create('org-1', { name: 'Becher', amount: 2 }, user);
      await service.create(
        'org-1',
        { name: 'Flasche', amount: 0.15, vatRate: 0 },
        user,
      );
      expect(saved.map((s) => s.vatRate)).toEqual([0, 0]);
      for (const vatRate of [19, 7, 8.1]) {
        await expect(
          service.create('org-1', { name: 'Glas', amount: 2, vatRate }, user),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      // Der gespeicherte Satz (19) bleibt zulaessig, wenn das Formular ihn
      // unveraendert mitschickt; ein neuer Satz nicht.
      await service.update('org-1', 'pt-1', { amount: 2.5, vatRate: 19 }, user);
      expect(saved[saved.length - 1]).toMatchObject({ vatRate: 19 });
      await expect(
        service.update('org-1', 'pt-1', { vatRate: 7 }, user),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('NL: the Dutch rates, default 21', async () => {
    const { service, saved } = setup({
      country: 'NL',
      settings: { vatExempt: false },
    } as never);
    await service.create('org-1', { name: 'Beker', amount: 1 }, user);
    await service.create(
      'org-1',
      { name: 'Bord', amount: 1, vatRate: 9 },
      user,
    );
    expect(saved.map((s) => s.vatRate)).toEqual([21, 9]);
    await expect(
      service.create('org-1', { name: 'Glas', amount: 2, vatRate: 7 }, user),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('CH VAT-exempt: still no rate', async () => {
    const { service, saved } = setup({
      country: 'CH',
      settings: { vatExempt: true },
    } as never);
    await service.create('org-1', { name: 'Becher', amount: 2 }, user);
    expect(saved[0].vatRate).toBe(0);
    await expect(
      service.create('org-1', { name: 'Glas', amount: 2, vatRate: 8.1 }, user),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('CHF: amount off the 0.05 step is rejected on create and update (400 AMOUNT_NOT_ON_STEP)', async () => {
    const { service, saved } = setup({
      country: 'CH',
      settings: { vatExempt: false, currency: 'CHF' },
    } as never);
    const notOnStep = {
      response: {
        code: 'AMOUNT_NOT_ON_STEP',
        params: { field: 'amount', step: 0.05 },
      },
    };
    await expect(
      service.create('org-1', { name: 'Becher', amount: 0.32 }, user),
    ).rejects.toMatchObject(notOnStep);
    await expect(
      service.update('org-1', 'pt-1', { amount: 0.32 }, user),
    ).rejects.toMatchObject(notOnStep);
    expect(saved).toEqual([]);
    await service.create('org-1', { name: 'Becher', amount: 0.5 }, user);
    expect(saved).toHaveLength(1);
  });

  it('EUR: amount 0.32 is fine', async () => {
    const { service, saved } = setup({
      country: 'DE',
      settings: { vatExempt: false, currency: 'EUR' },
    } as never);
    await service.create('org-1', { name: 'Becher', amount: 0.32 }, user);
    expect(saved).toHaveLength(1);
  });
});
