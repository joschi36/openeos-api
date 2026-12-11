import { BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';

import { ErrorCodes } from '../../common/constants/error-codes';
import { AdminAction } from '../../database/entities/admin-audit-log.entity';
import { Event } from '../../database/entities/event.entity';
import { Organization } from '../../database/entities/organization.entity';
import { User } from '../../database/entities';
import { TseAutoActivationService } from '../tse/tse-auto-activation.service';
import type { TseConfig } from '../tse/tse.config';
import type { TseNotifyService } from '../tse/tse-notify.service';
import type { TseUnitService } from '../tse/tse-unit.service';
import type { BillingAuditService } from './billing-audit.service';
import { EventBillingService } from './event-billing.service';
import type { EventUnlockCancellationService } from './event-unlock-cancellation.service';
import {
  isValidTaxNumber,
  isValidVatId,
  missingPurchaseMasterData,
  normalizeVatId,
  purchaseMasterDataOf,
} from './purchase-master-data';

beforeAll(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});

const ORG = '00000000-0000-4000-8000-0000000000a1';
const EVENT_ID = '00000000-0000-4000-8000-0000000000e1';
const admin = { id: 'user-1', email: 'admin@example.org' } as User;

/** Frisch registriert: nur Name und Land, keine Steuer- oder Rechnungsdaten. */
function freshOrg(
  overrides: Partial<Organization> & {
    settings?: Record<string, unknown>;
  } = {},
): Organization {
  return {
    id: ORG,
    name: 'MV Harmonie',
    country: 'DE',
    operatingMode: 'full',
    operatingModeLegacy: false,
    billingMode: 'prepaid',
    billingEmail: null,
    billingAddress: null,
    stripeCustomerId: null,
    eventPriceOverride: null,
    discountPercent: null,
    discountValidUntil: null,
    ...overrides,
    settings: {
      timezone: 'Europe/Berlin',
      currency: 'EUR',
      ...overrides.settings,
    },
  } as unknown as Organization;
}

const complete = {
  billingAddress: {
    name: 'Musikverein Harmonie e.V.',
    street: 'Hauptstr. 1',
    zip: '12345',
    city: 'Musterstadt',
    country: 'DE',
  },
  settings: {
    legalName: 'Musikverein Harmonie e.V.',
    taxNumber: '12/345/67890',
    taxState: 'BW',
    contact: { address: 'Hauptstr. 1', zipCode: '12345', city: 'Musterstadt' },
  },
};

describe('purchase master data rules', () => {
  it('a freshly registered organization lacks name and billing address; tax only with Cloud-TSE', () => {
    const org = freshOrg();
    expect(missingPurchaseMasterData(org, { withTse: false })).toEqual([
      'legalName',
      'street',
      'zip',
      'city',
    ]);
    expect(missingPurchaseMasterData(org, { withTse: true })).toEqual([
      'legalName',
      'street',
      'zip',
      'city',
      'taxNumber',
    ]);
  });

  it('complete data passes; in Germany a USt-IdNr. alone is no longer enough (decision 2026-11-30)', () => {
    expect(
      missingPurchaseMasterData(freshOrg(complete), { withTse: true }),
    ).toEqual([]);
    const vatOnly = freshOrg({
      ...complete,
      settings: {
        ...complete.settings,
        taxNumber: '',
        vatId: 'de 123 456 789',
      },
    });
    expect(missingPurchaseMasterData(vatOnly, { withTse: true })).toEqual([
      'taxNumber',
    ]);
    // Andere Laender: wie bisher Steuernummer oder USt-IdNr.
    const austrian = freshOrg({
      ...complete,
      country: 'AT',
      settings: { ...complete.settings, taxNumber: '', vatId: 'ATU12345678' },
    } as Partial<Organization>);
    expect(missingPurchaseMasterData(austrian, { withTse: true })).toEqual([]);
  });

  it('regional format needs the state; the 13-digit ELSTER format brings it along', () => {
    const noState = freshOrg({
      ...complete,
      settings: { ...complete.settings, taxState: undefined },
    });
    expect(missingPurchaseMasterData(noState, { withTse: true })).toEqual([
      'taxState',
    ]);
    // Ohne Cloud-TSE spielt das keine Rolle.
    expect(missingPurchaseMasterData(noState, { withTse: false })).toEqual([]);
    const mismatch = freshOrg({
      ...complete,
      settings: { ...complete.settings, taxState: 'BY' },
    });
    expect(missingPurchaseMasterData(mismatch, { withTse: true })).toEqual([
      'taxState',
    ]);
    const federal = freshOrg({
      ...complete,
      settings: {
        ...complete.settings,
        taxNumber: '9181081508155',
        taxState: undefined,
      },
    });
    expect(missingPurchaseMasterData(federal, { withTse: true })).toEqual([]);
    expect(purchaseMasterDataOf(freshOrg(complete))).toMatchObject({
      taxState: 'BW',
      taxNumberElster: '2812034567890',
    });
  });

  it('transmission mandate: required with Cloud-TSE in Germany unless currently granted (never granted or revoked)', () => {
    const org = freshOrg(complete);
    expect(
      missingPurchaseMasterData(org, { withTse: true, mandate: 'none' }),
    ).toEqual(['transmissionMandate']);
    expect(
      missingPurchaseMasterData(org, { withTse: true, mandate: 'granted' }),
    ).toEqual([]);
    expect(
      missingPurchaseMasterData(org, { withTse: true, mandate: 'revoked' }),
    ).toEqual(['transmissionMandate']);
    expect(
      missingPurchaseMasterData(org, { withTse: false, mandate: 'revoked' }),
    ).toEqual([]);
    // Ohne Mandats-Dienst (aeltere Aufrufer) wird nicht geprueft.
    expect(missingPurchaseMasterData(org, { withTse: true })).toEqual([]);
    expect(
      missingPurchaseMasterData(org, { withTse: false, mandate: 'none' }),
    ).toEqual([]);
  });

  it('validates the German formats', () => {
    expect(isValidTaxNumber('12/345/67890')).toBe(true);
    expect(isValidTaxNumber('2181508150')).toBe(true);
    expect(isValidTaxNumber('9181081508155')).toBe(true);
    expect(isValidTaxNumber('123')).toBe(false);
    // 12 Ziffern gibt es nicht (Laenderformat 10/11, ELSTER 13).
    expect(isValidTaxNumber('218150815012')).toBe(false);
    expect(isValidTaxNumber('12a/345/67890')).toBe(false);
    expect(isValidVatId('DE123456789', 'DE')).toBe(true);
    expect(isValidVatId('DE12345678', 'DE')).toBe(false);
    expect(isValidVatId('ATU12345678', 'DE')).toBe(true);
    const badTax = freshOrg({
      ...complete,
      settings: { ...complete.settings, taxNumber: '123' },
    });
    expect(missingPurchaseMasterData(badTax, { withTse: true })).toEqual([
      'taxNumber',
    ]);
    const badVat = freshOrg({
      ...complete,
      settings: { ...complete.settings, vatId: 'DE1' },
    });
    expect(missingPurchaseMasterData(badVat, { withTse: true })).toEqual([
      'vatId',
    ]);
    // Ohne Cloud-TSE spielen Steuerangaben keine Rolle.
    expect(missingPurchaseMasterData(badVat, { withTse: false })).toEqual([]);
  });

  it('with Cloud-TSE the organization address (DSFinV-K) is required too', () => {
    const noContact = freshOrg({
      ...complete,
      settings: {
        legalName: 'X e.V.',
        taxNumber: '12/345/67890',
        taxState: 'BW',
      },
    });
    expect(missingPurchaseMasterData(noContact, { withTse: false })).toEqual(
      [],
    );
    expect(missingPurchaseMasterData(noContact, { withTse: true })).toEqual([
      'street',
      'zip',
      'city',
    ]);
  });

  it('prefills from the billing recipient and the organization address', () => {
    const org = freshOrg({
      billingAddress: {
        name: 'Verein e.V.',
        street: '',
        zip: '',
        city: '',
        country: 'DE',
      },
      settings: {
        contact: { address: 'Weg 2', zipCode: '54321', city: 'Dorf' },
      },
    });
    expect(purchaseMasterDataOf(org)).toMatchObject({
      legalName: 'Verein e.V.',
      street: 'Weg 2',
      zip: '54321',
      city: 'Dorf',
    });
  });
});

function setup(
  org: Organization,
  options: {
    legacy?: boolean;
    mandate?: 'none' | 'granted' | 'revoked';
  } = {},
) {
  if (options.legacy) org.operatingModeLegacy = true;
  const event = {
    id: EVENT_ID,
    organizationId: ORG,
    name: 'Sommerfest',
    startDate: new Date('2026-12-12T15:00:00Z'),
    endDate: new Date('2026-12-12T23:00:00Z'),
    billingStatus: 'none',
    tseIncluded: null,
    tseSurcharge: null,
  } as unknown as Event;
  const configService = {
    get: (key: string, fallback?: unknown) =>
      ({ 'billing.eventPriceEur': 25 })[key] ?? fallback,
  } as unknown as ConfigService;
  const tseAuto = new TseAutoActivationService(
    {} as never,
    { enabled: true } as unknown as TseConfig,
    {} as unknown as TseUnitService,
    {} as unknown as TseNotifyService,
    configService,
  );
  const queryBuilder = {
    withDeleted: () => queryBuilder,
    where: () => queryBuilder,
    andWhere: () => queryBuilder,
    getCount: () => Promise.resolve(1),
  };
  const organizationRepository = {
    findOne: jest.fn(() => Promise.resolve(org)),
    save: jest.fn((o: Organization) => Promise.resolve(o)),
  };
  const stripe = {
    isConfigured: true,
    ensureCustomer: jest.fn().mockResolvedValue('cus_1'),
    createCheckoutSession: jest
      .fn()
      .mockResolvedValue({ id: 'cs_1', url: 'https://stripe.test/cs_1' }),
  };
  const audit = { record: jest.fn() };
  const mandateState = { status: options.mandate ?? 'none' };
  const mandates = {
    statusOf: jest.fn(() => Promise.resolve(mandateState.status)),
    record: jest.fn(() => {
      mandateState.status = 'granted';
      return Promise.resolve({});
    }),
  };
  const eventRepository = {
    findOne: jest.fn(() => Promise.resolve(event)),
    save: jest.fn((e: Event) => Promise.resolve(e)),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    createQueryBuilder: () => queryBuilder,
  };
  const billing = new EventBillingService(
    eventRepository as unknown as Repository<Event>,
    organizationRepository as unknown as Repository<Organization>,
    { checkPermission: jest.fn(), checkRole: jest.fn() } as never,
    {} as never,
    {} as never,
    stripe as never,
    configService,
    {} as unknown as EventUnlockCancellationService,
    audit as unknown as BillingAuditService,
    { isAvailable: false } as never,
    tseAuto,
    undefined,
    undefined,
    options.mandate ? (mandates as never) : undefined,
  );
  return {
    billing,
    stripe,
    organizationRepository,
    audit,
    event,
    mandates,
    eventRepository,
  };
}

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return (error as BadRequestException).getResponse() as {
      code: string;
      params?: Record<string, unknown>;
    };
  }
  throw new Error('expected an error');
}

describe('VAT number formats by country', () => {
  it('CH: UID with MWST, TVA or IVA (Art. 26 MWSTG) or without suffix; VAT is not valid', () => {
    expect(isValidVatId('CHE-123.456.789 MWST', 'CH')).toBe(true);
    expect(isValidVatId('CHE-123.456.789 TVA', 'CH')).toBe(true);
    expect(isValidVatId('CHE-123.456.789 IVA', 'CH')).toBe(true);
    expect(isValidVatId('che-123.456.789 mwst', 'CH')).toBe(true);
    expect(isValidVatId('CHE-123.456.789 VAT', 'CH')).toBe(false);
    // Ohne Zusatz (so haben Vereine sie oft gespeichert): gilt als MWST.
    expect(isValidVatId('CHE123456789', 'CH')).toBe(true);
    expect(isValidVatId('CHE-123.456.789', 'CH')).toBe(true);
    expect(isValidVatId('CHE-123.456.78 MWST', 'CH')).toBe(false);
    expect(isValidVatId('DE123456789', 'CH')).toBe(false);
  });

  it('DE ids are checked as before, whatever the spelling of the country', () => {
    expect(isValidVatId('DE123456789', 'DE')).toBe(true);
    expect(isValidVatId('de 123 456 789', null)).toBe(true);
    expect(isValidVatId('DE12345678', 'DE')).toBe(false);
    expect(isValidVatId('ATU12345678', 'AT')).toBe(true);
    // Fuer deutsche Organisationen bleibt das alte, grobe Format.
    expect(isValidVatId('CHE123456789', 'DE')).toBe(true);
  });

  it('CH numbers are stored in the printed form CHE-123.456.789 MWST', () => {
    expect(normalizeVatId('che 123 456 789 mwst', 'CH')).toBe(
      'CHE-123.456.789 MWST',
    );
    expect(normalizeVatId('CHE-123.456.789TVA', 'CH')).toBe(
      'CHE-123.456.789 TVA',
    );
    expect(normalizeVatId('CHE-123.456.789', 'CH')).toBe(
      'CHE-123.456.789 MWST',
    );
    expect(normalizeVatId('de 123 456 789', 'DE')).toBe('DE123456789');
    expect(normalizeVatId('de 123 456 789')).toBe('DE123456789');
  });
});

describe('EventBillingService — required data at purchase', () => {
  it('checkout: 400 PURCHASE_MASTER_DATA_REQUIRED with the missing fields, no Stripe call', async () => {
    const f = setup(freshOrg());
    const response = await errorOf(
      f.billing.createStripeCheckout(ORG, EVENT_ID, admin, { withTse: true }),
    );
    expect(response).toMatchObject({
      code: ErrorCodes.PURCHASE_MASTER_DATA_REQUIRED,
      params: { missing: 'legalName,street,zip,city,taxNumber', withTse: true },
    });
    expect(f.stripe.createCheckoutSession).not.toHaveBeenCalled();
  });

  it('checkout: „Alle Funktionen“ without „Ja“ means no Cloud-TSE and no tax data', async () => {
    const org = freshOrg({
      billingAddress: complete.billingAddress,
      settings: { legalName: 'MV e.V.' },
    });
    const f = setup(org);
    await expect(
      f.billing.createStripeCheckout(ORG, EVENT_ID, admin),
    ).resolves.toEqual({ checkoutUrl: 'https://stripe.test/cs_1' });
    const response = await errorOf(
      f.billing.createStripeCheckout(ORG, EVENT_ID, admin, { withTse: true }),
    );
    expect(response.params?.missing).toBe('street,zip,city,taxNumber');
  });

  it('checkout: legacy without Cloud-TSE needs no tax data; with „Ja“ it does', async () => {
    const org = freshOrg({
      billingAddress: complete.billingAddress,
      settings: { legalName: 'MV e.V.' },
    });
    const f = setup(org, { legacy: true });
    await expect(
      f.billing.createStripeCheckout(ORG, EVENT_ID, admin, { withTse: false }),
    ).resolves.toEqual({ checkoutUrl: 'https://stripe.test/cs_1' });
    const response = await errorOf(
      f.billing.createStripeCheckout(ORG, EVENT_ID, admin, { withTse: true }),
    );
    expect(response.params?.missing).toBe('street,zip,city,taxNumber');
  });

  it('checkout with complete data passes the legal name and address to Stripe', async () => {
    const f = setup(freshOrg(complete));
    await f.billing.createStripeCheckout(ORG, EVENT_ID, admin);
    expect(f.stripe.ensureCustomer).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationName: 'Musikverein Harmonie e.V.',
        address: expect.objectContaining({
          line1: 'Hauptstr. 1',
          city: 'Musterstadt',
        }) as unknown,
      }),
    );
  });

  it('invoice: the address from the form counts, the tax number does not come from it', async () => {
    const org = freshOrg({ billingMode: 'invoice' } as Partial<Organization>);
    const f = setup(org);
    const response = await errorOf(
      f.billing.orderInvoice(
        ORG,
        EVENT_ID,
        {
          billingName: 'MV Harmonie e.V.',
          billingEmail: 'kasse@example.org',
          billingAddress: {
            street: 'Hauptstr. 1',
            zip: '12345',
            city: 'Musterstadt',
          },
          withTse: true,
        },
        admin,
      ),
    );
    // Name und Rechnungsanschrift kamen aus dem Formular; fuer die TSE
    // fehlen Steuernummer und die Anschrift der Organisation.
    expect(response.params?.missing).toBe('street,zip,city,taxNumber');
    // Nichts gespeichert.
    expect(f.organizationRepository.save).not.toHaveBeenCalled();
  });

  it('save: validates DE formats, writes settings, billing address and an empty contact address', async () => {
    const org = freshOrg();
    const f = setup(org);
    const bad = await errorOf(
      f.billing.savePurchaseMasterData(
        ORG,
        {
          legalName: 'MV Harmonie e.V.',
          street: 'Hauptstr. 1',
          zip: '12345',
          city: 'Musterstadt',
          taxNumber: '123',
        },
        admin,
      ),
    );
    expect(bad).toMatchObject({
      code: ErrorCodes.TAX_ID_INVALID,
      params: { field: 'taxNumber' },
    });

    const status = await f.billing.savePurchaseMasterData(
      ORG,
      {
        legalName: ' MV Harmonie e.V. ',
        street: 'Hauptstr. 1',
        zip: '12345',
        city: 'Musterstadt',
        vatId: 'de 123456789',
      },
      admin,
    );
    // USt-IdNr. allein reicht fuer die Cloud-TSE in DE nicht mehr.
    expect(status.missingWithTse).toEqual(['taxNumber']);
    expect(org.settings).toMatchObject({
      legalName: 'MV Harmonie e.V.',
      vatId: 'DE123456789',
      contact: {
        address: 'Hauptstr. 1',
        zipCode: '12345',
        city: 'Musterstadt',
      },
      timezone: 'Europe/Berlin',
    });
    expect(org.billingAddress).toEqual({
      name: 'MV Harmonie e.V.',
      street: 'Hauptstr. 1',
      zip: '12345',
      city: 'Musterstadt',
      country: 'DE',
    });
    await expect(
      f.billing.createStripeCheckout(ORG, EVENT_ID, admin),
    ).resolves.toBeDefined();
  });

  it('save keeps an existing organization address', async () => {
    const org = freshOrg({
      settings: {
        contact: { address: 'Vereinsheim 1', zipCode: '11111', city: 'A' },
      },
    });
    const f = setup(org);
    await f.billing.savePurchaseMasterData(
      ORG,
      { legalName: 'X e.V.', street: 'Kassenwart 2', zip: '22222', city: 'B' },
      admin,
    );
    expect((org.settings as unknown as { contact: unknown }).contact).toEqual({
      address: 'Vereinsheim 1',
      zipCode: '11111',
      city: 'A',
    });
    expect(org.billingAddress?.street).toBe('Kassenwart 2');
  });

  it('save: CH organization — MWST number checked and stored in the Swiss format', async () => {
    const org = freshOrg({ country: 'CH' });
    org.settings = {
      ...org.settings,
      timezone: 'Europe/Zurich',
      currency: 'CHF',
    };
    const f = setup(org);
    const form = {
      legalName: 'FC Muster',
      street: 'Bahnhofstr. 1',
      zip: '8001',
      city: 'Zürich',
    };
    const bad = await errorOf(
      f.billing.savePurchaseMasterData(
        ORG,
        { ...form, vatId: 'CHE-123.456.789 VAT' },
        admin,
      ),
    );
    expect(bad).toMatchObject({
      code: ErrorCodes.TAX_ID_INVALID,
      params: { field: 'vatId' },
    });
    expect((bad as { message?: string }).message).toContain(
      'CHE-123.456.789 MWST',
    );
    await f.billing.savePurchaseMasterData(
      ORG,
      { ...form, vatId: 'che 123.456.789 tva' },
      admin,
    );
    expect(org.settings).toMatchObject({ vatId: 'CHE-123.456.789 TVA' });
  });

  it('waiver: 400 without data, 400 with override but no reason, audited override with reason', async () => {
    const f = setup(freshOrg());
    const actor = { userId: 'root', ipAddress: '127.0.0.1' };
    expect(
      (
        await errorOf(
          f.billing.assertWaiveMasterData(EVENT_ID, { withTse: true }, actor),
        )
      ).code,
    ).toBe(ErrorCodes.PURCHASE_MASTER_DATA_REQUIRED);
    expect(
      (
        await errorOf(
          f.billing.assertWaiveMasterData(
            EVENT_ID,
            { withTse: true, overrideMasterData: true, overrideReason: '  ' },
            actor,
          ),
        )
      ).code,
    ).toBe(ErrorCodes.PURCHASE_MASTER_DATA_OVERRIDE_REASON_REQUIRED);
    await f.billing.assertWaiveMasterData(
      EVENT_ID,
      {
        withTse: true,
        overrideMasterData: true,
        overrideReason: 'Angaben kommen per Mail',
      },
      actor,
    );
    expect(f.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AdminAction.EVENT_MASTER_DATA_OVERRIDE,
        reason: 'Angaben kommen per Mail',
        details: expect.objectContaining({ withTse: true }) as unknown,
      }),
    );
  });

  it('billing info exposes the master data status for the dialog', () => {
    const f = setup(freshOrg(), { legacy: true });
    const status = f.billing.masterDataStatus(
      freshOrg({ operatingModeLegacy: true } as Partial<Organization>),
    );
    expect(status.missing).toEqual(['legalName', 'street', 'zip', 'city']);
    expect(status.missingWithTse).toContain('taxNumber');
    expect(f).toBeDefined();
  });

  describe('tax office notification data (decision 2026-11-30)', () => {
    const base = {
      legalName: 'MV Harmonie e.V.',
      street: 'Hauptstr. 1',
      zip: '12345',
      city: 'Musterstadt',
    };

    it('checkout with Cloud-TSE is blocked until the mandate is granted; granting it in the purchase step records it', async () => {
      const f = setup(freshOrg(complete), { mandate: 'none' });
      const response = await errorOf(
        f.billing.createStripeCheckout(ORG, EVENT_ID, admin, { withTse: true }),
      );
      expect(response).toMatchObject({
        code: ErrorCodes.PURCHASE_MASTER_DATA_REQUIRED,
        params: { missing: 'transmissionMandate' },
      });
      expect(f.stripe.createCheckoutSession).not.toHaveBeenCalled();

      const status = await f.billing.savePurchaseMasterData(
        ORG,
        {
          ...base,
          transmissionMandate: true,
          transmissionMandateVersion: '2026-11-30',
          eventId: EVENT_ID,
        },
        admin,
        { ip: '203.0.113.5', userAgent: 'jest' },
      );
      expect(f.mandates.record).toHaveBeenCalledWith(
        ORG,
        admin,
        {
          grant: true,
          version: '2026-11-30',
          context: 'purchase',
          eventId: EVENT_ID,
          client: { ip: '203.0.113.5', userAgent: 'jest' },
        },
        { checkRole: false },
      );
      expect(status.mandate.status).toBe('granted');
      expect(status.missingWithTse).toEqual([]);
      await expect(
        f.billing.createStripeCheckout(ORG, EVENT_ID, admin, { withTse: true }),
      ).resolves.toBeDefined();
    });

    it('a revoked mandate blocks the purchase with Cloud-TSE until it is granted again', async () => {
      const f = setup(freshOrg(complete), { mandate: 'revoked' });
      const response = await errorOf(
        f.billing.createStripeCheckout(ORG, EVENT_ID, admin, { withTse: true }),
      );
      expect(response).toMatchObject({
        code: ErrorCodes.PURCHASE_MASTER_DATA_REQUIRED,
        params: { missing: 'transmissionMandate' },
      });
      expect(f.stripe.createCheckoutSession).not.toHaveBeenCalled();
      const before = await f.billing.savePurchaseMasterData(ORG, base, admin);
      expect(before.mandate.status).toBe('revoked');
      expect(before.missingWithTse).toEqual(['transmissionMandate']);

      const status = await f.billing.savePurchaseMasterData(
        ORG,
        {
          ...base,
          transmissionMandate: true,
          transmissionMandateVersion: '2026-11-30',
          eventId: EVENT_ID,
        },
        admin,
      );
      expect(status.mandate.status).toBe('granted');
      await expect(
        f.billing.createStripeCheckout(ORG, EVENT_ID, admin, { withTse: true }),
      ).resolves.toBeDefined();
    });

    it('save: derives the state from the 13-digit format, validates state and W-IdNr.', async () => {
      const org = freshOrg();
      const f = setup(org, { mandate: 'granted' });
      await f.billing.savePurchaseMasterData(
        ORG,
        { ...base, taxNumber: '9181081508155', wIdNr: 'de123456789-00001' },
        admin,
      );
      expect(org.settings).toMatchObject({
        taxNumber: '9181081508155',
        taxState: 'BY',
        wIdNr: 'DE123456789-00001',
      });

      expect(
        await errorOf(
          f.billing.savePurchaseMasterData(
            ORG,
            { ...base, taxNumber: '12/345/67890', taxState: 'XX' },
            admin,
          ),
        ),
      ).toMatchObject({
        code: ErrorCodes.TAX_ID_INVALID,
        params: { field: 'taxState' },
      });
      expect(
        await errorOf(
          f.billing.savePurchaseMasterData(
            ORG,
            { ...base, taxNumber: '12/345/67890', taxState: 'BY' },
            admin,
          ),
        ),
      ).toMatchObject({
        code: ErrorCodes.TAX_ID_INVALID,
        params: { field: 'taxState' },
      });
      expect(
        await errorOf(
          f.billing.savePurchaseMasterData(
            ORG,
            { ...base, wIdNr: 'DE123456789' },
            admin,
          ),
        ),
      ).toMatchObject({
        code: ErrorCodes.TAX_ID_INVALID,
        params: { field: 'wIdNr' },
      });

      const status = await f.billing.savePurchaseMasterData(
        ORG,
        { ...base, taxNumber: '12/345/67890', taxState: 'bw' },
        admin,
      );
      expect(status.values).toMatchObject({
        taxState: 'BW',
        taxNumberElster: '2812034567890',
      });
      expect(status.missingWithTse).toEqual([]);
    });

    it('save: stores the event venue (Festort) or clears it; incomplete venue → 400', async () => {
      const f = setup(freshOrg(complete), { mandate: 'granted' });
      await f.billing.savePurchaseMasterData(
        ORG,
        {
          ...base,
          eventId: EVENT_ID,
          venue: {
            name: ' Festplatz ',
            street: 'Seeweg 3',
            zip: '12345',
            city: 'Musterstadt',
          },
        },
        admin,
      );
      expect(f.eventRepository.update).toHaveBeenCalledWith(EVENT_ID, {
        venue: {
          name: 'Festplatz',
          street: 'Seeweg 3',
          zip: '12345',
          city: 'Musterstadt',
        },
      });
      await f.billing.savePurchaseMasterData(
        ORG,
        { ...base, eventId: EVENT_ID, venue: null },
        admin,
      );
      expect(f.eventRepository.update).toHaveBeenLastCalledWith(EVENT_ID, {
        venue: null,
      });
      expect(
        await errorOf(
          f.billing.savePurchaseMasterData(
            ORG,
            {
              ...base,
              eventId: EVENT_ID,
              venue: { name: 'Festplatz', street: '', zip: '1', city: 'X' },
            },
            admin,
          ),
        ),
      ).toMatchObject({ code: ErrorCodes.EVENT_VENUE_INVALID });
    });
  });
});
