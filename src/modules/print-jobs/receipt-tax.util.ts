import { formatMoney, type CurrencyDefinition } from '../../common/currency';
import { type CountryVatRules } from '../../common/vat/country-vat-rules';
import { PaymentMethod } from '../../database/entities/payment.entity';
import {
  depositRateOf,
  roundingRateOf,
  tipByRate,
  type ServiceFeeLine,
} from '../refunds/refund-calc';
import {
  OrderItem,
  OrderItemStatus,
} from '../../database/entities/order-item.entity';

/** Eine MwSt-Zeile je Steuersatz, so wie sie auf dem Bon steht. */
export interface ReceiptTaxLine {
  rate: number;
  net: number;
  tax: number;
  gross: number;
}

export interface ReceiptTax {
  /** Summe aller Steuerbetraege; fehlt, wenn keine MwSt auszuweisen ist. */
  tax_amount?: number;
  /** Nur gesetzt, wenn alle besteuerten Positionen denselben Satz haben. */
  tax_rate?: number;
  tax_lines?: ReceiptTaxLine[];
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * MwSt fuer den Bon aus den Positionen berechnen.
 *
 * Die Preise sind brutto (der Gesamtbetrag ist die Zwischensumme ohne
 * Aufschlag), enthalten ist also `Preis * Satz / (100 + Satz)`. Dieselbe
 * Rechnung liefert ueber `orderTaxTotal` auch `order.taxTotal`; gerechnet
 * wird hier trotzdem aus den Positionen, weil der Bon die Saetze einzeln
 * braucht.
 *
 * - Pfand steckt nicht in `totalPrice` (es liegt in `depositAmount`), gehoert
 *   aber zum Entgelt (Abschn. 10.1 Abs. 8 UStAE): es zaehlt zum Satz seiner
 *   Pfandart (`depositTaxRate`, Snapshot beim Verkauf). Positionen von vor
 *   der Umstellung (2026-11) haben keinen Satz — ihr Pfand bleibt wie
 *   damals nicht steuerbar (0 %), ein Nachdruck sieht also aus wie das
 *   Original.
 * - Ein Rabatt mindert das Entgelt. Er gilt fuer die Waren der Bestellung
 *   (wie `order.total`: Rabatt hoechstens bis zur Zwischensumme, Pfand
 *   bleibt voll), also wird er anteilig auf die Warensaetze verteilt.
 * - Trinkgeld an den umsatzsteuerpflichtigen Verein ist Entgelt
 *   (Abschn. 10.1 Abs. 5 UStAE) und teilt den Satz der Hauptleistung:
 *   anteilig nach den Nettoentgelten der Waren je Satz (`tipByRate`).
 *   Trinkgeld einer angestellten Bedienung (TrinkgeldAN) bleibt aussen vor
 *   (`tip.toClub = false`). Steuerberater 2026-11-10, Fragen 3–5.
 * - Die Servicegebuehr des Shops ist eine eigene Leistung mit eigenem Satz
 *   (`serviceFee`, Standard 19 %); ein Rabatt mindert sie nicht.
 * - Laenderregeln (`rules`, Standard Deutschland): in der Schweiz ist Pfand
 *   kein Entgelt und Trinkgeld steht dem Personal zu — beides bleibt
 *   aussen vor (Design §4a). Positionen mit 0 % bekommen nie eine Zeile.
 * - Die Rundung der Bestellung (`rounding`, CHF auf 0.05, Design §3) zaehlt
 *   zum Satz mit dem groessten Warenanteil (`roundingRateOf`, wie die
 *   Rabatt-Rundung in `orderComposition`); EUR rundet nicht (0).
 * - Steuerbefreite Organisationen (Kleinunternehmer, viele Vereine) duerfen
 *   keine MwSt ausweisen. Wie bei `TaxRatesService.allowedFor` gilt nur ein ausdrueckliches
 *   `vatExempt: false` als steuerpflichtig.
 */
export type ReceiptTaxItem = Pick<
  OrderItem,
  'totalPrice' | 'taxRate' | 'status'
> &
  Partial<Pick<OrderItem, 'quantity' | 'depositAmount' | 'depositTaxRate'>>;

/** § 19-Hinweis auf jedem Beleg eines Kleinunternehmers (§ 34a UStDV). */
export const VAT_EXEMPT_NOTICE =
  'Steuerfrei nach § 19 Abs. 1 UStG (Kleinunternehmer)';

/**
 * Hinweis fuer steuerbefreite Organisationen ausserhalb Deutschlands: ohne
 * Bezug auf deutsches Recht (die Belege sind deutschsprachig).
 */
export const VAT_EXEMPT_NOTICE_NEUTRAL =
  'Steuerbefreit – keine Umsatzsteuer ausgewiesen';

/**
 * `vat_exempt_notice` fuer Bon und Gegenbeleg: bei steuerbefreiten
 * deutschen Organisationen (nur ein ausdrueckliches `vatExempt: false` ist
 * steuerpflichtig; ohne Land gilt Deutschland) immer, sonst nichts (§ 6
 * Satz 1 Nr. 5 KassenSichV, AEAO zu § 146a Nr. 2.4.4 Nr. 5, § 34a UStDV).
 * Nie Steuerbetraege (§ 14c UStG). Ausserhalb Deutschlands gilt § 19 UStG
 * nicht: andere Laender bekommen einen neutralen Hinweis, eine nicht
 * eingetragene Schweizer Organisation keinen — sie darf gar nicht auf die
 * MWST hinweisen (Art. 27 MWSTG, Design §4b).
 */
export function vatExemptNotice(
  vatExempt: boolean | undefined,
  country: string | null | undefined,
): {
  vat_exempt_notice?: string;
} {
  if (vatExempt === false) return {};
  const code = (country || 'DE').trim().toUpperCase();
  if (code === 'DE') return { vat_exempt_notice: VAT_EXEMPT_NOTICE };
  if (code === 'CH') return {};
  return { vat_exempt_notice: VAT_EXEMPT_NOTICE_NEUTRAL };
}

/**
 * `tax_label` im Druckauftrag: das Wort in „enth. MwSt 19 %“. In der
 * Schweiz heisst die Steuer „MWST“ (Art. 26 MWSTG, ESTV), sonst „MwSt“.
 */
export function receiptTaxLabel(
  country: string | null | undefined,
): 'MwSt' | 'MWST' {
  return (country ?? '').trim().toUpperCase() === 'CH' ? 'MWST' : 'MwSt';
}

export function buildReceiptTax(
  items: ReceiptTaxItem[],
  discountAmount: number | null | undefined,
  vatExempt: boolean | undefined,
  /** Regeln des Landes der Organisation (`vatRulesFor(org.country)`). */
  rules: CountryVatRules,
  /** Trinkgeld der Bestellung; `toClub` = TrinkgeldAG (Entgelt). */
  tip: { amount: number | null | undefined; toClub: boolean } | null = null,
  /** Servicegebuehr (Shop) mit eigenem Satz. */
  serviceFee: ServiceFeeLine | null = null,
  /** Rundung der Bestellung (`order.roundingAmount`, CHF 0.05; EUR 0). */
  rounding = 0,
): ReceiptTax {
  if (vatExempt !== false) return {};

  const grossByRate = new Map<number, number>();
  const depositByRate = new Map<number, number>();
  let subtotal = 0;
  for (const item of items) {
    if (item.status === OrderItemStatus.CANCELLED) continue;
    const gross = Number(item.totalPrice) || 0;
    const rate = Number(item.taxRate) || 0;
    subtotal += gross;
    grossByRate.set(rate, (grossByRate.get(rate) ?? 0) + gross);
    const deposit = rules.pfandTaxable
      ? (Number(item.depositAmount) || 0) * (item.quantity ?? 0)
      : 0;
    if (deposit) {
      const depositRate = depositRateOf(item);
      depositByRate.set(
        depositRate,
        (depositByRate.get(depositRate) ?? 0) + deposit,
      );
    }
  }

  const discount = Math.min(Math.max(Number(discountAmount) || 0, 0), subtotal);
  const factor = subtotal > 0 ? (subtotal - discount) / subtotal : 0;

  // Trinkgeld an den Verein anteilig auf die Warensaetze (nach Rabatt).
  const tipByRateEuro = new Map<number, number>();
  const tipCents = Math.round((Number(tip?.amount) || 0) * 100);
  if (rules.tipsTaxable && tip?.toClub && tipCents > 0) {
    const goodsCents = new Map<number, number>();
    for (const [rate, gross] of grossByRate) {
      goodsCents.set(rate, Math.round(gross * factor * 100));
    }
    for (const [rate, value] of tipByRate(goodsCents, tipCents)) {
      tipByRateEuro.set(rate, value / 100);
    }
  }

  const feeByRate = new Map<number, number>();
  if (serviceFee && serviceFee.amount > 0) {
    feeByRate.set(serviceFee.rate, serviceFee.amount);
  }

  const rates = new Set([
    ...grossByRate.keys(),
    ...depositByRate.keys(),
    ...tipByRateEuro.keys(),
    ...feeByRate.keys(),
  ]);

  // Rundung (vor Trinkgeld) zum groessten Warenanteil — dieselbe Regel wie
  // die Rabatt-Rundung in `orderComposition` (Cent nach Rabatt, Gleichstand:
  // erste Position; Pfand und Gebuehr zaehlen nicht), damit Bon, `taxTotal`
  // und Erstattung dieselbe Zuordnung haben. Ist der Satz 0 %, traegt die
  // Rundung keine Steuer.
  const roundingByRate = new Map<number, number>();
  const roundingAmount = Number(rounding) || 0;
  if (roundingAmount !== 0) {
    const target = roundingRateOf(items, discountAmount);
    if (target !== undefined) roundingByRate.set(target, roundingAmount);
  }

  const lines: ReceiptTaxLine[] = [...rates]
    // Positionen mit 0 % tragen keine Steuer und brauchen keine eigene Zeile.
    .filter((rate) => rate > 0)
    .sort((a, b) => b - a)
    .map((rate) => {
      const gross = round2(
        (grossByRate.get(rate) ?? 0) * factor +
          (depositByRate.get(rate) ?? 0) +
          (tipByRateEuro.get(rate) ?? 0) +
          (feeByRate.get(rate) ?? 0) +
          (roundingByRate.get(rate) ?? 0),
      );
      const tax = round2((gross * rate) / (100 + rate));
      return { rate, net: round2(gross - tax), tax, gross };
    })
    .filter((line) => line.gross > 0);

  if (lines.length === 0) return {};

  return {
    tax_amount: round2(lines.reduce((acc, line) => acc + line.tax, 0)),
    tax_rate: lines.length === 1 ? lines[0].rate : undefined,
    tax_lines: lines,
  };
}

/**
 * Satz einer Position fuer den Druck (z. B. Gegenbeleg). In der Schweiz
 * zeigt eine ausgenommene Position (0 %) keinen Satz — ein gedruckter Satz
 * gilt als Option fuer die Versteuerung (Art. 22 MWSTG). Sonst der Satz.
 */
export function printableItemRate(
  rate: number | string | null | undefined,
  rules: CountryVatRules,
): number | undefined {
  const value = Number(rate) || 0;
  if (value === 0 && !rules.exemptPrintsRate) return undefined;
  return value;
}

/**
 * Rueckgeld einer Barzahlung. Nur bekannt, wenn die Kasse den erhaltenen
 * Betrag mitgeschickt hat (`payment.metadata.amountReceived`).
 */
export function cashChange(
  paymentMethod: string,
  amount: number,
  amountReceived: unknown,
): number | undefined {
  if (paymentMethod !== (PaymentMethod.CASH as string)) return undefined;
  if (typeof amountReceived !== 'number' || !Number.isFinite(amountReceived)) {
    return undefined;
  }
  const change = round2(amountReceived - Number(amount));
  return change > 0 ? change : undefined;
}

/**
 * Metadaten fuer eine neue Zahlung: bei Barzahlung den erhaltenen Betrag
 * festhalten, damit der Bon (auch beim Nachdruck) das Rueckgeld kennt.
 * Weniger als den Zahlbetrag zu erhalten ergibt kein Rueckgeld — dann wird
 * auch nichts gespeichert.
 */
export function cashReceivedMetadata(
  paymentMethod: string,
  amount: number,
  amountReceived: number | undefined,
): { amountReceived?: number } {
  if (paymentMethod !== (PaymentMethod.CASH as string)) return {};
  if (typeof amountReceived !== 'number' || !Number.isFinite(amountReceived)) {
    return {};
  }
  if (amountReceived < Number(amount)) return {};
  return { amountReceived: round2(amountReceived) };
}

/**
 * `order.taxTotal` — dieselbe Rechnung wie auf dem Bon, damit Beleg und
 * gespeicherte Summe nicht auseinanderlaufen koennen: im Bruttopreis
 * enthaltene Steuer je Satz, Rabatt anteilig, Pfand mit dem Satz seiner
 * Pfandart (Bestand: 0 %; Schweiz: gar nicht), Servicegebuehr mit ihrem
 * Satz, Trinkgeld aussen vor, und 0 fuer jede Organisation, die nicht
 * ausdruecklich `vatExempt: false` hat.
 */
export function orderTaxTotal(
  items: ReceiptTaxItem[],
  discountAmount: number | null | undefined,
  vatExempt: boolean | undefined,
  /** Regeln des Landes der Organisation (`vatRulesFor(org.country)`). */
  rules: CountryVatRules,
  serviceFee: ServiceFeeLine | null = null,
  /** Rundung der Bestellung (`order.roundingAmount`), zum groessten Anteil. */
  rounding = 0,
): number {
  return (
    buildReceiptTax(
      items,
      discountAmount,
      vatExempt,
      rules,
      null,
      serviceFee,
      rounding,
    ).tax_amount ?? 0
  );
}

/** Wertmarken-Anteil einer Zahlung (Schnappschuss `payments.token_lines`). */
export interface ReceiptTokenLine {
  name: string;
  kind: 'multi_purpose' | 'single_purpose';
  unitValue: number;
  count: number;
  amount: number;
  vatRate?: number | null;
}

/**
 * MwSt-Zeilen ohne den Teil, den Einzweckgutscheine bezahlt haben: deren
 * Steuer stand schon auf dem Beleg des Markenverkaufs (§ 3 Abs. 14 UStG).
 * Mehrzweckgutscheine aendern nichts — die Steuer entsteht mit dieser
 * Einloesung zum Satz der Ware.
 */
export function withoutSinglePurposeTax(
  tax: ReceiptTax,
  tokens: ReceiptTokenLine[],
): ReceiptTax {
  const reduce = new Map<number, number>();
  for (const t of tokens) {
    if (t.kind !== 'single_purpose' || !t.vatRate) continue;
    reduce.set(
      Number(t.vatRate),
      (reduce.get(Number(t.vatRate)) ?? 0) + Number(t.amount),
    );
  }
  if (reduce.size === 0 || !tax.tax_lines) return tax;
  const lines = tax.tax_lines
    .map((line) => {
      const minus = reduce.get(line.rate) ?? 0;
      if (!minus) return line;
      const gross = round2(Math.max(0, line.gross - minus));
      const t = round2((gross * line.rate) / (100 + line.rate));
      return { rate: line.rate, gross, tax: t, net: round2(gross - t) };
    })
    .filter((line) => line.gross > 0);
  if (lines.length === 0) return {};
  return {
    tax_amount: round2(lines.reduce((acc, line) => acc + line.tax, 0)),
    tax_rate: lines.length === 1 ? lines[0].rate : undefined,
    tax_lines: lines,
  };
}

/** `3 x 2-€-Marke` (Bruchteile mit Komma, bei Aufteilung auf Bestellungen). */
export function tokenCountLabel(count: number): string {
  const rounded = Math.round(Number(count) * 1000) / 1000;
  return Number.isInteger(rounded)
    ? String(rounded)
    : String(rounded).replace('.', ',');
}

/**
 * Zeilen „bezahlt mit Wertmarken“ fuer Bon und digitalen Beleg sowie der
 * Hinweis zur Steuer (Steuerberater 2026-11-10, Frage 13). In der Schweiz
 * in den Begriffen der ESTV (Wertgutschein/Leistungsgutschein, „MWST“,
 * ohne deutsche Paragraphen); nicht eingetragene Organisationen bekommen
 * wie ueberall keinen Hinweis (Design §4b).
 */
export function receiptTokenBlock(
  tokens: ReceiptTokenLine[],
  vatExempt: boolean | undefined,
  currency: CurrencyDefinition,
  /** Land der Organisation (Begriffe der Steuer, z. B. „MWST“). */
  country: string | null | undefined,
): {
  tokens?: {
    label: string;
    name: string;
    count: number;
    count_label: string;
    unit_value: number;
    amount: number;
  }[];
  token_amount?: number;
  token_note?: string;
} {
  const lines = tokens.filter((t) => Number(t.amount) > 0);
  if (lines.length === 0) return {};
  const euro = (v: number) => formatMoney(v, currency, 'ascii');
  const single = lines.some((t) => t.kind === 'single_purpose');
  const multi = lines.some((t) => t.kind !== 'single_purpose');
  const swiss = receiptTaxLabel(country) === 'MWST';
  const notes: string[] = [];
  if (vatExempt === false && multi)
    notes.push(
      swiss
        ? 'Wertmarken (Wertgutschein): MWST mit dieser Einloesung.'
        : 'Wertmarken (Mehrzweck-Gutschein): USt mit dieser Einloesung.',
    );
  if (vatExempt === false && single)
    notes.push(
      swiss
        ? 'Leistungsgutscheine: MWST bereits beim Kauf ausgewiesen.'
        : 'Einzweck-Wertmarken: USt bereits beim Kauf der Marken ausgewiesen.',
    );
  return {
    tokens: lines.map((t) => ({
      label: `${tokenCountLabel(t.count)} x ${euro(t.unitValue)} ${t.name}`,
      name: t.name,
      count: Number(t.count),
      count_label: tokenCountLabel(t.count),
      unit_value: Number(t.unitValue),
      amount: round2(Number(t.amount)),
    })),
    token_amount: round2(lines.reduce((s, t) => s + Number(t.amount), 0)),
    ...(notes.length ? { token_note: notes.join(' ') } : {}),
  };
}
