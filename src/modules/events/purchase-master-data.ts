import {
  isGermanState,
  isWellFormedGermanTaxNumber,
  normalizeWIdNr,
  parseGermanTaxNumber,
  type GermanState,
} from '../../common/utils/german-tax-number';
import {
  swissVatNumber,
  usesSwissVatNumber,
} from '../../common/vat/vat-number';
import type { Organization } from '../../database/entities/organization.entity';
import { missingMasterData } from '../dsfinvk/dsfinvk-master';

/**
 * Pflichtangaben beim Kauf einer Veranstaltung (Entscheidung 2026-11-04):
 * Die Registrierung bleibt schlank; erst beim Freischalten fragt der Dialog,
 * was fehlt — immer offizieller Name und Rechnungsanschrift, bei deutschen
 * Organisationen mit Cloud-TSE zusaetzlich Steuernummer oder USt-IdNr.
 * (dieselben Felder wie Einstellungen → Steuerangaben, dieselbe Regel wie
 * `TSE_MASTER_DATA_REQUIRED`).
 *
 * Mitteilung nach § 146a Abs. 4 AO (Entscheidung 2026-11-30): bei einem
 * Kauf mit Cloud-TSE in Deutschland ist die **Steuernummer** Pflicht (die
 * USt-IdNr. ersetzt sie nicht, AEAO zu § 146a Nr. 1.16.2), im
 * Laenderformat mit **Bundesland** (beim 13-stelligen Format ergibt es sich
 * selbst), und der **Auftrag zur Uebermittlung** muss erteilt sein.
 * Seit 2026-12-01 gilt das auch nach einem Widerruf: Ist der Auftrag nicht
 * (mehr) erteilt — nie erteilt oder widerrufen —, fragt der naechste Kauf
 * mit Cloud-TSE erneut. Widerrufen bleibt in den Einstellungen moeglich;
 * bis zur erneuten Erteilung meldet der Verein selbst.
 */
export type PurchaseMasterDataField =
  | 'legalName'
  | 'street'
  | 'zip'
  | 'city'
  | 'taxNumber'
  | 'taxState'
  | 'vatId'
  | 'transmissionMandate';

export interface PurchaseMasterDataValues {
  legalName: string;
  street: string;
  zip: string;
  city: string;
  taxNumber: string;
  /** Bundesland der Steuernummer (`BY`, `NW`, …) oder leer. */
  taxState: string;
  /** 13-stelliges ELSTER-Format, wenn bestimmbar. */
  taxNumberElster: string | null;
  vatId: string;
  /** Wirtschafts-Identifikationsnummer (optional). */
  wIdNr: string;
}

/** Stand des Auftrags zur Uebermittlung (siehe TaxNotificationMandateService). */
export type MandateStatus = 'none' | 'granted' | 'revoked';

type OrgLike = Pick<Organization, 'name' | 'country' | 'settings'> & {
  billingAddress: Organization['billingAddress'];
};

type SettingsLike = {
  legalName?: unknown;
  taxNumber?: unknown;
  taxState?: unknown;
  wIdNr?: unknown;
  vatId?: unknown;
  contact?: { address?: unknown; zipCode?: unknown; city?: unknown };
  address?: { street?: unknown; zip?: unknown; city?: unknown };
};

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * USt-IdNr. ohne Leerzeichen, in Grossbuchstaben (wie gespeichert). Eine
 * gueltige Schweizer MWST-Nummer (Organisation in CH) in der gedruckten
 * Form `CHE-123.456.789 MWST`.
 */
export function normalizeVatId(value: string, country?: string | null): string {
  if (usesSwissVatNumber(country)) {
    const swiss = swissVatNumber(value);
    if (swiss) return swiss;
  }
  return value.replace(/\s+/g, '').toUpperCase();
}

/**
 * USt-IdNr. nach dem Land der Organisation. Schweiz: MWST-Nummer
 * `CHE-123.456.789 MWST` (auch `TVA`/`IVA`, nicht `VAT`; ohne Zusatz gilt
 * „MWST“). Sonst wie bisher:
 * DE + 9 Ziffern; andere Laender: 2 Buchstaben + 2–13 Zeichen.
 */
export function isValidVatId(
  value: string,
  country: string | null | undefined,
): boolean {
  if (usesSwissVatNumber(country)) return swissVatNumber(value) !== null;
  const vat = normalizeVatId(value);
  if (!vat) return false;
  if (vat.startsWith('DE')) return /^DE\d{9}$/.test(vat);
  return /^[A-Z]{2}[0-9A-Z]{2,13}$/.test(vat);
}

/**
 * Deutsche Steuernummer: Ziffern mit Schraegstrichen, Leerzeichen, Punkten
 * oder Bindestrichen — 10/11 Ziffern im Laenderformat oder 13 Ziffern im
 * bundeseinheitlichen ELSTER-Format (seit 2026-11-30; vorher 10–13).
 */
export function isValidTaxNumber(value: string): boolean {
  return isWellFormedGermanTaxNumber(value);
}

/** Bundesland aus den Einstellungen (`settings.taxState`), sonst null. */
export function taxStateOf(settings: unknown): GermanState | null {
  const value = (settings as SettingsLike | null)?.taxState;
  return isGermanState(value) ? value : null;
}

/**
 * Die Werte, die der Dialog vorbelegt. Offizieller Name: Steuerangaben,
 * sonst der Rechnungsempfaenger einer frueheren Bestellung auf Rechnung.
 * Anschrift: Rechnungsanschrift, sonst die Anschrift der Organisation.
 */
export function purchaseMasterDataOf(org: OrgLike): PurchaseMasterDataValues {
  const s = (org.settings ?? {}) as SettingsLike;
  const billing = org.billingAddress;
  return {
    legalName:
      text(s.legalName) || text(billing?.company) || text(billing?.name),
    street:
      text(billing?.street) ||
      text(s.contact?.address) ||
      text(s.address?.street),
    zip: text(billing?.zip) || text(s.contact?.zipCode) || text(s.address?.zip),
    city: text(billing?.city) || text(s.contact?.city) || text(s.address?.city),
    taxNumber: text(s.taxNumber),
    taxState: taxStateOf(s) ?? '',
    taxNumberElster:
      parseGermanTaxNumber(text(s.taxNumber), taxStateOf(s)).federal ?? null,
    vatId: normalizeVatId(text(s.vatId), org.country),
    wIdNr: normalizeWIdNr(text(s.wIdNr)),
  };
}

/**
 * Was vor dem Kauf fehlt. `withTse`: die Freischaltung bringt die
 * Cloud-TSE mit (DE, „Alle Funktionen“ oder Bestand mit „Ja“) — dann auch
 * die Anschrift der Organisation (DSFinV-K-Stammdaten) und in Deutschland
 * die Steuernummer (mit Bundesland beim Laenderformat) und der Auftrag zur
 * Uebermittlung (`mandate`; ohne Angabe nicht geprueft). Andere Laender:
 * Steuernummer oder USt-IdNr. wie bisher.
 */
export function missingPurchaseMasterData(
  org: OrgLike,
  options: { withTse: boolean; mandate?: MandateStatus },
): PurchaseMasterDataField[] {
  const s = (org.settings ?? {}) as SettingsLike;
  const billing = org.billingAddress;
  const legalName =
    text(s.legalName) || text(billing?.company) || text(billing?.name);
  const missing = new Set<PurchaseMasterDataField>();
  if (!legalName) missing.add('legalName');
  if (!text(billing?.street)) missing.add('street');
  if (!text(billing?.zip)) missing.add('zip');
  if (!text(billing?.city)) missing.add('city');

  if (options.withTse) {
    for (const field of missingMasterData({
      name: org.name,
      settings: org.settings,
      country: org.country,
    })) {
      if (field !== 'taxNumber') missing.add(field as PurchaseMasterDataField);
    }
    const taxNumber = text(s.taxNumber);
    const vatId = normalizeVatId(text(s.vatId), org.country);
    const german = (org.country ?? 'DE').toUpperCase() === 'DE';
    const vatOk = vatId && isValidVatId(vatId, org.country);
    if (german) {
      // Steuernummer ist Pflicht, die USt-IdNr. ersetzt sie nicht.
      const parsed = parseGermanTaxNumber(taxNumber, taxStateOf(s));
      if (!taxNumber || parsed.problem === 'format') missing.add('taxNumber');
      else if (parsed.problem) missing.add('taxState');
      // Nie erteilt oder widerrufen: der Kauf fragt erneut (seit 2026-12-01).
      if (options.mandate !== undefined && options.mandate !== 'granted') {
        missing.add('transmissionMandate');
      }
    } else if (!taxNumber && !vatOk) {
      missing.add('taxNumber');
    }
    if (vatId && !vatOk) missing.add('vatId');
  }
  const order: PurchaseMasterDataField[] = [
    'legalName',
    'street',
    'zip',
    'city',
    'taxNumber',
    'taxState',
    'vatId',
    'transmissionMandate',
  ];
  return order.filter((field) => missing.has(field));
}
