import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  forwardRef,
  Optional,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource, In, type EntityManager } from 'typeorm';
import { ErrorCodes, ErrorReasons } from '../../common/constants/error-codes';
import {
  assertFieldsOnStep,
  formatMoney,
  isOnStep,
  orgCurrency,
  type CurrencyDefinition,
} from '../../common/currency';
import {
  AdminAction,
  AdminAuditLog,
  SYSTEM_AUDIT_IP,
} from '../../database/entities/admin-audit-log.entity';
import {
  Order,
  OrderStatus,
  PaymentStatus,
} from '../../database/entities/order.entity';
import { OrderEvent } from '../../database/entities/order-event.entity';
import {
  OrderItem,
  OrderItemStatus,
} from '../../database/entities/order-item.entity';
import { Organization } from '../../database/entities/organization.entity';
import { Event, EventStatus } from '../../database/entities/event.entity';
import { assertSumUpAllowedInMode } from '../../common/utils/sumup-test-mode.util';
import {
  Payment,
  PaymentMethod,
  PaymentProvider,
  PaymentTransactionStatus,
} from '../../database/entities/payment.entity';
import { GatewayService } from '../gateway/gateway.service';
import { assertIntegrationEnabled } from '../integrations/integration-catalog';
import {
  assertCashAllowed,
  OPERATING_MODE_SELECT,
} from '../../common/utils/operating-mode.util';
import { closedWithoutPaymentError } from '../orders/close-without-payment';
import { assertTestPaymentAllowed } from '../../common/utils/test-payment.util';
import { assertPaymentsAllowed } from '../../common/utils/operating-mode.util';
import { OrderPrintService } from '../print-jobs/order-print.service';
import { TseSigningService } from '../tse/tse-signing.service';
import type { TseReceiptView } from '../tse/tse-view';
import {
  cashReceivedMetadata,
  orderTaxTotal,
} from '../print-jobs/receipt-tax.util';
import {
  discountFactor,
  roundingRateOf,
  serviceFeeOf,
  unitGross,
} from '../refunds/refund-calc';
import { TokenType } from '../../database/entities/token-type.entity';
import {
  allocateTokens,
  assertTokensAllowed,
  paymentTokenLines,
  tokenNotEligibleError,
  tokenOverpaymentError,
  type TokenOrderInput,
} from '../tokens/token-rules';
import { vatRulesFor } from '../../common/vat/country-vat-rules';
import { applyRoundingDelta } from '../orders/order-totals';
import { BatchPaymentDto, BatchQuoteDto } from './dto/batch-payment.dto';
import { clientPaymentMetadata } from './payment-metadata';
import { NO_ATTRIBUTION, type Attribution } from '../waiters/waiter-operator';

/**
 * Sammelzahlung der Kasse (Spezifikation §3.4, §5.2.3): mehrere offene
 * Bestellungen in **einer** Transaktion kassieren. Liegt bewusst neben
 * payments.service.ts (dort aendert api #12 die TSE-Anbindung).
 *
 * - Alle Bestellungen werden mit `SELECT … FOR UPDATE` gesperrt (feste
 *   Reihenfolge nach ID, keine Deadlocks). Ist eine davon schon bezahlt
 *   oder storniert, wird nichts gebucht (409 / 400).
 * - Je Bestellung eine Zahlung ueber ihren Restbetrag.
 * - Rabatt wird von der letzten Bestellung rueckwaerts verteilt, je
 *   Bestellung gedeckelt auf ihren offenen Betrag ohne Pfand; was darueber
 *   hinausgeht, verfaellt (wie beim Anlegen einer Bestellung).
 * - Trinkgeld landet auf der letzten Bestellung.
 * - Erhaltenes Bargeld traegt nur die letzte Zahlung, abzueglich dessen,
 *   was die anderen abdecken (wie `amountReceivedFor` in der Kasse) — so
 *   zeigt ihr Bon genau das Rueckgeld, das der Gast bekommt.
 * - Den Zahlbetrag rechnet die Kasse nicht selbst (Design §3): sie fragt
 *   ihn ab (`quoteBatch`, `POST /device-api/orders/quote`), kassiert genau
 *   ihn und schickt ihn als `expectedTotal` mit. Abfrage und Buchung rechnen
 *   mit derselben Funktion (`computeBatch`).
 */

const round2 = (value: number): number => Math.round(value * 100) / 100;
const cents = (value: number): number => Math.round(value * 100);

/** Erhaltener Betrag fuer die Zahlung `index` von `amounts` (nur die letzte). */
export function amountReceivedFor(
  index: number,
  amounts: number[],
  amountReceived: number | undefined,
): number | undefined {
  if (amountReceived === undefined || index !== amounts.length - 1) {
    return undefined;
  }
  const coveredByOthers = amounts
    .slice(0, -1)
    .reduce((sum, amount) => sum + amount, 0);
  return round2(amountReceived - coveredByOthers);
}

/**
 * Verteilt `discount` von hinten nach vorn auf die Kapazitaeten.
 * Liefert je Position den angewandten Betrag; Rest verfaellt.
 */
export function distributeDiscount(
  capacities: number[],
  discount: number,
): number[] {
  let remaining = cents(discount);
  const applied = capacities.map(() => 0);
  for (let i = capacities.length - 1; i >= 0 && remaining > 0; i--) {
    const take = Math.min(Math.max(cents(capacities[i]), 0), remaining);
    applied[i] = take / 100;
    remaining -= take;
  }
  return applied;
}

function providerForMethod(method: PaymentMethod): PaymentProvider {
  switch (method) {
    case PaymentMethod.TOKENS:
      return PaymentProvider.TOKENS;
    case PaymentMethod.CARD:
      return PaymentProvider.CARD;
    case PaymentMethod.SUMUP_TERMINAL:
    case PaymentMethod.SUMUP_ONLINE:
      return PaymentProvider.SUMUP;
    case PaymentMethod.TEST_CASH:
    case PaymentMethod.TEST_CARD:
      return PaymentProvider.TEST;
    default:
      return PaymentProvider.CASH;
  }
}

function mergeReason(
  existing: string | null,
  added: string | undefined,
): string | null {
  const next = added?.trim();
  if (!next) return existing;
  if (!existing) return next.slice(0, 255);
  return `${existing}; ${next}`.slice(0, 255);
}

/** Gleiche Markentypen zusammenfassen (Stueckzahl addieren). */
export function mergeTenders(
  tenders: { tokenTypeId: string; count: number }[] | undefined,
): { tokenTypeId: string; count: number }[] {
  const byId = new Map<string, number>();
  for (const t of tenders ?? []) {
    const count = Math.round(Number(t.count) || 0);
    if (count <= 0) continue;
    byId.set(t.tokenTypeId, (byId.get(t.tokenTypeId) ?? 0) + count);
  }
  return [...byId.entries()].map(([tokenTypeId, count]) => ({
    tokenTypeId,
    count,
  }));
}

/**
 * Markentypen einer Kassierung laden: gibt es sie (404), sind sie aktiv
 * und gelten sie fuer die Veranstaltung der Bestellungen (400)?
 */
export async function loadTenderTypes(
  manager: EntityManager,
  organizationId: string,
  ids: string[],
  eventIds: (string | null)[],
): Promise<Map<string, TokenType>> {
  const found = await manager.find(TokenType, {
    where: { id: In(ids), organizationId },
  });
  const types = new Map(found.map((t) => [t.id, t]));
  const missing = ids.filter((id) => !types.has(id));
  if (missing.length) {
    throw new NotFoundException({
      code: ErrorCodes.NOT_FOUND,
      reason: ErrorReasons.TOKEN_TYPE_NOT_FOUND,
      message: 'Diesen Markentyp gibt es nicht (mehr).',
      params: { tokenTypeIds: missing },
    });
  }
  for (const type of types.values()) {
    if (!type.isActive) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.TOKEN_TYPE_INACTIVE,
        message: `${type.name} ist deaktiviert und wird gerade nicht angenommen.`,
        params: { tokenType: type.name },
      });
    }
    if (type.eventId && eventIds.some((e) => e && e !== type.eventId)) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.TOKEN_NOT_ELIGIBLE,
        message: `${type.name} gilt nur für eine andere Veranstaltung.`,
        params: { tokenTypes: [type.name] },
      });
    }
  }
  return types;
}

/**
 * Zahlarten, bei denen das Geld schon geflossen ist, wenn die Kasse bucht
 * (fremdes Kartengeraet, SumUp-Leser: erst belasten, dann buchen). Eine
 * solche Zahlung wird nie wegen ihres Betrags abgelehnt (Design §3): ein
 * Gast, der bezahlt hat, darf nicht mit einer unbuchbaren Bestellung
 * dastehen. Bar, Wertmarken und Testzahlungen koennen noch abgelehnt
 * werden — dort ist noch kein Geld geflossen.
 */
export const CHARGED_PAYMENT_METHODS: ReadonlySet<PaymentMethod> = new Set([
  PaymentMethod.CARD,
  PaymentMethod.SUMUP_TERMINAL,
]);

/** Gesendete Felder, die nicht auf dem Schritt der Waehrung liegen. */
function offStepInputs<K extends string>(
  dto: Partial<Record<K, number | null>>,
  fields: readonly K[],
  currency: CurrencyDefinition,
): Partial<Record<K, number>> {
  const off: Partial<Record<K, number>> = {};
  for (const field of fields) {
    const value = dto[field];
    if (value === undefined || value === null) continue;
    if (!isOnStep(Number(value), currency.roundingStep)) {
      off[field] = Number(value);
    }
  }
  return off;
}

/** Felder von Sammelzahlung und Abfrage, die den Zahlbetrag bestimmen. */
export type BatchComputeInput = Pick<
  BatchPaymentDto,
  'discountAmount' | 'discountReason' | 'tipAmount' | 'tokenExcessAsTip'
>;

/** Was `computeBatch` ausser den Bestellungen braucht (schon geladen). */
export interface BatchComputeContext {
  organization: Organization | null;
  itemsOf: (orderId: string) => OrderItem[];
  tenders: { tokenTypeId: string; count: number }[];
  /** `loadTenderTypes` der `tenders` (leer ohne Marken). */
  tokenTypes: Map<string, TokenType>;
}

export interface TenderAllocation {
  perOrder: Map<string, Map<string, number>>;
  totalByOrder: Map<string, number>;
  moneyDueCents: number;
  tipAddedCents: number;
  types: Map<string, TokenType>;
}

export interface BatchComputation {
  /** Bestellungen, deren Rabatt/Trinkgeld/Summe sich geaendert hat. */
  adjusted: Map<string, Record<string, unknown>>;
  /** Je Bestellung offener Betrag (Marken + Geld). */
  due: number[];
  /** Je Bestellung Geld in der Zahlart (nach Marken). */
  money: number[];
  /** Summe von `money`: was die Zahlart kassiert (inkl. Trinkgeld). */
  totalDue: number;
  /** Trinkgeld dieser Kassierung (eingegeben + Marken-Ueberzahlung). */
  tip: number;
  tokens: TenderAllocation;
}

/**
 * Wertmarken einer Kassierung auf die Bestellungen verteilen
 * (`allocateTokens`). Ueberzahlung: mit `excessAsTip` als Trinkgeld auf
 * die letzte Bestellung (der Gast verzichtet auf Wechselgeld), sonst
 * 400 TOKEN_OVERPAYMENT. Marken, die fuer die Artikel nicht gelten,
 * waehrend noch Geld offen ist: 400 TOKEN_NOT_ELIGIBLE.
 */
function allocateTenders(input: {
  currency: CurrencyDefinition;
  orders: Order[];
  itemsOf: (orderId: string) => OrderItem[];
  due: number[];
  tenders: { tokenTypeId: string; count: number }[];
  types: Map<string, TokenType>;
  excessAsTip: boolean;
  adjusted: Map<string, Record<string, unknown>>;
}): TenderAllocation {
  const empty = {
    perOrder: new Map<string, Map<string, number>>(),
    totalByOrder: new Map<string, number>(),
    moneyDueCents: input.due.reduce((s, d) => s + cents(d), 0),
    tipAddedCents: 0,
    types: new Map<string, TokenType>(),
  };
  if (input.tenders.length === 0) return empty;
  const types = input.types;
  const orderInputs: TokenOrderInput[] = input.orders.map((order, i) => {
    const items = input.itemsOf(order.id);
    const factor = discountFactor(items, order.discountAmount);
    return {
      id: order.id,
      dueCents: cents(input.due[i]),
      // Positive Rundung (CHF): jede fuer die Bestellung gueltige Marke
      // darf sie decken (`mayCoverRounding`).
      roundingCents: Math.max(0, cents(order.roundingAmount || 0)),
      roundingRate: roundingRateOf(items, order.discountAmount) ?? null,
      items: items
        .filter((item) => item.status !== OrderItemStatus.CANCELLED)
        .map((item) => {
          const open = Math.max(0, item.quantity - (item.paidQuantity || 0));
          return {
            id: item.id,
            productId: item.productId,
            categoryId: item.categoryId,
            taxRate: item.taxRate,
            status: item.status,
            openCents: Math.round(cents(unitGross(item)) * open * factor),
            depositCents: cents(item.depositAmount || 0) * open,
          };
        }),
    };
  });
  const allocation = allocateTokens(
    orderInputs,
    input.tenders.map((t) => ({
      type: types.get(t.tokenTypeId)!,
      count: t.count,
    })),
  );
  let tipAddedCents = 0;
  if (allocation.excessCents > 0) {
    if (allocation.moneyDueCents > 0) {
      throw tokenNotEligibleError(
        [...allocation.excessByType.keys()].map(
          (id) => types.get(id)?.name ?? id,
        ),
        allocation.excessCents,
        input.currency,
      );
    }
    if (!input.excessAsTip)
      throw tokenOverpaymentError(allocation.excessCents, input.currency);
    // Rest als Trinkgeld der letzten Bestellung, bezahlt mit den Marken.
    tipAddedCents = allocation.excessCents;
    const last = input.orders[input.orders.length - 1];
    const lastIndex = input.orders.length - 1;
    last.tipAmount = round2(Number(last.tipAmount || 0) + tipAddedCents / 100);
    last.total = round2(Number(last.total) + tipAddedCents / 100);
    input.due[lastIndex] = round2(input.due[lastIndex] + tipAddedCents / 100);
    input.adjusted.set(last.id, {
      ...(input.adjusted.get(last.id) ?? {}),
      tipAmount: last.tipAmount,
      total: last.total,
    });
    const byType =
      allocation.perOrder.get(last.id) ?? new Map<string, number>();
    for (const [typeId, value] of allocation.excessByType) {
      byType.set(typeId, (byType.get(typeId) ?? 0) + value);
    }
    allocation.perOrder.set(last.id, byType);
    allocation.totalByOrder.set(
      last.id,
      (allocation.totalByOrder.get(last.id) ?? 0) + tipAddedCents,
    );
  }
  return {
    perOrder: allocation.perOrder,
    totalByOrder: allocation.totalByOrder,
    moneyDueCents: allocation.moneyDueCents,
    tipAddedCents,
    types,
  };
}

/**
 * Die Rechnung einer Sammelzahlung, ohne etwas zu speichern — dieselbe fuer
 * die Abfrage des Zahlbetrags (`quoteBatch`) und die Buchung (`settle`),
 * damit beide nie auseinanderlaufen (Design §3):
 *
 * 1. Rabatt von hinten verteilen, jede betroffene Bestellung neu runden
 *    (CHF 0.05, vor dem Trinkgeld) und ihre Steuer neu rechnen.
 * 2. Trinkgeld auf die letzte Bestellung.
 * 3. Wertmarken zuerst, den Rest kassiert die Zahlart.
 *
 * Aendert die uebergebenen Bestellungen im Speicher (Rabatt, Rundung,
 * Trinkgeld, Summe, Steuer); gespeichert wird nur, was der Aufrufer
 * speichert. `orders` in der Reihenfolge der Anfrage.
 */
export function computeBatch(
  orders: Order[],
  dto: BatchComputeInput,
  currency: CurrencyDefinition,
  ctx: BatchComputeContext,
): BatchComputation {
  const { organization, itemsOf } = ctx;
  const adjusted = new Map<string, Record<string, unknown>>();

  // Rabatt auf bereits angelegte Bestellungen.
  const discount = round2(dto.discountAmount ?? 0);
  if (discount > 0) {
    const capacities = orders.map((o) => {
      const open = Number(o.total) - Number(o.paidAmount);
      const discountable = Number(o.subtotal) - Number(o.discountAmount || 0);
      return round2(Math.max(0, Math.min(open, discountable)));
    });
    const applied = distributeDiscount(capacities, discount);
    orders.forEach((order, i) => {
      if (applied[i] <= 0) return;
      order.discountAmount = round2(
        Number(order.discountAmount || 0) + applied[i],
      );
      order.discountReason = mergeReason(
        order.discountReason,
        dto.discountReason,
      );
      // Wie bisher: der Rabatt mindert die Summe. Danach die Rundung
      // nachziehen (CHF 0.05, vor dem Trinkgeld): jede Summe liegt auf dem
      // Schritt, ihre Summe ist der Betrag der Sammelzahlung (Design §3).
      // Nur die Differenz der Rundung aendert `total` — EUR (Rundung 0)
      // bleibt genau wie bisher, auch wenn `total` nicht aus den Teilen
      // entsteht (aeltere oder importierte Bestellungen).
      order.total = round2(Number(order.total) - applied[i]);
      applyRoundingDelta(order, currency);
      order.taxTotal = orderTaxTotal(
        itemsOf(order.id),
        order.discountAmount,
        organization?.settings?.vatExempt,
        vatRulesFor(organization?.country),
        serviceFeeOf(order),
        order.roundingAmount,
      );
      adjusted.set(order.id, {
        discountAmount: order.discountAmount,
        discountReason: order.discountReason,
        roundingAmount: order.roundingAmount,
        total: order.total,
        taxTotal: order.taxTotal,
      });
    });
  }

  // Trinkgeld auf die letzte Bestellung.
  const requestedTip = round2(dto.tipAmount ?? 0);
  if (requestedTip > 0) {
    const last = orders[orders.length - 1];
    last.tipAmount = round2(Number(last.tipAmount || 0) + requestedTip);
    last.total = round2(Number(last.total) + requestedTip);
    adjusted.set(last.id, {
      ...(adjusted.get(last.id) ?? {}),
      tipAmount: last.tipAmount,
      total: last.total,
    });
  }

  const due = orders.map((o) =>
    round2(Math.max(0, Number(o.total) - Number(o.paidAmount))),
  );

  // Wertmarken zuerst: was sie decken duerfen, decken sie; den Rest
  // kassiert die Zahlart. Ueberzahlung nur als Trinkgeld (kein
  // Wechselgeld in Marken).
  const tokens = allocateTenders({
    currency,
    orders,
    itemsOf,
    due,
    tenders: ctx.tenders,
    types: ctx.tokenTypes,
    excessAsTip: dto.tokenExcessAsTip === true,
    adjusted,
  });
  const money = orders.map((o, i) =>
    round2(
      Math.max(0, cents(due[i]) - (tokens.totalByOrder.get(o.id) ?? 0)) / 100,
    ),
  );
  const totalDue = round2(money.reduce((sum, amount) => sum + amount, 0));
  const tip = round2(Number(dto.tipAmount ?? 0) + tokens.tipAddedCents / 100);

  return { adjusted, due, money, totalDue, tip, tokens };
}

/**
 * Schon belastete Karte, deren Betrag nicht zum Zahlbetrag passt: gebucht
 * wird, was belastet wurde (Zahlung = Kartenumsatz = Beleg). Das Geld geht
 * der Reihe nach auf die Bestellungen; ein Minderbetrag bleibt bei den
 * letzten offen (teilweise bezahlt), ein Mehrbetrag wird Trinkgeld der
 * letzten Bestellung (wie die Marken-Ueberzahlung), so bleibt bezahlt =
 * Summe. Aendert `money`, `due` und die letzte Bestellung; liefert je
 * Bestellung den offen gebliebenen Betrag in Cent und den Mehrbetrag.
 */
function bookChargedAmount(
  orders: Order[],
  computed: Pick<BatchComputation, 'due' | 'money' | 'adjusted'>,
  chargedCents: number,
): { shortCents: number[]; excessCents: number } {
  const { due, money, adjusted } = computed;
  let remaining = chargedCents;
  const shortCents = money.map((amount, i) => {
    const take = Math.min(cents(amount), remaining);
    remaining -= take;
    money[i] = take / 100;
    return cents(amount) - take;
  });
  const excessCents = remaining;
  if (excessCents > 0) {
    const lastIndex = orders.length - 1;
    const last = orders[lastIndex];
    last.tipAmount = round2(Number(last.tipAmount || 0) + excessCents / 100);
    last.total = round2(Number(last.total) + excessCents / 100);
    due[lastIndex] = round2(due[lastIndex] + excessCents / 100);
    money[lastIndex] = round2(money[lastIndex] + excessCents / 100);
    adjusted.set(last.id, {
      ...(adjusted.get(last.id) ?? {}),
      tipAmount: last.tipAmount,
      total: last.total,
    });
  }
  return { shortCents, excessCents };
}

/** 409: `expectedTotal` passt nicht (mehr) zum Zahlbetrag. */
function payableTotalMismatchError(
  due: number,
  expected: number,
  currency: CurrencyDefinition,
): ConflictException {
  return new ConflictException({
    code: ErrorCodes.PAYABLE_TOTAL_MISMATCH,
    reason: ErrorReasons.PAYABLE_TOTAL_MISMATCH,
    message: `Der Betrag hat sich geändert: zu zahlen sind jetzt ${formatMoney(due, currency)} statt ${formatMoney(expected, currency)}. Kassiere den neuen Betrag.`,
    params: { due, expected },
  });
}

/** Zahlbetrag einer Sammelzahlung (`POST /device-api/orders/quote`). */
export interface BatchQuote {
  /** Je Bestellung Summe (inkl. Trinkgeld) und Rundung nach Rabatt. */
  orders: { id: string; total: number; roundingAmount: number }[];
  /** Zu kassieren mit der Zahlart (inkl. Trinkgeld, ohne Marken). */
  due: number;
  tip: number;
  /** Wert der angerechneten Marken. */
  tokenAmount: number;
  currency: string;
}

/**
 * Belastete Karte mit abweichendem Betrag bzw. Eingaben ausserhalb des
 * Schritts: gebucht und zur Pruefung markiert. Steht als
 * `metadata.totalMismatch` an Zahlungen und Bestellungen.
 */
export interface TotalMismatch {
  /** `expectedTotal` der Kasse (null: ohne Angabe). */
  expected: number | null;
  /** Zahlbetrag laut Server. */
  due: number;
  /** Gebucht (= belastet). */
  charged: number;
  /** Trinkgeld/Rabatt ausserhalb des Schritts (CHF 0.05). */
  offStep?: Record<string, number>;
}

/** Fuer den Protokolleintrag nach dem Commit (`afterCommit`). */
export interface PaymentReview extends TotalMismatch {
  batchId: string;
  paymentMethod: PaymentMethod;
  orderIds: string[];
  paymentIds: string[];
  deviceId: string;
  waiterId: string | null;
  userId: string | null;
}

/** Erste Buchung einer wiederholten Kassierung. */
interface BookedCharge {
  rule: ReplayRule;
  payments: Payment[];
}

/**
 * Die Transaktions-ID ist schon gebucht, aber nicht (nur) fuer die
 * angefragten Bestellungen: nichts buchen (409).
 */
interface BookedElsewhere {
  bookedElsewhere: true;
  transactionId: string;
}

/**
 * Namensraum der Advisory-Lock je Organisation und Transaktions-ID (erster
 * Schluessel von pg_advisory_xact_lock, wie die Nummernvergabe 41_201 ff.):
 * zwei gleichzeitige Buchungen derselben Belastung fuer verschiedene
 * Bestellungen laufen nacheinander.
 */
export const PAYMENT_TRANSACTION_LOCK_NAMESPACE = 41_204;

const transactionIdOf = (value: string | null | undefined): string | null =>
  value?.trim() || null;

/** 409: diese Kartenbelastung ist schon gebucht — fuer andere Bestellungen. */
function transactionAlreadyBookedError(
  providerTransactionId: string,
): ConflictException {
  return new ConflictException({
    code: ErrorCodes.PAYMENT_TRANSACTION_ALREADY_BOOKED,
    reason: ErrorReasons.PAYMENT_TRANSACTION_ALREADY_BOOKED,
    message:
      'Diese Kartenzahlung ist schon gebucht und wurde nicht noch einmal gebucht. Lade die offenen Bestellungen neu und prüfe, was noch offen ist.',
    // Ohne die Bestellungen der ersten Buchung: sie gehen die anfragende
    // Kasse nichts an.
    params: { providerTransactionId },
  });
}

/**
 * Schon gebucht? An einer Kennung erkennen (vor „schon bezahlt“):
 *
 * 1. dieselbe `requestId` an Zahlungen dieser Bestellungen — nur, wenn die
 *    Anfrage der gespeicherten Buchung nicht widerspricht: gleiche
 *    Zahlart, Transaktions-IDs gleich (oder auf einer Seite keine), und
 *    `expectedTotal` (falls gesendet) gleich dem gebuchten Geldbetrag.
 *    Sonst ist es eine neue Belastung und wird gebucht;
 * 2. Karte/SumUp mit Transaktions-ID: dieselbe ID (Leerzeichen zaehlen
 *    nicht) irgendwo in der Organisation (`sameTransaction`). Eine ID ist
 *    genau eine Belastung: deckt ihre Buchung die Anfrage ab, ist es eine
 *    Wiederholung — sonst wird nichts gebucht (`bookedElsewhere`), egal ob
 *    die Bestellungen offen, teilbezahlt oder bezahlt sind. Das gilt auch,
 *    wenn die `requestId` eine neue Belastung nahelegt.
 *
 * Wiederholung nur, wenn jede angefragte Bestellung Teil der gefundenen
 * Buchung war (`metadata.batchOrderIds` bzw. Bestellung der Zahlung).
 */
function findBookedById(
  captured: Payment[],
  sameTransaction: Payment[],
  dto: BatchPaymentDto,
  requestId: string | undefined,
  requestedOrderIds: string[],
): BookedCharge | BookedElsewhere | null {
  const transactionId = transactionIdOf(dto.providerTransactionId);
  const coversRequest = (payments: Payment[]) => {
    const booked = new Set<string>();
    for (const p of payments) {
      booked.add(p.orderId);
      const ids = p.metadata?.batchOrderIds;
      if (Array.isArray(ids)) {
        for (const id of ids) if (typeof id === 'string') booked.add(id);
      }
    }
    return requestedOrderIds.every((id) => booked.has(id));
  };
  // Je Buchung (Kassierung) eine Gruppe.
  const byBatch = (payments: Payment[]) => {
    const groups = new Map<string, Payment[]>();
    for (const payment of payments) {
      const batchId = payment.metadata?.batchId;
      const key = typeof batchId === 'string' ? batchId : payment.id;
      groups.set(key, [...(groups.get(key) ?? []), payment]);
    }
    return [...groups.values()];
  };
  if (requestId) {
    for (const payments of byBatch(
      captured.filter((p) => p.metadata?.requestId === requestId),
    )) {
      const money = payments.filter((p) => Number(p.amount) > 0);
      const bookedCents = money.reduce((sum, p) => sum + cents(p.amount), 0);
      const consistent =
        money.every((p) => p.paymentMethod === dto.paymentMethod) &&
        money.every((p) => {
          const stored = transactionIdOf(p.providerTransactionId);
          return !transactionId || !stored || stored === transactionId;
        }) &&
        (dto.expectedTotal === undefined ||
          cents(dto.expectedTotal) === bookedCents);
      if (consistent && coversRequest(payments)) {
        return { rule: 'request_id', payments };
      }
    }
  }
  if (CHARGED_PAYMENT_METHODS.has(dto.paymentMethod) && transactionId) {
    // Zahlungen der angefragten Bestellungen (auch aeltere, ungekuerzt
    // gespeicherte IDs) und die der uebrigen Organisation, jede einmal.
    const withId = new Map<string, Payment>();
    for (const payment of [...captured, ...sameTransaction]) {
      if (transactionIdOf(payment.providerTransactionId) === transactionId) {
        withId.set(payment.id, payment);
      }
    }
    const bookings = byBatch([...withId.values()]);
    const requested = new Set(requestedOrderIds);
    for (const payments of bookings) {
      if (coversRequest(payments)) {
        return {
          rule: 'transaction_id',
          // Wie bisher nur die Zahlungen der angefragten Bestellungen.
          payments: payments.filter((p) => requested.has(p.orderId)),
        };
      }
    }
    if (bookings.length > 0) return { bookedElsewhere: true, transactionId };
  }
  return null;
}

/**
 * Karte ohne Transaktions-ID und ohne `requestId`: die gespeicherte
 * Unterdeckung (`metadata.totalMismatch`: gleiche Zahlart, gleiche
 * Bestellungen, `charged` = `expectedTotal`), solange danach nichts mehr
 * gebucht wurde. Kann eine neue Belastung genau desselben Betrags direkt
 * danach nicht von einer Wiederholung unterscheiden — die Kasse sendet
 * deshalb `requestId`.
 */
function findReplayByUndercharge(
  captured: Payment[],
  orders: Order[],
  dto: BatchPaymentDto,
  requestId: string | undefined,
): BookedCharge | null {
  if (
    !CHARGED_PAYMENT_METHODS.has(dto.paymentMethod) ||
    transactionIdOf(dto.providerTransactionId) ||
    requestId ||
    dto.expectedTotal === undefined
  ) {
    return null;
  }
  const requested = [...dto.orderIds].sort().join(',');
  for (const order of orders) {
    const stored = order.metadata?.totalMismatch as
      | (TotalMismatch & {
          batchId?: string;
          paymentMethod?: string;
          orderIds?: string[];
        })
      | undefined;
    if (
      !stored?.batchId ||
      stored.paymentMethod !== dto.paymentMethod ||
      cents(stored.charged) >= cents(stored.due) ||
      cents(stored.charged) !== cents(dto.expectedTotal) ||
      [...(stored.orderIds ?? [])].sort().join(',') !== requested
    ) {
      continue;
    }
    const batch = captured.filter(
      (p) => p.metadata?.batchId === stored.batchId,
    );
    if (batch.length === 0) continue;
    // Seither weiter kassiert (z. B. der offene Rest): keine Wiederholung.
    const bookedAt = Math.max(
      ...batch.map((p) => new Date(p.createdAt ?? 0).getTime()),
    );
    const later = captured.some(
      (p) =>
        p.metadata?.batchId !== stored.batchId &&
        new Date(p.createdAt ?? 0).getTime() > bookedAt,
    );
    if (!later) return { rule: 'undercharge', payments: batch };
  }
  return null;
}

/**
 * Lassen sich die Bestellungen noch kassieren? Storniert: 400; schon
 * bezahlt (z. B. an einem anderen Geraet): 409; ohne Zahlung abgeschlossen
 * (bar ausserhalb kassiert): nichts mehr zu kassieren.
 */
function assertBatchOrdersOpen(orders: Order[]): void {
  const cancelled = orders.filter((o) => o.status === OrderStatus.CANCELLED);
  if (cancelled.length) {
    throw new BadRequestException({
      code: ErrorCodes.VALIDATION_ERROR,
      reason: ErrorReasons.ORDER_ALREADY_CANCELLED,
      message:
        cancelled.length === 1
          ? `Bestellung ${cancelled[0].orderNumber} ist storniert und kann nicht kassiert werden.`
          : `${cancelled.length} Bestellungen sind storniert und können nicht kassiert werden.`,
      params: { orderIds: cancelled.map((o) => o.id) },
    });
  }

  const paid = orders.filter(
    (o) =>
      o.paymentStatus === PaymentStatus.PAID ||
      o.paymentStatus === PaymentStatus.REFUNDED,
  );
  if (paid.length) {
    throw new ConflictException({
      code: ErrorCodes.ORDER_ALREADY_PAID,
      reason: ErrorReasons.ORDER_ALREADY_PAID,
      message:
        'Mindestens eine Bestellung wurde gerade schon kassiert (z. B. an einem anderen Gerät). Lade die offenen Bestellungen neu.',
      params: { orderIds: paid.map((o) => o.id) },
    });
  }

  const closedOutside = orders.filter((o) => !!o.closedWithoutPaymentAt);
  if (closedOutside.length) {
    throw closedWithoutPaymentError(closedOutside.map((o) => o.id));
  }
}

/** Zahlung mit TSE-Daten ihres Kassenbelegs (null ohne aktive TSE). */
export type PaymentWithTse = Payment & { tse?: TseReceiptView | null };

export interface BatchPaymentResult {
  orders: Order[];
  /** Je Zahlung `tse` (Kassenbeleg) nach `afterCommit`. */
  payments: PaymentWithTse[];
  totalPaid: number;
  change: number;
  /**
   * `true`: diese Kassierung war schon gebucht (Wiederholung) — nichts neu
   * gebucht, Antwort ist der gebuchte Stand. Die Sammelzahlung liefert es
   * immer (`false` bei einer neuen Buchung).
   */
  replayed?: boolean;
}

/** Woran eine Wiederholung erkannt wurde. */
export type ReplayRule = 'request_id' | 'transaction_id' | 'undercharge';

/** Ignorierte Wiederholung (fuer den Verlauf der Bestellungen). */
export interface IgnoredRepeat {
  rule: ReplayRule;
  orderIds: string[];
  /** Zahlungen der ersten Buchung und ihr Geldbetrag. */
  bookedPaymentIds: string[];
  bookedTotal: number;
  /** Was die Wiederholung mitbrachte. */
  paymentMethod: PaymentMethod;
  providerTransactionId: string | null;
  expectedTotal: number | null;
  requestId: string | null;
  deviceId: string;
  waiterId: string | null;
  userId: string | null;
}

export interface SettledBatch extends BatchPaymentResult {
  /** Bestellungen, deren Rabatt/Trinkgeld/Summe sich geaendert hat. */
  adjusted: Map<string, Record<string, unknown>>;
  /** Ohne Zahlung bezahlt (Rabatt deckt alles). */
  settledWithoutPayment: string[];
  /** Belege ueber 0,00 fuer `settledWithoutPayment` (nach `afterCommit`). */
  zeroReceipts?: TseReceiptView[];
  /** Kassenbelege schon signiert (`signSettled`), `afterCommit` signiert nicht erneut. */
  tseSigned?: boolean;
  /** Belastete Karte gebucht und markiert: `afterCommit` protokolliert. */
  review?: PaymentReview;
  /** Wiederholung: was ignoriert wurde (`afterCommit` schreibt den Verlauf). */
  repeat?: IgnoredRepeat;
}

/** Zusatzangaben fuer `settle` von den Aufrufern. */
export interface SettleOptions {
  /**
   * Kennung des Kassiervorgangs (`requestId` der Sammelzahlung bzw.
   * `clientRequestId` der Bestellung mit Zahlung). Steht an jeder Zahlung
   * (`metadata.requestId`); gibt es sie an diesen Bestellungen schon, ist
   * die Anfrage eine Wiederholung.
   */
  requestId?: string;
  /**
   * Eingaben der Bestellung ausserhalb des Schritts (Anlegen mit Zahlung:
   * `orderTipAmount`, `orderDiscountAmount`) — bei belasteter Karte
   * markiert wie Trinkgeld/Rabatt der Zahlung.
   */
  offStep?: Record<string, number>;
}

@Injectable()
export class PaymentsBatchService {
  private readonly logger = new Logger(PaymentsBatchService.name);

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    @Inject(forwardRef(() => GatewayService))
    private readonly gatewayService: GatewayService,
    private readonly orderPrintService: OrderPrintService,
    @Optional()
    private readonly tseSigning?: TseSigningService,
  ) {}

  async payBatch(
    organizationId: string,
    deviceId: string,
    dto: BatchPaymentDto,
    attribution: Attribution = NO_ATTRIBUTION,
  ): Promise<BatchPaymentResult> {
    const outcome = await this.dataSource.transaction((manager) =>
      this.settle(manager, organizationId, deviceId, dto, attribution, {
        requestId: dto.requestId,
      }),
    );

    await this.afterCommit(organizationId, outcome, {
      deviceId,
      waiterId: attribution.waiterId,
      userId: attribution.userId,
    });

    return {
      orders: outcome.orders,
      payments: outcome.payments,
      totalPaid: outcome.totalPaid,
      change: outcome.change,
      replayed: outcome.replayed === true,
    };
  }

  /**
   * Die Sammelzahlung innerhalb einer laufenden Transaktion — fuer die
   * Kasse, die eine Bestellung zusammen mit ihrer Zahlung anlegt
   * (`POST /device-api/orders` mit `payment`). Danach `afterCommit`
   * aufrufen, erst dann gehen Ereignisse und Bons hinaus.
   *
   * Wiederholung einer schon gebuchten Kassierung (gleiche `requestId`
   * ohne Widerspruch, gleiche Transaktions-ID oder — Karte ohne beides —
   * dieselbe gespeicherte Unterdeckung): nichts wird erneut gebucht, das
   * Ergebnis ist der gebuchte Stand (`replayed`), im Verlauf steht
   * `payment_repeat_ignored`.
   *
   * Karte/SumUp: ist die Transaktions-ID in der Organisation schon gebucht
   * und deckt diese Buchung die Anfrage nicht ab (andere, weitere oder neue
   * Bestellungen), wirft `settle` 409 PAYMENT_TRANSACTION_ALREADY_BOOKED
   * und bucht nichts — der Aufrufer rollt seine Transaktion zurueck (beim
   * Anlegen mit Zahlung auch die neue Bestellung).
   */
  async settle(
    manager: EntityManager,
    organizationId: string,
    deviceId: string,
    dto: BatchPaymentDto,
    attribution: Attribution = NO_ATTRIBUTION,
    options: SettleOptions = {},
  ): Promise<SettledBatch> {
    const provider = providerForMethod(dto.paymentMethod);
    const batchId = randomUUID();
    const organization = await manager.findOne(Organization, {
      where: { id: organizationId },
      select: OPERATING_MODE_SELECT,
    });
    // SumUp nur bei eingeschalteter Integration; fremdes Kartengeraet geht
    // immer, Bargeld nicht im bargeldlosen Modus (Trinkgeld und erhaltenes
    // Bargeld haengen an derselben Zahlart).
    // „Nur Bons“: keine Zahlung an der Kasse (403 ORDER_ONLY_MODE).
    assertPaymentsAllowed(organization);
    // Wertmarken: wie Bargeld eine Kassenfunktion — nur „Alle Funktionen“,
    // in Deutschland nur mit aktiver Cloud-TSE (Steuerberater 2026-11-10,
    // Frage 13). Vor der Pruefung des Geldes, damit die Meldung passt.
    const tokensOnly = dto.paymentMethod === PaymentMethod.TOKENS;
    const tenders = mergeTenders(dto.tokens);
    if (tenders.length > 0 || tokensOnly) {
      assertTokensAllowed(organization);
      if (tenders.length === 0) {
        throw new BadRequestException({
          code: ErrorCodes.VALIDATION_ERROR,
          reason: ErrorReasons.TOKEN_LINES_INVALID,
          message: 'Gib an, welche Wertmarken der Gast gegeben hat.',
        });
      }
    }
    if (provider === PaymentProvider.SUMUP) {
      assertIntegrationEnabled(organization?.settings, 'sumup');
    }
    if (!tokensOnly) assertCashAllowed(organization, dto.paymentMethod);
    const currency = orgCurrency(organization);
    // Eingaben an der Kasse in 0.05-Schritten (CHF, Design §3), vor jeder
    // Buchung: erhaltenes Bargeld, Trinkgeld, eingetippter Rabatt. Schon
    // belastete Karten nie ablehnen: Trinkgeld/Rabatt ausserhalb des
    // Schritts werden gebucht wie belastet (Rabatt neu gerundet wie immer)
    // und zur Pruefung markiert — so bleiben Beleg, Kartenumsatz und Summe
    // gleich. Erhaltenes Bargeld zaehlt bei Karte nicht.
    const charged = CHARGED_PAYMENT_METHODS.has(dto.paymentMethod);
    const offStep: Record<string, number> = charged
      ? {
          ...(options.offStep ?? {}),
          ...(offStepInputs<'tipAmount' | 'discountAmount'>(
            dto,
            ['tipAmount', 'discountAmount'],
            currency,
          ) as Record<string, number>),
        }
      : {};
    if (!charged) {
      assertFieldsOnStep(
        dto,
        ['amountReceived', 'tipAmount', 'discountAmount'],
        currency,
      );
    }

    const orders = await this.findBatchOrders(
      manager,
      organizationId,
      dto.orderIds,
      true,
    );
    // „Bar (Test)“/„Karte (Test)“: nur wenn jede Bestellung eine
    // Testbestellung ist (auch beim Anlegen mit Zahlung).
    assertTestPaymentAllowed(dto.paymentMethod, orders);

    // Testbestellungen: keine echte SumUp-Kartenzahlung buchen.
    if (dto.paymentMethod === PaymentMethod.SUMUP_TERMINAL) {
      // Testbestellung (Testmodus oder „Geplant“): Kennzeichen der Bestellung.
      if (orders.some((o) => o.isTest)) {
        assertSumUpAllowedInMode(EventStatus.TEST, dto.paymentMethod);
      }
      const eventIds = [
        ...new Set(orders.map((o) => o.eventId).filter(Boolean)),
      ] as string[];
      if (eventIds.length) {
        const events = await manager.find(Event, {
          where: { id: In(eventIds) },
          select: { id: true, status: true },
        });
        for (const event of events) {
          assertSumUpAllowedInMode(event.status, dto.paymentMethod);
        }
      }
    }

    // Schon gebucht (Wiederholung nach Unterdeckung, Rueckfall der Kasse,
    // Zeitueberschreitung): dieselbe Belastung nie ein zweites Mal buchen.
    // Kennungen (requestId, Transaktions-ID) vor „schon bezahlt“, damit
    // auch eine Sammelzahlung, deren erste Bestellung voll bezahlt ist,
    // den gebuchten Stand bekommt statt 409.
    const captured =
      options.requestId || charged
        ? await manager.find(Payment, {
            where: {
              orderId: In(orders.map((o) => o.id)),
              status: PaymentTransactionStatus.CAPTURED,
            },
          })
        : [];
    // Karte/SumUp mit Transaktions-ID: die ID in der ganzen Organisation
    // suchen (nie darueber hinaus), nicht nur an den angefragten
    // Bestellungen — sonst liesse sich eine gebuchte Belastung fuer andere
    // (auch neue) Bestellungen noch einmal buchen. Unter einer Sperre je
    // Organisation und ID, weil die Zeilensperren der Bestellungen zwei
    // Anfragen mit verschiedenen Bestellungen nicht trennen. Ohne ID
    // (aeltere Kasse, Bar) bleibt alles wie bisher.
    const transactionId = charged
      ? transactionIdOf(dto.providerTransactionId)
      : null;
    let sameTransaction: Payment[] = [];
    if (transactionId) {
      await manager.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
        PAYMENT_TRANSACTION_LOCK_NAMESPACE,
        `${organizationId}:${transactionId}`,
      ]);
      sameTransaction = await manager.find(Payment, {
        where: {
          providerTransactionId: transactionId,
          status: PaymentTransactionStatus.CAPTURED,
          order: { organizationId },
        },
      });
    }
    const replayContext = {
      orderIds: dto.orderIds,
      locked: orders,
      dto,
      requestId: options.requestId,
      deviceId,
      attribution,
    };
    const bookedById = findBookedById(
      captured,
      sameTransaction,
      dto,
      options.requestId,
      dto.orderIds,
    );
    if (bookedById && 'bookedElsewhere' in bookedById) {
      this.logger.warn(
        `Device ${deviceId}: ${dto.paymentMethod} transaction ${bookedById.transactionId} is already booked for other orders — rejected, nothing booked`,
      );
      throw transactionAlreadyBookedError(bookedById.transactionId);
    }
    if (bookedById) {
      return this.replayedBatch(manager, bookedById, replayContext);
    }

    assertBatchOrdersOpen(orders);

    const byUndercharge = findReplayByUndercharge(
      captured,
      orders,
      dto,
      options.requestId,
    );
    if (byUndercharge) {
      return this.replayedBatch(manager, byUndercharge, replayContext);
    }

    const items = await manager.find(OrderItem, {
      where: { orderId: In(dto.orderIds) },
    });
    const itemsOf = (orderId: string) =>
      items.filter((i) => i.orderId === orderId);

    const computed = computeBatch(orders, dto, currency, {
      organization,
      itemsOf,
      tenders,
      tokenTypes: await this.tenderTypes(
        manager,
        organizationId,
        tenders,
        orders,
      ),
    });
    const { adjusted, due, money, tokens } = computed;
    const totalDue = computed.totalDue;
    let tip = computed.tip;
    if (tokensOnly && tokens.moneyDueCents > 0) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.TOKEN_AMOUNT_INSUFFICIENT,
        message: `Die Marken reichen nicht: ${formatMoney(tokens.moneyDueCents / 100, currency)} sind noch offen. Kassiere den Rest bar oder mit Karte.`,
        params: { missing: tokens.moneyDueCents / 100 },
      });
    }
    const tokenCentsOf = (orderId: string) =>
      tokens.totalByOrder.get(orderId) ?? 0;

    // Vom Server genannter Betrag (Design §3): ohne `expectedTotal` (aeltere
    // Kasse) wie bisher. Noch kein Geld geflossen: 409, die Kasse fragt neu
    // ab. Schon belastet: gebucht wie belastet und markiert (unten).
    const expected = dto.expectedTotal;
    const totalMismatch =
      expected !== undefined && cents(expected) !== cents(totalDue);
    if (totalMismatch && !charged) {
      throw payableTotalMismatchError(totalDue, expected, currency);
    }

    const isCash = dto.paymentMethod === PaymentMethod.CASH;
    if (
      isCash &&
      dto.amountReceived !== undefined &&
      cents(dto.amountReceived) < cents(totalDue)
    ) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.PAYMENT_AMOUNT_MISMATCH,
        message: `Gegeben (${formatMoney(dto.amountReceived, currency)}) ist weniger als der offene Betrag (${formatMoney(totalDue, currency)}).`,
        params: { expected: totalDue, received: dto.amountReceived },
      });
    }

    const mismatch: TotalMismatch | null =
      charged && (totalMismatch || Object.keys(offStep).length > 0)
        ? {
            expected: expected ?? null,
            due: totalDue,
            charged: totalMismatch ? round2(expected) : totalDue,
            ...(Object.keys(offStep).length > 0 ? { offStep } : {}),
          }
        : null;
    let shortCents = orders.map(() => 0);
    if (mismatch && totalMismatch) {
      const booked = bookChargedAmount(orders, computed, cents(expected));
      shortCents = booked.shortCents;
      tip = round2(tip + booked.excessCents / 100);
    }

    // Zahlungen nur fuer Bestellungen mit Restbetrag. `amount` ist das
    // Geld in der Zahlart, der Markenwert steht in `tokenAmount`; nur mit
    // Marken beglichen: Zahlart `tokens`, `amount` 0.
    const payable = orders
      .map((order, i) => ({
        order,
        amount: money[i],
        tokenCents: tokenCentsOf(order.id),
      }))
      .filter((p) => p.amount > 0 || p.tokenCents > 0);
    const moneyPayable = payable.filter((p) => p.amount > 0);
    const payableAmounts = moneyPayable.map((p) => p.amount);

    const payments: Payment[] = [];
    const tipOrderId = tip > 0 ? orders[orders.length - 1].id : null;
    payable.forEach(({ order, amount, tokenCents }) => {
      const moneyIndex = moneyPayable.findIndex((p) => p.order.id === order.id);
      const received =
        isCash && moneyIndex >= 0
          ? amountReceivedFor(moneyIndex, payableAmounts, dto.amountReceived)
          : undefined;
      const withMoney = amount > 0;
      const method = withMoney ? dto.paymentMethod : PaymentMethod.TOKENS;
      payments.push(
        manager.create(Payment, {
          orderId: order.id,
          amount,
          paymentMethod: method,
          paymentProvider: withMoney ? provider : PaymentProvider.TOKENS,
          providerTransactionId: withMoney
            ? dto.providerTransactionId?.trim() || null
            : null,
          status: PaymentTransactionStatus.CAPTURED,
          metadata: {
            // Pruef- und Wiederholungsschluessel (`totalMismatch`,
            // `reviewRequired`, `requestId`, `batch*`, `offStep`) setzt nur
            // der Server.
            ...clientPaymentMetadata(dto.metadata),
            batchId,
            batchOrderCount: orders.length,
            // Welche Bestellungen diese Kassierung umfasste (Wiederholungen
            // erkennen, `findBookedById`).
            batchOrderIds: [...dto.orderIds],
            ...(withMoney
              ? cashReceivedMetadata(dto.paymentMethod, amount, received)
              : {}),
            ...(tokens.tipAddedCents > 0 && order.id === tipOrderId
              ? { tokenExcessAsTip: tokens.tipAddedCents / 100 }
              : {}),
            ...(mismatch && withMoney ? { totalMismatch: mismatch } : {}),
            ...(options.requestId ? { requestId: options.requestId } : {}),
          },
          processedByDeviceId: deviceId,
          // Wer kassiert: Bedienung bzw. Mitglied der Sitzung.
          processedByWaiterId: attribution.waiterId,
          processedByUserId: attribution.userId,
          // Trinkgeld dieser Kassierung haengt an der letzten Bestellung.
          tipAmount:
            order.id === tipOrderId
              ? Math.min(tip, round2(amount + tokenCents / 100))
              : 0,
          tokenAmount: tokenCents / 100,
          tokenLines: paymentTokenLines(
            tokens.perOrder.get(order.id),
            tokens.types,
            organization?.settings?.vatExempt,
          ),
        }),
      );
    });
    if (payments.length) {
      await manager.save(payments);
      // Gespeicherte Defaults kommen als Text zurueck (decimal): fuer die
      // Antwort wieder Zahlen.
      for (const p of payments) {
        p.amount = Number(p.amount);
        p.tokenAmount = Number(p.tokenAmount ?? 0);
        p.tipAmount = Number(p.tipAmount ?? 0);
      }
    }

    // Zur Pruefung markieren: alle Bestellungen dieser Kassierung (eine
    // Kartenbelastung).
    if (mismatch) {
      for (const order of orders) {
        order.metadata = {
          ...(order.metadata ?? {}),
          reviewRequired: true,
          totalMismatch: {
            ...mismatch,
            batchId,
            paymentMethod: dto.paymentMethod,
            orderIds: [...dto.orderIds],
          },
        };
        adjusted.set(order.id, {
          ...(adjusted.get(order.id) ?? {}),
          reviewRequired: true,
        });
      }
    }

    const now = new Date();
    const settledWithoutPayment: string[] = [];
    orders.forEach((order, i) => {
      if (due[i] <= 0) settledWithoutPayment.push(order.id);
      order.paidAmount = round2(
        Number(order.paidAmount) + due[i] - shortCents[i] / 100,
      );
      order.paymentStatus =
        cents(Number(order.paidAmount)) >= cents(Number(order.total))
          ? PaymentStatus.PAID
          : order.paidAmount > 0
            ? PaymentStatus.PARTLY_PAID
            : PaymentStatus.UNPAID;
      // Minderbetrag einer belasteten Karte: Rest offen, Positionen auch.
      if (order.paymentStatus !== PaymentStatus.PAID) return;

      // Wie die Einzelzahlung: Positionen als bezahlt markieren und nur
      // abschliessen, wenn kein Stationsablauf mehr laeuft.
      const orderItems = itemsOf(order.id);
      for (const item of orderItems) item.paidQuantity = item.quantity;
      const workflowDone = orderItems
        .filter((item) => item.status !== OrderItemStatus.CANCELLED)
        .every(
          (item) =>
            !item.productionStationId ||
            item.status === OrderItemStatus.DELIVERED,
        );
      if (workflowDone) {
        order.status = OrderStatus.COMPLETED;
        order.completedAt = now;
      }
    });
    if (items.length) await manager.save(items);
    await manager.save(orders);

    const reloaded = await manager.find(Order, {
      where: { id: In(dto.orderIds) },
      relations: ['items'],
    });
    const reloadedById = new Map(reloaded.map((o) => [o.id, o]));
    const byId = new Map(orders.map((o) => [o.id, o]));

    const totalPaid = round2(
      payments.reduce((sum, p) => sum + Number(p.amount), 0),
    );
    const change =
      isCash && dto.amountReceived !== undefined
        ? round2(Math.max(0, dto.amountReceived - totalPaid))
        : 0;

    this.logger.log(
      `Device ${deviceId} batch ${batchId}: ${payments.length} payment(s), ${totalPaid.toFixed(2)} over ${orders.length} order(s)`,
    );
    if (mismatch) {
      this.logger.warn(
        `Device ${deviceId} batch ${batchId}: ${dto.paymentMethod} booked as charged ${mismatch.charged.toFixed(2)}, server due ${mismatch.due.toFixed(2)} — flagged for review`,
      );
    }

    return {
      orders: dto.orderIds.map((id) => reloadedById.get(id) ?? byId.get(id)!),
      payments,
      totalPaid,
      change,
      adjusted,
      settledWithoutPayment,
      ...(mismatch
        ? {
            review: {
              ...mismatch,
              batchId,
              paymentMethod: dto.paymentMethod,
              orderIds: [...dto.orderIds],
              paymentIds: payments.map((p) => p.id),
              deviceId,
              waiterId: attribution.waiterId,
              userId: attribution.userId,
            },
          }
        : {}),
    } satisfies SettledBatch;
  }

  /** Ergebnis einer Wiederholung: der gebuchte Stand, nichts Neues. */
  private async replayedBatch(
    manager: EntityManager,
    booked: BookedCharge,
    context: {
      orderIds: string[];
      locked: Order[];
      dto: BatchPaymentDto;
      requestId: string | undefined;
      deviceId: string;
      attribution: Attribution;
    },
  ): Promise<SettledBatch> {
    const { orderIds, dto, deviceId, attribution } = context;
    const payments = booked.payments;
    const reloaded = await manager.find(Order, {
      where: { id: In(orderIds) },
      relations: ['items'],
    });
    const reloadedById = new Map(reloaded.map((o) => [o.id, o]));
    const lockedById = new Map(context.locked.map((o) => [o.id, o]));
    for (const p of payments) {
      p.amount = Number(p.amount);
      p.tokenAmount = Number(p.tokenAmount ?? 0);
      p.tipAmount = Number(p.tipAmount ?? 0);
    }
    const totalPaid = round2(
      payments.reduce((sum, p) => sum + Number(p.amount), 0),
    );
    this.logger.warn(
      `Device ${deviceId}: ${dto.paymentMethod} already booked (${booked.rule}, ${payments.length} payment(s), ${totalPaid.toFixed(2)}) — repeat ignored`,
    );
    return {
      orders: orderIds.map((id) => reloadedById.get(id) ?? lockedById.get(id)!),
      payments,
      totalPaid,
      // Bargeld: Rueckgeld der ersten Buchung (nur die letzte Zahlung traegt
      // das erhaltene Geld, abzueglich dessen, was die anderen decken).
      change: round2(
        payments.reduce((sum, p) => {
          const received = Number(p.metadata?.amountReceived);
          return Number.isFinite(received)
            ? sum + Math.max(0, received - Number(p.amount))
            : sum;
        }, 0),
      ),
      adjusted: new Map(),
      settledWithoutPayment: [],
      tseSigned: true,
      replayed: true,
      repeat: {
        rule: booked.rule,
        orderIds: [...orderIds],
        bookedPaymentIds: payments.map((p) => p.id),
        bookedTotal: totalPaid,
        paymentMethod: dto.paymentMethod,
        providerTransactionId: dto.providerTransactionId?.trim() || null,
        expectedTotal: dto.expectedTotal ?? null,
        requestId: context.requestId ?? null,
        deviceId,
        waiterId: attribution.waiterId,
        userId: attribution.userId,
      },
    };
  }

  /**
   * Zahlbetrag einer Sammelzahlung abfragen, ohne zu buchen oder zu sperren
   * (`POST /device-api/orders/quote`, Design §3). Dieselbe Rechnung wie
   * `settle` (`computeBatch`); die Kasse kassiert genau `due` und schickt
   * ihn als `expectedTotal` mit. Prueft, was die Buchung unabhaengig von
   * der Zahlart prueft: Bestellungen da und offen, Eingaben auf dem
   * Schritt (noch ist kein Geld geflossen), Wertmarken erlaubt.
   */
  async quoteBatch(
    organizationId: string,
    dto: BatchQuoteDto,
  ): Promise<BatchQuote> {
    const manager = this.dataSource.manager;
    const organization = await manager.findOne(Organization, {
      where: { id: organizationId },
      select: OPERATING_MODE_SELECT,
    });
    assertPaymentsAllowed(organization);
    const tenders = mergeTenders(dto.tokens);
    if (tenders.length > 0) assertTokensAllowed(organization);
    const currency = orgCurrency(organization);
    assertFieldsOnStep(dto, ['tipAmount', 'discountAmount'], currency);

    const orders = await this.findBatchOrders(
      manager,
      organizationId,
      dto.orderIds,
      false,
    );
    assertBatchOrdersOpen(orders);
    const items = await manager.find(OrderItem, {
      where: { orderId: In(dto.orderIds) },
    });
    const computed = computeBatch(orders, dto, currency, {
      organization,
      itemsOf: (orderId) => items.filter((i) => i.orderId === orderId),
      tenders,
      tokenTypes: await this.tenderTypes(
        manager,
        organizationId,
        tenders,
        orders,
      ),
    });
    const tokenCents = [...computed.tokens.totalByOrder.values()].reduce(
      (sum, value) => sum + value,
      0,
    );
    return {
      orders: orders.map((o) => ({
        id: o.id,
        total: Number(o.total),
        roundingAmount: Number(o.roundingAmount || 0),
      })),
      due: computed.totalDue,
      tip: computed.tip,
      tokenAmount: tokenCents / 100,
      currency: currency.code,
    };
  }

  /**
   * Bestellungen einer Sammelzahlung laden (fuer die Buchung mit
   * `SELECT … FOR UPDATE`, feste Reihenfolge nach ID), in der Reihenfolge
   * der Anfrage — die letzte bekommt Trinkgeld/Bargeld. Fehlt eine: 404.
   */
  private async findBatchOrders(
    manager: EntityManager,
    organizationId: string,
    orderIds: string[],
    lock: boolean,
  ): Promise<Order[]> {
    const found = await manager.find(Order, {
      where: { id: In(orderIds), organizationId },
      order: { id: 'ASC' },
      ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    const byId = new Map(found.map((o) => [o.id, o]));
    const missing = orderIds.filter((id) => !byId.has(id));
    if (missing.length) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORDER_NOT_FOUND,
        message:
          missing.length === 1
            ? 'Eine der Bestellungen gibt es nicht (mehr).'
            : `${missing.length} der Bestellungen gibt es nicht (mehr).`,
        params: { orderIds: missing },
      });
    }
    return orderIds.map((id) => byId.get(id)!);
  }

  /** Markentypen der Kassierung (`loadTenderTypes`), leer ohne Marken. */
  private async tenderTypes(
    manager: EntityManager,
    organizationId: string,
    tenders: { tokenTypeId: string; count: number }[],
    orders: Order[],
  ): Promise<Map<string, TokenType>> {
    if (tenders.length === 0) return new Map();
    return loadTenderTypes(
      manager,
      organizationId,
      tenders.map((t) => t.tokenTypeId),
      orders.map((o) => o.eventId),
    );
  }

  /**
   * Protokoll der Organisation: belastete Karte gebucht und markiert
   * (System-Eintrag, `admin_user_id` NULL). Nach dem Commit und nie
   * blockierend — die Zahlung steht schon.
   */
  private async auditTotalMismatch(
    organizationId: string,
    review: PaymentReview,
  ): Promise<void> {
    try {
      const repo = this.dataSource.getRepository(AdminAuditLog);
      await repo.save(
        repo.create({
          adminUserId: null,
          organizationId,
          action: AdminAction.PAYMENT_TOTAL_MISMATCH,
          resourceType: 'payment_batch',
          resourceId: review.batchId,
          details: { ...review },
          ipAddress: SYSTEM_AUDIT_IP,
          userAgent: null,
        }),
      );
    } catch (error) {
      this.logger.error(
        `Audit payment_total_mismatch for batch ${review.batchId} not written: ${(error as Error).message}`,
      );
    }
    // Fuer die Organisation sichtbar: Verlauf jeder Bestellung
    // (`GET …/orders/:orderId/history`).
    try {
      const events = this.dataSource.getRepository(OrderEvent);
      await events.save(
        review.orderIds.map((orderId) =>
          events.create({
            organizationId,
            orderId,
            type: 'payment_total_mismatch',
            deviceId: review.deviceId,
            userId: review.userId,
            waiterId: review.waiterId,
            actorName: null,
            data: {
              batchId: review.batchId,
              paymentMethod: review.paymentMethod,
              expected: review.expected,
              due: review.due,
              charged: review.charged,
              ...(review.offStep ? { offStep: review.offStep } : {}),
            },
          }),
        ),
      );
    } catch (error) {
      this.logger.error(
        `Order events payment_total_mismatch for batch ${review.batchId} not written: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Verlauf jeder Bestellung: eine Wiederholung wurde erkannt und nicht
   * gebucht (`payment_repeat_ignored`, mit Regel und Betraegen). Nach dem
   * Commit, nie blockierend.
   */
  private async recordIgnoredRepeat(
    organizationId: string,
    repeat: IgnoredRepeat,
  ): Promise<void> {
    try {
      const events = this.dataSource.getRepository(OrderEvent);
      await events.save(
        repeat.orderIds.map((orderId) =>
          events.create({
            organizationId,
            orderId,
            type: 'payment_repeat_ignored',
            deviceId: repeat.deviceId,
            userId: repeat.userId,
            waiterId: repeat.waiterId,
            actorName: null,
            data: {
              rule: repeat.rule,
              paymentMethod: repeat.paymentMethod,
              providerTransactionId: repeat.providerTransactionId,
              expectedTotal: repeat.expectedTotal,
              requestId: repeat.requestId,
              bookedTotal: repeat.bookedTotal,
              bookedPaymentIds: repeat.bookedPaymentIds,
            },
          }),
        ),
      );
    } catch (error) {
      this.logger.error(
        `Order events payment_repeat_ignored not written: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Kassenbelege der Zahlungen (und Belege ueber 0,00) ueber die Cloud-TSE
   * signieren — parallel, mit Zeitbudget, nie blockierend. Laeuft vor jedem
   * Kuechenbon, damit es keine Kuechenbons ohne TSE-Spur gibt (Steuerberater
   * 2026-11-10, Frage 19) und vor dem Kassenbon (Frage 16). Setzt
   * `payment.tse`, `zeroReceipts` und `tseSigned`.
   */
  async signSettled(
    outcome: SettledBatch,
    actor: {
      deviceId?: string | null;
      waiterId?: string | null;
      userId?: string | null;
    } = {},
  ): Promise<void> {
    // Wiederholung: die Belege sind bei der ersten Buchung signiert.
    if (outcome.replayed) return;
    const tseSigning = this.tseSigning;
    const [signed, zeroReceipts] = tseSigning
      ? await Promise.all([
          tseSigning.signPayments(outcome.payments.map((p) => p.id)),
          Promise.all(
            outcome.settledWithoutPayment.map((orderId) =>
              tseSigning.signZeroReceipt(orderId, {
                terminal: actor.deviceId ?? null,
                waiterId: actor.waiterId ?? null,
                userId: actor.userId ?? null,
              }),
            ),
          ),
        ])
      : [new Map<string, TseReceiptView>(), [] as Array<TseReceiptView | null>];
    for (const payment of outcome.payments) {
      payment.tse = signed.get(payment.id) ?? null;
    }
    outcome.zeroReceipts = zeroReceipts.filter(
      (view): view is TseReceiptView => view !== null,
    );
    outcome.tseSigned = true;
  }

  /**
   * Nach dem Commit: zuerst die Kassenbelege ueber die Cloud-TSE
   * signieren (falls aktiv; parallel, mit Zeitbudget, nie blockierend),
   * dann Echtzeit-Events und Bondruck mit den TSE-Daten. Die Zahlungen im
   * Ergebnis bekommen `tse` (Vertrag: Cloud-TSE-Plan §8).
   */
  async afterCommit(
    organizationId: string,
    outcome: SettledBatch,
    actor: {
      deviceId?: string | null;
      waiterId?: string | null;
      userId?: string | null;
    } = {},
  ): Promise<void> {
    // Wiederholung einer gebuchten Zahlung: keine Ereignisse, kein Bon —
    // alles ist bei der ersten Buchung passiert. Im Verlauf der Bestellungen
    // steht, dass eine Wiederholung ignoriert wurde.
    if (outcome.replayed) {
      if (outcome.repeat) {
        await this.recordIgnoredRepeat(organizationId, outcome.repeat);
      }
      return;
    }
    const orderById = new Map(outcome.orders.map((o) => [o.id, o]));
    if (outcome.review) {
      await this.auditTotalMismatch(organizationId, outcome.review);
    }
    if (!outcome.tseSigned) await this.signSettled(outcome, actor);
    const signed = new Map<string, TseReceiptView>();
    for (const payment of outcome.payments) {
      const tse = (payment as { tse?: TseReceiptView | null }).tse;
      if (tse) signed.set(payment.id, tse);
    }

    for (const [orderId, changes] of outcome.adjusted) {
      const order = orderById.get(orderId);
      this.gatewayService.notifyOrderUpdated(
        organizationId,
        order?.eventId ?? null,
        orderId,
        changes,
      );
    }
    for (const orderId of outcome.settledWithoutPayment) {
      const order = orderById.get(orderId);
      if (!order) continue;
      this.gatewayService.notifyOrderUpdated(
        organizationId,
        order.eventId,
        orderId,
        { paymentStatus: order.paymentStatus, status: order.status },
      );
    }

    for (const payment of outcome.payments) {
      const order = orderById.get(payment.orderId);
      if (!order) continue;
      this.gatewayService.notifyPaymentReceived(organizationId, order.eventId, {
        orderId: order.id,
        orderNumber: order.orderNumber,
        paymentId: payment.id,
        amount: Number(payment.amount),
        paymentMethod: payment.paymentMethod,
        paidAmount: Number(order.paidAmount),
        totalAmount: Number(order.total),
        paymentStatus: order.paymentStatus,
      });

      // Bondruck wie bei der Einzelzahlung (Ausloeser payment_received).
      this.orderPrintService
        .handlePaymentReceived(organizationId, {
          orderId: order.id,
          orderNumber: order.orderNumber,
          paymentId: payment.id,
          amount: Number(payment.amount),
          paymentMethod: payment.paymentMethod,
          isFullyPaid: order.paymentStatus === PaymentStatus.PAID,
          order,
          amountReceived: payment.metadata?.amountReceived,
          tse: signed.get(payment.id) ?? null,
        })
        .catch((err) =>
          this.logger.error(
            `Auto-receipt on batch payment ${payment.id} failed: ${(err as Error).message}`,
          ),
        );
    }
  }
}
