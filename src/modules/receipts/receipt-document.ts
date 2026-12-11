import {
  currencyOf,
  formatMoney,
  type CurrencyDefinition,
} from '../../common/currency';
import type { TsePrintBlock } from '../tse/tse-view';
import type { ReceiptTaxLine } from '../print-jobs/receipt-tax.util';

/**
 * Digitaler Kassenbeleg: dieselben Angaben wie der gedruckte Bon
 * (`receipt`-Vorlage), gebaut aus demselben Druckauftrag
 * (`OrderPrintService.receiptPayload`). So koennen gedruckter und digitaler
 * Beleg nicht auseinanderlaufen.
 *
 * Bewusst NICHT enthalten (keine personenbezogenen Daten auf einer per Link
 * erreichbaren Seite): Name des Gastes (`customer_name`), Hinweise zu
 * Positionen (`notes`, Freitext der Bestellung). Die Bedienung steht nur
 * drauf, wenn die Bon-Vorlage der Organisation sie auch druckt.
 */
export interface ReceiptDocumentLine {
  quantity: number;
  name: string;
  total: number;
}

export interface ReceiptDocument {
  orderId: string;
  orderNumber: string;
  dailyNumber: number | null;
  /** Datum auf dem Bon (Anlage der Bestellung, wie gedruckt), ISO 8601. */
  createdAt: string | null;
  isTest: boolean;
  /** ISO-Code der Waehrung des Belegs (Waehrung der Organisation). */
  currency: string;
  organization: {
    name: string;
    address: string | null;
    phone: string | null;
    /** MWST-Nummer eingetragener Schweizer Organisationen (Art. 26 MWSTG). */
    vatNumber?: string | null;
  };
  tableNumber: string | null;
  /** Nur, wenn die Bon-Vorlage „Bedienung“ druckt. */
  waiterName: string | null;
  items: ReceiptDocumentLine[];
  subtotal: number | null;
  discount: number | null;
  pfand: number | null;
  /** Trinkgeld (steckt in `total`; an den Verein auch in der MwSt). */
  tip: number | null;
  /** Servicegebuehr (Shop), eigene Leistung, steckt in `total`. */
  serviceFee?: number | null;
  /** MwSt je Satz; leer bei steuerbefreiten Organisationen (§ 19 UStG). */
  taxLines: ReceiptTaxLine[];
  /** Kleinunternehmer: Hinweis auf die Steuerbefreiung (§ 34a UStDV). */
  vatExemptNotice: string | null;
  /** Steuerwort der MwSt-Zeilen: „MWST“ in der Schweiz; fehlt: „MwSt“. */
  taxLabel?: string;
  /** Rundung (CHF 0.05), steckt in `total`; fehlt, wenn 0 (immer bei EUR). */
  rounding?: number;
  total: number;
  /** Mit Wertmarken bezahlt: „3 x 2,00 EUR 2-€-Marke“ je Typ, Hinweis zur USt. */
  tokens?: { label: string; amount: number }[];
  tokenNote?: string | null;
  payment: {
    method: string | null;
    label: string | null;
    paidAmount: number | null;
    change: number | null;
  };
  /** TSE-Angaben wie auf dem Bon (null ohne Cloud-TSE). */
  tse: TsePrintBlock | null;
}

const num = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const str = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

/**
 * Druckauftrag des Kassenbons → digitaler Beleg. `showWaiter`: druckt die
 * Bon-Vorlage der Organisation die Bedienung?
 */
export function receiptDocumentFromPayload(
  payload: Record<string, unknown>,
  options: { showWaiter: boolean },
): ReceiptDocument {
  const org = (payload.organization ?? {}) as {
    name?: string;
    address?: string;
    phone?: string;
    vat_number?: string;
  };
  const vatNumber = str(org.vat_number);
  const taxLabel = str(payload.tax_label);
  const items = Array.isArray(payload.items)
    ? (payload.items as Record<string, unknown>[])
    : [];
  // `currency_code` (Code); `currency` ist im Druckauftrag die Definition.
  const descriptor = payload.currency as { code?: unknown } | null | undefined;
  const currency = currencyOf(
    str(payload.currency_code) ??
      (descriptor && typeof descriptor === 'object'
        ? str(descriptor.code)
        : null),
  );
  const discount = num(payload.discount_amount);
  const pfand = num(payload.pfand_total);
  const tip = num(payload.tip_amount);
  const serviceFee = num(payload.service_fee);
  const change = num(payload.change);
  const rounding = num(payload.rounding_amount);
  return {
    orderId: str(payload.order_id) ?? '',
    orderNumber: str(payload.order_number) ?? '',
    dailyNumber: num(payload.daily_number),
    createdAt: iso(payload.created_at),
    isTest: payload.is_test === true,
    currency: currency.code,
    organization: {
      name: str(org.name) ?? 'OpenEOS',
      address: str(org.address),
      phone: str(org.phone),
      ...(vatNumber ? { vatNumber } : {}),
    },
    tableNumber: str(payload.table_number),
    waiterName: options.showWaiter ? str(payload.waiter_name) : null,
    items: items.map((it) => ({
      quantity: Number(it.quantity) || 0,
      name: str(it.name) ?? '',
      total: num(it.total) ?? 0,
    })),
    subtotal: num(payload.subtotal),
    discount: discount && discount > 0 ? discount : null,
    pfand: pfand && pfand > 0 ? pfand : null,
    tip: tip && tip > 0 ? tip : null,
    serviceFee: serviceFee && serviceFee > 0 ? serviceFee : null,
    taxLines: Array.isArray(payload.tax_lines)
      ? (payload.tax_lines as ReceiptTaxLine[])
      : [],
    vatExemptNotice: str(payload.vat_exempt_notice),
    ...(taxLabel ? { taxLabel } : {}),
    ...(rounding ? { rounding } : {}),
    total: num(payload.total) ?? 0,
    ...(Array.isArray(payload.tokens) && payload.tokens.length > 0
      ? {
          tokens: (payload.tokens as Record<string, unknown>[]).map((t) => ({
            label: tokenLabel(str(t.label) ?? '', currency),
            amount: num(t.amount) ?? 0,
          })),
          // Der Bon druckt ohne Umlaute; digital mit.
          tokenNote:
            str(payload.token_note)?.replace(/Einloesung/g, 'Einlösung') ??
            null,
        }
      : {}),
    payment: {
      method: str(payload.payment_method),
      label: str(payload.payment_label) ?? str(payload.payment_method),
      paidAmount: num(payload.paid_amount),
      change: change && change > 0 ? change : null,
    },
    tse: (payload.tse as TsePrintBlock | null | undefined) ?? null,
  };
}

/** Bon druckt „2,00 EUR“; digital steht das Waehrungszeichen („2,00 €“). */
function tokenLabel(label: string, currency: CurrencyDefinition): string {
  return currency.ascii === currency.symbol
    ? label
    : label.replace(` ${currency.ascii} `, ` ${currency.symbol} `);
}

/**
 * „12,50 €“ bzw. „CHF 12.50“ wie auf dem Bon, je Waehrung (fehlt: EUR).
 * Zahl und Zeichen mit geschuetztem Leerzeichen (U+00A0), wie bisher
 * `Intl.NumberFormat('de-DE')`: EUR bleibt Byte fuer Byte gleich. Der Druck
 * macht daraus ein normales Leerzeichen (`printableText`).
 */
export function euro(
  value: number,
  currencyCode: string | null | undefined,
): string {
  return formatMoney(value, currencyOf(currencyCode)).replace(' ', '\u00a0');
}

/** „11.11.2026 14:05“ in der Zeitzone der Organisation. */
export function receiptDateTime(
  value: string | null,
  timeZone = 'Europe/Berlin',
): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('de-DE', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('day')}.${get('month')}.${get('year')} ${get('hour')}:${get('minute')}`;
}

/** „19 %“ bzw. „7 %“ (ohne „,0“). */
export function ratePercent(rate: number): string {
  return `${Number.isInteger(rate) ? rate : String(rate).replace('.', ',')} %`;
}
