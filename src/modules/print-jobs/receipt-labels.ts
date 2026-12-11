import {
  swissVatNumber,
  usesSwissVatNumber,
} from '../../common/vat/vat-number';
import type { OrganizationSettings } from '../../database/entities/organization.entity';

/**
 * Zahlart auf Bon und Gegenbeleg. Der Bon ist deutsch (wie die
 * Vorlagen); der Druckauftrag traegt daneben weiter den Rohwert
 * `payment_method`, damit eigene Vorlagen danach verzweigen koennen.
 */
export const PAYMENT_LABELS: Readonly<Record<string, string>> = {
  cash: 'Bar',
  card: 'Karte',
  sumup_terminal: 'Karte (SumUp)',
  sumup_online: 'Online (SumUp)',
  // Nachdruck frueherer PayPal-Zahlungen (Anbindung seit 1.8 entfernt).
  paypal: 'PayPal',
  google_pay: 'Google Pay',
  apple_pay: 'Apple Pay',
  tokens: 'Wertmarken',
  // Testzahlungen: simuliert, ausdruecklich ohne Geld.
  test_cash: 'Bar (Test – kein Geld)',
  test_card: 'Karte (Test – kein Geld)',
};

/** Anzeigename einer Zahlart; Unbekanntes bleibt wie geliefert. */
export function paymentMethodLabel(
  method: string | null | undefined,
): string | undefined {
  if (!method) return undefined;
  return PAYMENT_LABELS[method] ?? method;
}

/**
 * Anschrift im Bonkopf: „Straße, PLZ Ort“ aus den vorhandenen Teilen.
 * Fehlende oder leere Teile fallen weg (keine „undefined“ und keine
 * verwaisten Kommas); ohne jeden Teil `undefined`, dann druckt die Vorlage
 * keine Zeile.
 */
export function formatOrganizationAddress(
  address:
    | Partial<NonNullable<OrganizationSettings['address']>>
    | null
    | undefined,
): string | undefined {
  if (!address || typeof address !== 'object') return undefined;
  const part = (value: unknown) =>
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  const street = part(address.street);
  const place = [part(address.zip), part(address.city)]
    .filter(Boolean)
    .join(' ');
  const text = [street, place].filter(Boolean).join(', ');
  return text || undefined;
}

/**
 * MWST-Nummer fuer den Bonkopf (Art. 26 Abs. 2 lit. a MWSTG): nur bei
 * Schweizer Organisationen, die ausdruecklich steuerpflichtig sind
 * (`vatExempt: false`) und eine `vatId` haben — gueltige Nummern in der
 * Form `CHE-123.456.789 MWST`, sonst wie gespeichert. Nicht eingetragene
 * Organisationen duerfen nicht auf die MWST hinweisen (Art. 27). Deutsche
 * Bons drucken keine Nummer (unveraendert).
 */
function receiptVatNumber(org: {
  country?: string | null;
  settings?: Partial<OrganizationSettings> | null;
}): string | undefined {
  if (!usesSwissVatNumber(org.country)) return undefined;
  if (org.settings?.vatExempt !== false) return undefined;
  const raw = (org.settings as { vatId?: unknown } | null | undefined)?.vatId;
  const vatId = typeof raw === 'string' ? raw.trim() : '';
  if (!vatId) return undefined;
  return swissVatNumber(vatId) ?? vatId;
}

/** `organization`-Block im Druckauftrag (Kopf von Bon und Gegenbeleg). */
export function organizationPrintBlock(org: {
  name: string;
  country?: string | null;
  settings?: Partial<OrganizationSettings> | null;
}): { name: string; address?: string; phone?: string; vat_number?: string } {
  const phone = org.settings?.contact?.phone?.trim();
  const vatNumber = receiptVatNumber(org);
  return {
    name: org.name,
    address: formatOrganizationAddress(org.settings?.address),
    phone: phone || undefined,
    ...(vatNumber ? { vat_number: vatNumber } : {}),
  };
}
