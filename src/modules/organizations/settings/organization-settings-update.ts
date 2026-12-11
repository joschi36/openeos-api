import { BadRequestException } from '@nestjs/common';

import {
  CURRENCIES,
  allowedCurrencies,
  eurOnlyCountry,
} from '../../../common/currency';
import {
  swissVatNumber,
  usesSwissVatNumber,
} from '../../../common/vat/vat-number';
import {
  ErrorCodes,
  ErrorReasons,
} from '../../../common/constants/error-codes';
import {
  isGermanState,
  isValidWIdNr,
} from '../../../common/utils/german-tax-number';

/**
 * Welche Abschnitte von `organizations.settings` sich ueber
 * `PATCH /organizations/:id` aendern lassen.
 *
 * Alles andere hat einen eigenen Endpunkt mit eigenen Pruefungen und
 * eigenem Protokoll (Assistent, Integrationen samt Cloud-TSE, Betriebsart,
 * Steuerstatus-Verlauf, DSFinV-K, Aufbewahrung, Abrechnung) oder wird nur
 * vom Server geschrieben (PIN-Sperre der Bedienungen). Die Oberflaeche
 * schickt an manchen Stellen die kompletten Einstellungen zurueck — solche
 * unveraenderten Abschnitte werden still uebergangen, eine Aenderung daran
 * lehnt die API ab.
 */

type Check = (value: unknown) => string | null;

const MAX_SECTION_JSON = 32_000;

const string =
  (max: number): Check =>
  (value) =>
    value === null || (typeof value === 'string' && value.length <= max)
      ? null
      : `string (max. ${max})`;

const boolean: Check = (value) =>
  typeof value === 'boolean' ? null : 'boolean';

const section: Check = (value) => {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return 'object';
  if (JSON.stringify(value).length > MAX_SECTION_JSON) return 'too large';
  return null;
};

const currency: Check = (value) =>
  typeof value === 'string' &&
  Object.prototype.hasOwnProperty.call(CURRENCIES, value)
    ? null
    : `currency code (${Object.keys(CURRENCIES).join(', ')})`;

const timezone: Check = (value) => {
  if (typeof value !== 'string' || value.length > 64) return 'time zone';
  try {
    new Intl.DateTimeFormat('de-DE', { timeZone: value });
    return null;
  } catch {
    return 'time zone';
  }
};

const locale: Check = (value) =>
  typeof value === 'string' && /^[a-z]{2}(-[A-Z]{2})?$/.test(value)
    ? null
    : 'locale';

/** Bundesland der Steuernummer (`BY`, `NW`, …), leer oder null. */
const taxState: Check = (value) =>
  value === null || value === '' || isGermanState(value)
    ? null
    : 'German state code (BW, BY, BE, BB, HB, HH, HE, MV, NI, NW, RP, SL, SN, ST, SH, TH)';

/** W-IdNr. (§ 139c AO): DE + 9 Ziffern + „-“ + 5 Ziffern, leer oder null. */
const wIdNr: Check = (value) =>
  value === null ||
  value === '' ||
  (typeof value === 'string' && isValidWIdNr(value))
    ? null
    : 'W-IdNr. (DE123456789-00001)';

/** Aenderbar ueber PATCH /organizations/:id, mit grober Formpruefung. */
export const UPDATABLE_ORGANIZATION_SETTINGS: Readonly<Record<string, Check>> =
  {
    currency,
    timezone,
    locale,
    description: string(2000),
    taxId: string(100),
    legalName: string(200),
    taxNumber: string(100),
    taxState,
    wIdNr,
    vatId: string(100),
    vatExempt: boolean,
    address: section,
    contact: section,
    receipt: section,
    legal: section,
    pos: section,
    pfand: section,
    onlineOrdering: section,
    orderFlow: section,
    sumup: section,
    waiters: section,
    eventReminders: section,
  };

/**
 * Abschnitte mit eigenem Endpunkt bzw. nur vom Server geschrieben. Nur zur
 * Dokumentation und fuer Tests — abgelehnt wird jede Aenderung an einem
 * Schluessel, der nicht in UPDATABLE_ORGANIZATION_SETTINGS steht.
 */
export const DEDICATED_ORGANIZATION_SETTINGS = [
  'assistant', // /organizations/:id/assistant
  'integrations', // PATCH /organizations/:id/integrations/:integrationId
  'operatingMode', // PATCH /organizations/:id/operating-mode
  'operatingModeSince',
  'payments',
  'vatStatusHistory', // POST /organizations/:id/vat-status
  'dsfinvk',
  'retention',
  'billing',
  'tse',
  'waiterPinLockedAt',
] as const;

/** Reihenfolge der Schluessel egal, sonst strukturell gleich. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function sameValue(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

/**
 * Prueft `settings` aus dem PATCH-Body und gibt eine neue Kopie mit den
 * aenderbaren Abschnitten zurueck: unveraenderte andere Abschnitte fallen
 * weg, nicht aenderbare oder unbekannte Abschnitte mit neuem Wert und
 * ungueltige Werte enden in 400.
 */
export function filterOrganizationSettingsUpdate(
  incoming: Record<string, unknown> | null | undefined,
  stored: Record<string, unknown> | null | undefined,
  /**
   * Land der Organisation: dann muss die Waehrung dazu passen. Ausser ein
   * Super-Admin hat sie ausdruecklich gesetzt (`settings.currencyOverride`).
   * Ohne Angabe entfaellt die Laenderpruefung.
   */
  organization?: { country: string | null; currencyOverride?: boolean },
): Record<string, unknown> | undefined {
  if (!incoming) return undefined;
  const current = stored ?? {};
  for (const [key, value] of Object.entries(incoming)) {
    const updatable = Object.prototype.hasOwnProperty.call(
      UPDATABLE_ORGANIZATION_SETTINGS,
      key,
    );
    if (value === undefined) continue;
    if (!updatable) {
      // Unveraendert zurueckgeschickt: nichts zu tun.
      if (sameValue(value, current[key])) continue;
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORGANIZATION_SETTING_NOT_UPDATABLE,
        message: `Die Einstellung „${key}“ lässt sich hier nicht ändern.`,
        params: { key },
        details: [{ field: `settings.${key}`, code: 'notUpdatable' }],
      });
    }
    if (sameValue(value, current[key])) continue;
    const problem = UPDATABLE_ORGANIZATION_SETTINGS[key](value);
    if (problem) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORGANIZATION_SETTINGS_INVALID,
        message: `Die Einstellung „${key}“ ist ungültig.`,
        params: { key },
        details: [
          { field: `settings.${key}`, code: 'invalid', expected: problem },
        ],
      });
    }
  }
  const requestedCurrency = incoming.currency;
  if (
    organization &&
    // Deutschland (und ohne Land) bleibt bei EUR, auch mit einem alten Override.
    (!organization.currencyOverride || eurOnlyCountry(organization.country)) &&
    typeof requestedCurrency === 'string' &&
    !sameValue(requestedCurrency, current.currency) &&
    !allowedCurrencies(organization.country).includes(requestedCurrency)
  ) {
    throw new BadRequestException({
      code: ErrorCodes.VALIDATION_ERROR,
      reason: ErrorReasons.CURRENCY_NOT_ALLOWED,
      message:
        'Diese Währung ist für das Land der Organisation nicht zulässig.',
      params: {
        currency: requestedCurrency,
        country: organization.country,
        allowed: allowedCurrencies(organization.country),
      },
      details: [{ field: 'settings.currency', code: 'notAllowed' }],
    });
  }
  const swissVatId = swissVatIdUpdate(
    incoming.vatId,
    current.vatId,
    organization,
  );
  // Nur Schluessel aus der festen Liste uebernehmen. Unveraenderte
  // aenderbare Abschnitte bleiben drin: die Normalisierung danach (z. B.
  // rechtliche Angaben) nimmt denselben Weg wie bisher.
  return Object.fromEntries(
    Object.keys(UPDATABLE_ORGANIZATION_SETTINGS)
      .filter((key) => incoming[key] !== undefined)
      .map((key) => [
        key,
        key === 'vatId' && swissVatId !== undefined
          ? swissVatId
          : key === 'sumup'
            ? withStoredMerchantCurrency(incoming.sumup, current.sumup)
            : incoming[key],
      ]),
  );
}

/**
 * `sumup.merchantCurrency` schreibt nur der Verbindungstest
 * (SumUpService.testConnection). Ein mitgeschickter Wert zaehlt nicht;
 * dasselbe Konto (API-Schluessel und Haendlercode unveraendert) behaelt den
 * gespeicherten, ein anderes Konto verliert ihn bis zum naechsten Test.
 */
function withStoredMerchantCurrency(value: unknown, stored: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const { merchantCurrency: _ignored, ...rest } = value as Record<
    string,
    unknown
  >;
  void _ignored;
  const previous =
    stored && typeof stored === 'object'
      ? (stored as Record<string, unknown>)
      : undefined;
  const sameAccount =
    previous !== undefined &&
    previous.apiKey === rest.apiKey &&
    previous.merchantCode === rest.merchantCode;
  return sameAccount && typeof previous.merchantCurrency === 'string'
    ? { ...rest, merchantCurrency: previous.merchantCurrency }
    : rest;
}

/**
 * MWST-Nummer einer Schweizer Organisation (Design §4b): eine geaenderte,
 * nicht leere `vatId` muss das Format `CHE-123.456.789 MWST` haben (auch
 * `TVA`/`IVA`, nicht `VAT`; ohne Zusatz gilt „MWST“) und wird in dieser
 * Form gespeichert — so steht sie im Bonkopf. Ein unveraenderter Wert wird
 * nicht abgelehnt; ist er eine gueltige Nummer in anderer Schreibweise (z. B.
 * gespeichert ohne Zusatz), wird er dabei in die gedruckte Form gebracht.
 * Gibt die zu speichernde Form zurueck, sonst `undefined` (nichts zu
 * aendern). Andere Laender wie bisher ohne Formatpruefung.
 */
function swissVatIdUpdate(
  value: unknown,
  stored: unknown,
  organization: { country: string | null } | undefined,
): string | undefined {
  if (!organization || !usesSwissVatNumber(organization.country)) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const formatted = swissVatNumber(value);
  if (sameValue(value, stored)) {
    return formatted && formatted !== value ? formatted : undefined;
  }
  if (formatted) return formatted;
  throw new BadRequestException({
    code: ErrorCodes.VALIDATION_ERROR,
    reason: ErrorReasons.ORGANIZATION_SETTINGS_INVALID,
    message:
      'Die MWST-Nummer hat nicht das richtige Format (z. B. CHE-123.456.789 MWST).',
    params: { key: 'vatId' },
    details: [
      {
        field: 'settings.vatId',
        code: 'invalid',
        expected: 'CHE-123.456.789 MWST (TVA, IVA)',
      },
    ],
  });
}

/** Drucker- und Vorlagen-IDs, auf die der Bestellablauf verweist. */
export function orderFlowReferences(orderFlow: unknown): {
  printerIds: string[];
  templateIds: string[];
} {
  const printerIds = new Set<string>();
  const templateIds = new Set<string>();
  if (orderFlow && typeof orderFlow === 'object') {
    for (const part of Object.values(orderFlow as Record<string, unknown>)) {
      if (!part || typeof part !== 'object') continue;
      const { printerId, templateId } = part as Record<string, unknown>;
      if (typeof printerId === 'string' && printerId) printerIds.add(printerId);
      if (typeof templateId === 'string' && templateId) {
        templateIds.add(templateId);
      }
    }
  }
  return { printerIds: [...printerIds], templateIds: [...templateIds] };
}
