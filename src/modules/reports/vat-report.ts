import type { PfandReturnLine } from '../../database/entities/pfand-return.entity';
import { legacyCentsOf } from '../pfand-types/pfand-legacy-balance';
import {
  mapSum,
  pfandFromRecord,
  rateMapFrom,
  roundingRateOf,
  tipByRate,
} from '../refunds/refund-calc';

/**
 * Umsatz und Umsatzsteuer je Steuersatz (Bericht „Umsatzsteuer“).
 *
 * Pfand gehoert zum Entgelt (Abschn. 10.1 Abs. 8 UStAE) und steht deshalb
 * beim Satz seiner Pfandart; eine Pfand-Rueckgabe mindert das Entgelt zum
 * selben Satz (§ 17 UStG). Beides wird je Satz getrennt ausgewiesen, damit
 * nachvollziehbar bleibt, was Ware und was Pfand ist:
 *
 *   Ware + Pfand − Pfand-Rueckgaben = Brutto je Satz → enthaltene USt
 *
 * Buchungen von vor der Umstellung (2026-11) haben fuer Pfand keinen Satz
 * gespeichert; sie stehen — wie damals auf Bon, TSE und im Bericht — bei
 * 0 % (nicht steuerbar).
 *
 * Trinkgeld an den Verein (TrinkgeldAG) ist Entgelt und steht anteilig
 * beim Satz der Ware seiner Bestellung (Steuerberater 2026-11-10, Frage 3);
 * Trinkgeld angestellter Bedienungen (TrinkgeldAN) ist kein Entgelt und
 * steht nur nachrichtlich in `employeeTips`.
 * Steuerbefreite Organisationen (Kleinunternehmer, `vatExempt !== false`)
 * weisen keine Umsatzsteuer aus: alle Betraege stehen dann bei 0 % ohne
 * Steuer.
 *
 * Schweiz (`vatRulesFor('CH')`, Design §4a): Pfand ist kein Entgelt
 * (Art. 18 Abs. 2 lit. h MWSTG) und steht nicht in diesen Zahlen — der
 * Verkaufsbericht zeigt es als eingenommen/ausgezahlt/offen. Trinkgeld
 * steht dem Personal zu (BI 08 Ziff. 8.3) und steht nur nachrichtlich in
 * `employeeTips`. Die Rundung der Bestellung (CHF 0.05) steht wie auf dem
 * Bon beim groessten Warenanteil (`roundingCentsByRate`).
 */
export interface VatReportRow {
  /** Steuersatz in Prozent (0 = nicht steuerbar / steuerbefreit). */
  rate: number;
  /** Warenwert brutto (nach Rabatt, Erstattungen ab). */
  goods: number;
  /** Pfand brutto aus Verkaeufen (Erstattungen ab). */
  deposits: number;
  /** Pfand-Rueckgaben (negativ). */
  depositReturns: number;
  /** Trinkgeld an den Verein (TrinkgeldAG), anteilig je Satz. */
  tips: number;
  /**
   * Einzweck-Wertmarken (§ 3 Abs. 14 UStG): Steuer beim Verkauf, nicht bei
   * der Einloesung — verkauft − eingeloest (+ bei Storno zurueckgegeben) −
   * zurueckgetauscht. Die eingeloeste Ware steht schon in `goods`.
   */
  singlePurposeTokens: number;
  /** Summe brutto = goods + deposits + depositReturns + tips + singlePurposeTokens. */
  gross: number;
  /** Enthaltene Umsatzsteuer. */
  tax: number;
  /** Netto = gross − tax. */
  net: number;
}

export interface VatReport {
  /** Organisation weist keine Umsatzsteuer aus (Kleinunternehmer). */
  vatExempt: boolean;
  rows: VatReportRow[];
  total: Omit<VatReportRow, 'rate'>;
  /**
   * Trinkgeld, das kein Entgelt ist, nachrichtlich: angestellte
   * Bedienungen (TrinkgeldAN); in der Schweiz jedes Trinkgeld.
   */
  employeeTips: number;
  /**
   * Mehrzweck-Wertmarken (§ 3 Abs. 15 UStG), nachrichtlich: Verkauf und
   * Ruecktausch sind nicht steuerbar (die Steuer steht mit der Ware in
   * `goods`, sobald sie eingeloest werden).
   */
  multiPurposeTokens: { sold: number; boughtBack: number };
}

/** Warenwert und Pfand je Satz in Cent (Verkauf, positiv). */
export interface VatSalesInput {
  goodsByRate: Map<number, number>;
  depositsByRate: Map<number, number>;
}

/** Gespeicherte Zusammensetzung einer Kulanz-Erstattung (`metadata.composition`). */
export type RefundCompositionRecord = {
  goods?: Record<string, unknown>;
  pfand?: unknown;
  pfandByRate?: unknown;
} | null;

const euros = (cents: number) => Math.round(cents) / 100;

function add(map: Map<number, number>, rate: number, value: number): void {
  if (!value) return;
  const key = Math.round(Number(rate) * 100) / 100;
  map.set(key, (map.get(key) ?? 0) + value);
}

/** Enthaltene Steuer eines Bruttobetrags (Cent), wie auf dem Bon. */
function taxOf(grossCents: number, rate: number): number {
  if (!rate) return 0;
  const sign = grossCents < 0 ? -1 : 1;
  return sign * Math.round((Math.abs(grossCents) * rate) / (100 + rate));
}

export function buildVatReport(input: {
  vatExempt: boolean;
  /**
   * Pfand gehoert zum Entgelt (`vatRulesFor(country).pfandTaxable`,
   * Standard ja). Nein (Schweiz): Pfand, Pfand-Rueckgaben und der
   * Pfandanteil von Erstattungen bleiben draussen.
   */
  pfandTaxable?: boolean;
  sales: VatSalesInput;
  /** Kulanz-Erstattungen (Zusammensetzung positiv gespeichert). */
  goodwillRefunds: RefundCompositionRecord[];
  /** Positionen der Pfand-Auszahlungen. */
  pfandReturnLines: Pick<
    PfandReturnLine,
    'unitAmount' | 'quantity' | 'vatRate' | 'legacyCents'
  >[];
  /** Trinkgeld: an den Verein je Satz (Cent), an Arbeitnehmer gesamt (Cent). */
  tips?: { clubByRate: Map<number, number>; employeeCents: number };
  /**
   * Wertmarken (Cent): Einzweck je Satz als Saldo (verkauft − eingeloest +
   * zurueckgegeben − zurueckgetauscht), Mehrzweck nachrichtlich.
   */
  tokens?: {
    singlePurposeByRate: Map<number, number>;
    multiPurposeSoldCents: number;
    multiPurposeBoughtBackCents: number;
  };
}): VatReport {
  const goods = new Map<number, number>();
  const deposits = new Map<number, number>();
  const returns = new Map<number, number>();
  const tips = new Map<number, number>();
  for (const [rate, value] of input.tips?.clubByRate ?? [])
    add(tips, rate, value);
  const vouchers = new Map<number, number>();
  for (const [rate, value] of input.tokens?.singlePurposeByRate ?? [])
    add(vouchers, rate, value);
  for (const [rate, value] of input.sales.goodsByRate) add(goods, rate, value);
  const pfandTaxable = input.pfandTaxable !== false;
  if (pfandTaxable) {
    for (const [rate, value] of input.sales.depositsByRate)
      add(deposits, rate, value);
  }
  for (const record of input.goodwillRefunds) {
    if (!record) continue;
    for (const [rate, value] of rateMapFrom(record.goods, true))
      add(goods, rate, -value);
    if (!pfandTaxable) continue;
    for (const [rate, value] of pfandFromRecord(record, true))
      add(deposits, rate, -value);
  }
  for (const line of pfandTaxable ? input.pfandReturnLines : []) {
    const cents = Math.abs(
      Math.round(Number(line.unitAmount) * 100) * Number(line.quantity),
    );
    // Anteil gegen den Pfand-Altsaldo (bzw. Bestand ohne Satz) bei 0 %:
    // mindert keine Steuer (Steuerberater 2026-11-10, Frage 2).
    const legacy = legacyCentsOf(line);
    add(returns, 0, -legacy);
    add(returns, Number(line.vatRate ?? 0) || 0, -(cents - legacy));
  }

  // Steuerbefreit: alles bei 0 %, keine Steuer.
  const collapse = (map: Map<number, number>) =>
    input.vatExempt ? new Map([[0, mapSum(map)]]) : map;
  const g = collapse(goods);
  const d = collapse(deposits);
  const r = collapse(returns);
  const t = collapse(tips);
  const v = collapse(vouchers);

  const rates = [
    ...new Set([
      ...g.keys(),
      ...d.keys(),
      ...r.keys(),
      ...t.keys(),
      ...v.keys(),
    ]),
  ].sort((a, b) => b - a);
  const rows: VatReportRow[] = [];
  for (const rate of rates) {
    const goodsCents = g.get(rate) ?? 0;
    const depositCents = d.get(rate) ?? 0;
    const returnCents = r.get(rate) ?? 0;
    const tipCents = t.get(rate) ?? 0;
    const voucherCents = v.get(rate) ?? 0;
    const grossCents =
      goodsCents + depositCents + returnCents + tipCents + voucherCents;
    if (
      !goodsCents &&
      !depositCents &&
      !returnCents &&
      !tipCents &&
      !voucherCents
    )
      continue;
    const taxCents = input.vatExempt ? 0 : taxOf(grossCents, rate);
    rows.push({
      rate,
      goods: euros(goodsCents),
      deposits: euros(depositCents),
      depositReturns: euros(returnCents),
      tips: euros(tipCents),
      singlePurposeTokens: euros(voucherCents),
      gross: euros(grossCents),
      tax: euros(taxCents),
      net: euros(grossCents - taxCents),
    });
  }
  const sum = (key: keyof Omit<VatReportRow, 'rate'>) =>
    euros(rows.reduce((s, row) => s + Math.round(row[key] * 100), 0));
  return {
    vatExempt: input.vatExempt,
    rows,
    total: {
      goods: sum('goods'),
      deposits: sum('deposits'),
      depositReturns: sum('depositReturns'),
      tips: sum('tips'),
      singlePurposeTokens: sum('singlePurposeTokens'),
      gross: sum('gross'),
      tax: sum('tax'),
      net: sum('net'),
    },
    employeeTips: euros(input.tips?.employeeCents ?? 0),
    multiPurposeTokens: {
      sold: euros(input.tokens?.multiPurposeSoldCents ?? 0),
      boughtBack: euros(input.tokens?.multiPurposeBoughtBackCents ?? 0),
    },
  };
}

/**
 * Trinkgeld fuer den Bericht (Cent): je Bestellung Warenanteile je Satz,
 * Trinkgeld und davon Trinkgeld angestellter Bedienungen. Ist Trinkgeld
 * Entgelt (`tipsTaxable`, Deutschland), steht das an den Verein anteilig
 * bei den Warensaetzen; sonst (Schweiz) ist jedes Trinkgeld nachrichtlich.
 */
export function tipsForVat(
  orders: Iterable<{
    goods: Map<number, number>;
    tip: number;
    employee: number;
  }>,
  tipsTaxable: boolean,
): { clubByRate: Map<number, number>; employeeCents: number } {
  const clubByRate = new Map<number, number>();
  let employeeCents = 0;
  for (const entry of orders) {
    if (!tipsTaxable) {
      employeeCents += entry.tip;
      continue;
    }
    const employee = Math.min(Math.max(entry.employee, 0), entry.tip);
    employeeCents += employee;
    for (const [rate, value] of tipByRate(entry.goods, entry.tip - employee)) {
      clubByRate.set(rate, (clubByRate.get(rate) ?? 0) + value);
    }
  }
  return { clubByRate, employeeCents };
}

/** Eine Position einer Bestellung mit Rundung (Abfrage im Bericht). */
export interface RoundingItemRow {
  orderId: string;
  rounding: string | number;
  discount: string | number | null;
  rate: string | number;
  totalPrice: string | number;
  createdAt?: Date | string | null;
  itemId?: string | null;
}

/**
 * Rundung der Bestellungen (Cent) je Satz: jede beim groessten
 * Warenanteil ihrer Bestellung (`roundingRateOf`, wie Bon und `taxTotal`);
 * ohne Ware bei 0 %.
 */
export function roundingCentsByRate(
  rows: readonly RoundingItemRow[],
): Map<number, number> {
  const orders = new Map<string, RoundingItemRow[]>();
  for (const row of rows) {
    const list = orders.get(row.orderId) ?? [];
    list.push(row);
    orders.set(row.orderId, list);
  }
  const byRate = new Map<number, number>();
  for (const items of orders.values()) {
    const cents = Math.round(Number(items[0].rounding || 0) * 100);
    if (!cents) continue;
    const rate =
      roundingRateOf(
        items.map((i) => ({
          totalPrice: Number(i.totalPrice) || 0,
          taxRate: Number(i.rate) || 0,
          status: undefined as never,
          createdAt: i.createdAt ? new Date(i.createdAt) : undefined,
          id: i.itemId ?? undefined,
        })),
        Number(items[0].discount) || 0,
      ) ?? 0;
    add(byRate, rate, cents);
  }
  return byRate;
}
