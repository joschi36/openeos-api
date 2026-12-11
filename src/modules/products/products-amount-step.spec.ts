import type { Repository } from 'typeorm';

import type { Product, User } from '../../database/entities';
import type { GatewayService } from '../gateway/gateway.service';
import { seededTaxRatesService } from '../tax-rates/testing/seeded-tax-rates';
import { ProductsService } from './products.service';

/*
 * CHF-Preise in 0.05-Schritten (Design §3): Preis und Aufpreise der
 * Optionen werden beim Anlegen, Aendern und im CSV-Import geprueft.
 * EUR (0.01) ist nicht betroffen.
 */

const ORG = 'org-1';
const EVENT = 'event-1';
const user = { id: 'user-1', email: 'a@example.com' } as User;

type Row = Record<string, unknown>;

function setup(currency: 'CHF' | 'EUR') {
  const saved: Row[] = [];
  const existing: Row = {
    id: 'prod-1',
    eventId: EVENT,
    name: 'Bier',
    price: 4.5,
    categoryId: 'cat-1',
  };
  const productRepository = {
    create: (row: Row) => ({ ...row }),
    save: (row: Row) => {
      saved.push({ ...row });
      return Promise.resolve(row);
    },
    findOne: () => Promise.resolve({ ...existing }),
    find: () => Promise.resolve([]),
    manager: { query: () => Promise.resolve([]) },
  };
  const service = new ProductsService(
    productRepository as unknown as Repository<Product>,
    {
      findOne: () => Promise.resolve({ role: 'admin', permissions: {} }),
    } as never,
    {
      findOne: () =>
        Promise.resolve({
          id: ORG,
          country: currency === 'CHF' ? 'CH' : 'DE',
          settings: { currency, vatExempt: false },
        }),
    } as never,
    {} as never,
    {
      findOne: () => Promise.resolve({ id: EVENT, organizationId: ORG }),
    } as never,
    {
      find: () => Promise.resolve([]),
      create: (row: Row) => ({ ...row }),
      save: (row: Row) => Promise.resolve({ id: 'cat-new', ...row }),
    } as never,
    {
      find: () => Promise.resolve([]),
      create: (row: Row) => ({ ...row }),
      save: (row: Row) => Promise.resolve({ id: 'pfand-new', ...row }),
    } as never,
    {
      notifyProductUpdated: jest.fn(),
      notifyMenuRefresh: jest.fn(),
    } as unknown as GatewayService,
    seededTaxRatesService(),
  );
  return { service, saved };
}

const notOnStep = (field: string) => ({
  response: {
    code: 'AMOUNT_NOT_ON_STEP',
    message: `«${field}» muss ein Vielfaches von CHF 0.05 sein.`,
    params: { field, step: 0.05 },
  },
});

const withExtra = (priceModifier: number) => ({
  groups: [
    {
      name: 'Extras',
      type: 'multiple',
      required: false,
      options: [{ name: 'Käse', priceModifier }],
    },
  ],
});

describe('ProductsService: CHF amounts in 0.05 steps', () => {
  it('create: CHF price 4.32 is rejected with 400 AMOUNT_NOT_ON_STEP (field price)', async () => {
    const { service, saved } = setup('CHF');
    await expect(
      service.create(EVENT, { name: 'Bier', price: 4.32 } as never, user),
    ).rejects.toMatchObject({ status: 400, ...notOnStep('price') });
    expect(saved).toHaveLength(0);
  });

  it('create: CHF price 4.35 is accepted', async () => {
    const { service, saved } = setup('CHF');
    await service.create(EVENT, { name: 'Bier', price: 4.35 } as never, user);
    expect(saved).toHaveLength(1);
  });

  it('create: EUR price 4.32 is accepted', async () => {
    const { service, saved } = setup('EUR');
    await service.create(EVENT, { name: 'Bier', price: 4.32 } as never, user);
    expect(saved).toHaveLength(1);
  });

  it('create: CHF option surcharge (variant price) off the step is rejected', async () => {
    const { service, saved } = setup('CHF');
    await expect(
      service.create(
        EVENT,
        {
          name: 'Burger',
          price: 12.5,
          options: withExtra(0.42),
        } as never,
        user,
      ),
    ).rejects.toMatchObject(notOnStep('priceModifier'));
    expect(saved).toHaveLength(0);
  });

  it('update: CHF price 4.32 is rejected, 4.35 accepted', async () => {
    const { service, saved } = setup('CHF');
    await expect(
      service.update(EVENT, 'prod-1', { price: 4.32 } as never, user),
    ).rejects.toMatchObject(notOnStep('price'));
    expect(saved).toHaveLength(0);
    await service.update(EVENT, 'prod-1', { price: 4.35 } as never, user);
    expect(saved).toHaveLength(1);
  });

  it('update: without price or options nothing is checked (legacy prices keep working)', async () => {
    const { service, saved } = setup('CHF');
    await service.update(EVENT, 'prod-1', { name: 'Helles' } as never, user);
    expect(saved).toHaveLength(1);
  });

  it('CSV import: CHF row with price 4,32 becomes a row error', async () => {
    const { service } = setup('CHF');
    const result = await service.importProducts(
      EVENT,
      {
        csv: 'Kategorie;Name;Preis;Pfand;Extras\nGetränke;Bier;4,32;;\nGetränke;Wein;6,50;0,32;\nEssen;Burger;12,50;;Käse +0,42\nGetränke;Wasser;3,50;0,50;',
        dryRun: true,
      },
      user,
    );
    expect(result.rows.map((r) => [r.name, r.action, r.message])).toEqual([
      ['Bier', 'error', '«Preis» muss ein Vielfaches von CHF 0.05 sein.'],
      ['Wein', 'error', '«Pfand» muss ein Vielfaches von CHF 0.05 sein.'],
      ['Burger', 'error', '«Extras» muss ein Vielfaches von CHF 0.05 sein.'],
      ['Wasser', 'create', undefined],
    ]);
    expect(result.summary).toEqual({ create: 1, update: 0, skip: 0, error: 3 });
    // Pfand aus Fehlerzeilen wird nicht angelegt.
    expect(result.newPfandTypes.map((p) => p.amount)).toEqual([0.5]);
  });

  it('CSV import: EUR row with price 4,32 is fine', async () => {
    const { service } = setup('EUR');
    const result = await service.importProducts(
      EVENT,
      { csv: 'Kategorie;Name;Preis\nGetränke;Bier;4,32', dryRun: true },
      user,
    );
    expect(result.rows.map((r) => r.action)).toEqual(['create']);
  });
});
