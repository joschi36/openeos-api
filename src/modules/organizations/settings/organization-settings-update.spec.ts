import { BadRequestException } from '@nestjs/common';

import { ErrorReasons } from '../../../common/constants/error-codes';
import {
  DEDICATED_ORGANIZATION_SETTINGS,
  filterOrganizationSettingsUpdate,
  orderFlowReferences,
} from './organization-settings-update';

const stored = {
  currency: 'EUR',
  timezone: 'Europe/Berlin',
  locale: 'de',
  assistant: { enabled: false },
  integrations: { tse: { enabled: false }, sumup: { enabled: true } },
  vatStatusHistory: [{ vatExempt: true, at: '2026-01-01' }],
  legacyThing: { a: 1 },
};

function reasonOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    return ((error as BadRequestException).getResponse() as { reason: string })
      .reason;
  }
  return undefined;
}

describe('organization settings update', () => {
  it('keeps the sections that belong to the general settings', () => {
    const incoming = {
      currency: 'CHF',
      timezone: 'Europe/Zurich',
      contact: { email: 'verein@example.com' },
      orderFlow: { receiptPrinting: { enabled: false } },
    };
    expect(filterOrganizationSettingsUpdate({ ...incoming }, stored)).toEqual(
      incoming,
    );
  });

  it('drops sections that come back unchanged, in any key order', () => {
    const incoming: Record<string, unknown> = {
      ...stored,
      integrations: { sumup: { enabled: true }, tse: { enabled: false } },
      currency: 'EUR',
    };
    const result = filterOrganizationSettingsUpdate(incoming, stored);
    expect(result).toEqual({
      currency: 'EUR',
      timezone: 'Europe/Berlin',
      locale: 'de',
    });
  });

  it.each(DEDICATED_ORGANIZATION_SETTINGS.map((key) => [key]))(
    'rejects changes to %s',
    (key) => {
      expect(
        reasonOf(() =>
          filterOrganizationSettingsUpdate(
            { [key]: { enabled: true } },
            stored,
          ),
        ),
      ).toBe(ErrorReasons.ORGANIZATION_SETTING_NOT_UPDATABLE);
    },
  );

  it('rejects turning on the cloud TSE through the settings', () => {
    expect(
      reasonOf(() =>
        filterOrganizationSettingsUpdate(
          { integrations: { ...stored.integrations, tse: { enabled: true } } },
          stored,
        ),
      ),
    ).toBe(ErrorReasons.ORGANIZATION_SETTING_NOT_UPDATABLE);
  });

  it('rejects PayPal credentials (integration removed in 1.8)', () => {
    expect(
      reasonOf(() =>
        filterOrganizationSettingsUpdate(
          { paypal: { clientId: 'id', clientSecret: 'secret' } },
          stored,
        ),
      ),
    ).toBe(ErrorReasons.ORGANIZATION_SETTING_NOT_UPDATABLE);
  });

  it('rejects unknown sections with a new value', () => {
    expect(
      reasonOf(() =>
        filterOrganizationSettingsUpdate({ somethingElse: true }, stored),
      ),
    ).toBe(ErrorReasons.ORGANIZATION_SETTING_NOT_UPDATABLE);
    expect(
      reasonOf(() =>
        filterOrganizationSettingsUpdate({ legacyThing: { a: 2 } }, stored),
      ),
    ).toBe(ErrorReasons.ORGANIZATION_SETTING_NOT_UPDATABLE);
  });

  it.each([
    ['currency', 'euro'],
    ['timezone', 'Mars/Olympus'],
    ['locale', 'deutsch'],
    ['vatExempt', 'yes'],
    ['contact', 'verein@example.com'],
    ['orderFlow', ['a']],
    ['description', 'x'.repeat(2001)],
    ['legal', { privacyText: 'x'.repeat(40_000) }],
  ])('rejects an invalid %s', (key, value) => {
    expect(
      reasonOf(() =>
        filterOrganizationSettingsUpdate({ [key]: value }, stored),
      ),
    ).toBe(ErrorReasons.ORGANIZATION_SETTINGS_INVALID);
  });

  it('accepts no settings at all', () => {
    expect(filterOrganizationSettingsUpdate(undefined, stored)).toBeUndefined();
  });

  describe('sumup.merchantCurrency (written only by the connection test)', () => {
    const withAccount = {
      ...stored,
      sumup: {
        apiKey: 'sup_sk_a',
        merchantCode: 'MA',
        merchantCurrency: 'EUR',
      },
    };

    it('keeps the stored value when the same account is saved again', () => {
      expect(
        filterOrganizationSettingsUpdate(
          { sumup: { apiKey: 'sup_sk_a', merchantCode: 'MA', appId: 'x' } },
          withAccount,
        ),
      ).toEqual({
        sumup: {
          apiKey: 'sup_sk_a',
          merchantCode: 'MA',
          appId: 'x',
          merchantCurrency: 'EUR',
        },
      });
    });

    it('drops it for another account', () => {
      expect(
        filterOrganizationSettingsUpdate(
          { sumup: { apiKey: 'sup_sk_b', merchantCode: 'MB' } },
          withAccount,
        ),
      ).toEqual({ sumup: { apiKey: 'sup_sk_b', merchantCode: 'MB' } });
    });

    it('ignores a value sent by the client', () => {
      expect(
        filterOrganizationSettingsUpdate(
          {
            sumup: {
              apiKey: 'sup_sk_b',
              merchantCode: 'MB',
              merchantCurrency: 'CHF',
            },
          },
          withAccount,
        ),
      ).toEqual({ sumup: { apiKey: 'sup_sk_b', merchantCode: 'MB' } });
      expect(
        filterOrganizationSettingsUpdate(
          {
            sumup: {
              apiKey: 'sup_sk_a',
              merchantCode: 'MA',
              merchantCurrency: 'CHF',
            },
          },
          withAccount,
        ),
      ).toEqual({
        sumup: {
          apiKey: 'sup_sk_a',
          merchantCode: 'MA',
          merchantCurrency: 'EUR',
        },
      });
    });
  });

  it('collects printer and template references of the order flow', () => {
    expect(
      orderFlowReferences({
        receiptPrinting: { printerId: 'p1', templateId: 't1' },
        kitchenTicketPrinting: { printerId: 'p1', templateId: null },
        orderTicketPrinting: { printerId: 'p2' },
        kitchenDisplay: { enabled: true },
      }),
    ).toEqual({ printerIds: ['p1', 'p2'], templateIds: ['t1'] });
  });

  describe('currency', () => {
    function errorOf(fn: () => unknown): BadRequestException | undefined {
      try {
        fn();
      } catch (error) {
        return error as BadRequestException;
      }
      return undefined;
    }

    it('rejects codes outside the registry', () => {
      const error = errorOf(() =>
        filterOrganizationSettingsUpdate({ currency: 'USD' }, stored),
      );
      expect(error).toBeInstanceOf(BadRequestException);
      const body = error!.getResponse() as {
        reason: string;
        params: { key: string };
      };
      expect(body.reason).toBe(ErrorReasons.ORGANIZATION_SETTINGS_INVALID);
      expect(body.params.key).toBe('currency');
    });

    it('rejects CHF for a DE organization', () => {
      const error = errorOf(() =>
        filterOrganizationSettingsUpdate({ currency: 'CHF' }, stored, {
          country: 'DE',
        }),
      );
      expect((error!.getResponse() as { reason: string }).reason).toBe(
        ErrorReasons.CURRENCY_NOT_ALLOWED,
      );
    });

    it('accepts CHF for a CH organization', () => {
      expect(
        filterOrganizationSettingsUpdate({ currency: 'CHF' }, stored, {
          country: 'CH',
        }),
      ).toEqual({ currency: 'CHF' });
    });

    it('skips the country check while a super-admin override is set', () => {
      expect(
        filterOrganizationSettingsUpdate({ currency: 'CHF' }, stored, {
          country: 'LI',
          currencyOverride: true,
        }),
      ).toEqual({ currency: 'CHF' });
    });

    it.each(['DE', null])(
      'keeps a %s organization on EUR despite a leftover override',
      (country) => {
        const error = errorOf(() =>
          filterOrganizationSettingsUpdate({ currency: 'CHF' }, stored, {
            country,
            currencyOverride: true,
          }),
        );
        expect((error!.getResponse() as { reason: string }).reason).toBe(
          ErrorReasons.CURRENCY_NOT_ALLOWED,
        );
      },
    );

    it('ignores an unchanged currency', () => {
      expect(
        filterOrganizationSettingsUpdate({ currency: 'EUR' }, stored, {
          country: 'CH',
        }),
      ).toEqual({ currency: 'EUR' });
    });

    it('does not let org admins write the override flag', () => {
      expect(
        reasonOf(() =>
          filterOrganizationSettingsUpdate({ currencyOverride: true }, stored),
        ),
      ).toBe(ErrorReasons.ORGANIZATION_SETTING_NOT_UPDATABLE);
    });
  });

  describe('vatId', () => {
    it('CH: accepts the MWST number and stores it in the printed form', () => {
      expect(
        filterOrganizationSettingsUpdate(
          { vatId: 'che 123 456 789 tva' },
          stored,
          { country: 'CH' },
        ),
      ).toEqual({ vatId: 'CHE-123.456.789 TVA' });
    });

    it('CH: accepts the bare UID and stores it with MWST', () => {
      for (const vatId of ['CHE-123.456.789', 'che123456789']) {
        expect(
          filterOrganizationSettingsUpdate({ vatId }, stored, {
            country: 'CH',
          }),
        ).toEqual({ vatId: 'CHE-123.456.789 MWST' });
      }
    });

    it('CH: rejects other formats (VAT suffix, wrong digits)', () => {
      for (const vatId of ['CHE-123.456.789 VAT', 'CHE-123.456.78 MWST']) {
        expect(
          reasonOf(() =>
            filterOrganizationSettingsUpdate({ vatId }, stored, {
              country: 'CH',
            }),
          ),
        ).toBe(ErrorReasons.ORGANIZATION_SETTINGS_INVALID);
      }
    });

    it('CH: clearing the number stays possible', () => {
      expect(
        filterOrganizationSettingsUpdate({ vatId: '' }, stored, {
          country: 'CH',
        }),
      ).toEqual({ vatId: '' });
      expect(
        filterOrganizationSettingsUpdate({ vatId: null }, stored, {
          country: 'CH',
        }),
      ).toEqual({ vatId: null });
    });

    it('CH: an unchanged stored value is not rejected; a valid one is normalized', () => {
      expect(
        filterOrganizationSettingsUpdate(
          { vatId: 'CHE-123.456.789 VAT' },
          { ...stored, vatId: 'CHE-123.456.789 VAT' },
          { country: 'CH' },
        ),
      ).toEqual({ vatId: 'CHE-123.456.789 VAT' });
      // Bisher ohne Zusatz gespeichert: beim naechsten Speichern mit MWST.
      expect(
        filterOrganizationSettingsUpdate(
          { vatId: 'CHE123456789' },
          { ...stored, vatId: 'CHE123456789' },
          { country: 'CH' },
        ),
      ).toEqual({ vatId: 'CHE-123.456.789 MWST' });
      expect(
        filterOrganizationSettingsUpdate(
          { vatId: 'CHE-123.456.789 MWST' },
          { ...stored, vatId: 'CHE-123.456.789 MWST' },
          { country: 'CH' },
        ),
      ).toEqual({ vatId: 'CHE-123.456.789 MWST' });
    });

    it('DE: unchanged — any short string is accepted as before', () => {
      expect(
        filterOrganizationSettingsUpdate({ vatId: 'de 123' }, stored, {
          country: 'DE',
        }),
      ).toEqual({ vatId: 'de 123' });
      expect(
        filterOrganizationSettingsUpdate(
          { vatId: 'CHE-123.456.789 VAT' },
          stored,
        ),
      ).toEqual({ vatId: 'CHE-123.456.789 VAT' });
    });
  });
});
