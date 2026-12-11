import { BadRequestException } from '@nestjs/common';

import { ErrorCodes, ErrorReasons } from '../../common/constants/error-codes';
import type { CurrencyDefinition } from '../../common/currency';
import { OrderStatus } from '../../database/entities/order.entity';
import { OrderItemStatus } from '../../database/entities/order-item.entity';

/** Was die Aufteilung von einer Position braucht. */
export interface SplitOrderItem {
  id: string;
  productName: string;
  quantity: number;
  paidQuantity: number | null;
  unitPrice: number | string;
  optionsPrice: number | string | null;
  status: OrderItemStatus | `${OrderItemStatus}`;
}

export interface SplitOrder<I extends SplitOrderItem = SplitOrderItem> {
  status: OrderStatus | `${OrderStatus}`;
  total: number | string;
  paidAmount: number | string;
  /** Rundung der Bestellung (CHF 0.05, `applyOrderRounding`); fehlt = 0. */
  roundingAmount?: number | string | null;
  items: I[];
}

export interface SplitLine {
  orderItemId: string;
  quantity: number;
}

export interface SplitPlan<I extends SplitOrderItem = SplitOrderItem> {
  /** Zu buchender Betrag, aus den Positionen berechnet (Cent genau). */
  amount: number;
  lines: { item: I; quantity: number; amount: number }[];
}

/** Abweichung zwischen gesendetem und berechnetem Betrag (Rundung). */
const AMOUNT_TOLERANCE = 0.01;

const cents = (value: number): number => Math.round(value * 100) / 100;

function invalid(
  why: string,
  message: string,
  params?: Record<string, unknown>,
): BadRequestException {
  return new BadRequestException({
    code: ErrorCodes.VALIDATION_ERROR,
    reason: why,
    message,
    ...(params ? { params } : {}),
  });
}

/** Warenwert einer Position in Cent (Stueckpreis inkl. Optionen × Menge). */
function itemCents(item: SplitOrderItem, quantity: number): number {
  const unit = Number(item.unitPrice) + Number(item.optionsPrice || 0);
  return Math.round(unit * 100) * quantity;
}

/** Abrunden auf den Schritt (in Cent); Schritt 1 (EUR) laesst alles, wie es ist. */
function floorToStep(value: number, stepCents: number): number {
  return Math.floor(value / stepCents) * stepCents;
}

/**
 * Teilzahlung nach Positionen pruefen und berechnen — gemeinsam fuer die
 * Kasse (`POST /device-api/payments/split`) und die Verwaltung
 * (`POST /organizations/:id/payments/split`).
 *
 * - Jede Position gehoert zur Bestellung und ist nicht storniert; mehrfach
 *   genannte Positionen werden zusammengezaehlt.
 * - Je Position hoechstens die noch unbezahlte Menge, ganze Stueck > 0.
 * - Der gesendete Betrag entspricht der Summe der Positionen (oder dem
 *   gerundeten Teil); gebucht wird der berechnete Betrag.
 * - Die Summe uebersteigt nie den offenen Betrag der Bestellung.
 *
 * Rundung auf den Schritt der Waehrung (CHF 0.05, Design §3):
 * - P = Warenwert aller schon bezahlten Stueck (bezahlte Mengen). Ein Teil
 *   ist `abrunden(P nachher) − abrunden(P vorher)`. Die Teile nach
 *   Positionen ergeben zusammen also immer `abrunden(P)` — nie mehr als
 *   der gerundete Wert der bezahlten Positionen. Storniert man den
 *   unbezahlten Rest, liegt die neu gerundete Summe nie unter dem schon
 *   Bezahlten (kein ORDER_PAID_REFUND_REQUIRED fuer unbezahlte Positionen).
 * - Der Teil, nach dem keine Position mehr offen ist, begleicht die
 *   Bestellung: er nimmt den Rest bis zum Warenwert aller Positionen plus
 *   der Rundung der Bestellung. Zusammen ergeben die Teile genau die
 *   gerundete Summe; offen bleibt hoechstens, was keine Position ist
 *   (Trinkgeld, Pfand, Gebuehr — alles auf dem Schritt).
 * - EUR (Schritt 0.01, Rundung 0): jeder Teil ist genau die Summe seiner
 *   Positionen, wie bisher.
 */
export function planSplitPayment<I extends SplitOrderItem>(
  order: SplitOrder<I>,
  lines: SplitLine[],
  amount: number,
  currency: CurrencyDefinition,
): SplitPlan<I> {
  if (order.status === OrderStatus.CANCELLED) {
    throw invalid(
      ErrorReasons.ORDER_CANCELLED_CANNOT_COMPLETE,
      'Stornierte Bestellungen können nicht bezahlt werden',
    );
  }
  if (!Array.isArray(lines) || lines.length === 0) {
    throw invalid(
      ErrorReasons.PAYMENT_AMOUNT_MISMATCH,
      'Wähle mindestens eine Position aus',
    );
  }

  const requested = new Map<string, number>();
  for (const line of lines) {
    if (!Number.isInteger(line.quantity) || line.quantity < 1) {
      throw invalid(
        ErrorReasons.INSUFFICIENT_UNPAID_QUANTITY,
        'Die Menge muss eine ganze Zahl größer als 0 sein',
      );
    }
    requested.set(
      line.orderItemId,
      (requested.get(line.orderItemId) ?? 0) + line.quantity,
    );
  }

  const planned: SplitPlan<I>['lines'] = [];
  for (const [orderItemId, quantity] of requested) {
    const item = order.items.find((i) => i.id === orderItemId);
    if (!item) {
      throw invalid(
        ErrorReasons.ORDER_ITEM_NOT_FOUND,
        `Bestellposition ${orderItemId} nicht gefunden`,
      );
    }
    const unpaid =
      item.status === OrderItemStatus.CANCELLED
        ? 0
        : item.quantity - (item.paidQuantity ?? 0);
    if (quantity > unpaid) {
      throw invalid(
        ErrorReasons.INSUFFICIENT_UNPAID_QUANTITY,
        `Nicht genügend unbezahlte Menge für ${item.productName} (${Math.max(unpaid, 0)} verfügbar)`,
        { product: item.productName },
      );
    }
    const unitPrice = Number(item.unitPrice) + Number(item.optionsPrice || 0);
    planned.push({ item, quantity, amount: cents(unitPrice * quantity) });
  }

  const itemSum = cents(planned.reduce((sum, l) => sum + l.amount, 0));
  const expected = steppedPart(order, requested, currency);
  // Die Kasse schickt die Summe der Positionen oder schon den gerundeten Teil.
  if (
    !Number.isFinite(amount) ||
    (Math.abs(amount - itemSum) > AMOUNT_TOLERANCE &&
      Math.abs(amount - expected) > AMOUNT_TOLERANCE)
  ) {
    throw invalid(
      ErrorReasons.PAYMENT_AMOUNT_MISMATCH,
      `Berechneter Betrag (${expected.toFixed(2)}) stimmt nicht mit dem Zahlungsbetrag (${amount}) überein`,
      { expected: expected.toFixed(2), received: amount },
    );
  }

  if (itemSum < 0.01 || expected < 0.01) {
    throw invalid(
      ErrorReasons.PAYMENT_AMOUNT_MISMATCH,
      'Die gewählten Positionen ergeben keinen zu zahlenden Betrag',
      { expected: expected.toFixed(2), received: amount },
    );
  }

  const remaining = cents(Number(order.total) - Number(order.paidAmount));
  if (expected > remaining + 0.005) {
    throw invalid(
      ErrorReasons.PAYMENT_EXCEEDS_REMAINING,
      `Die Positionen (${expected.toFixed(2)}) übersteigen den offenen Betrag (${remaining.toFixed(2)}). Kassiere den Rest ohne Aufteilung.`,
      { amount: expected, remaining },
    );
  }

  return { amount: expected, lines: planned };
}

/**
 * Zu buchender Teil fuer die gewaehlten Mengen (siehe `planSplitPayment`):
 * kumuliert abgerundet, der begleichende Teil nimmt den Rest. Rein (keine
 * Seiteneffekte); die Vektoren `cumulativeSplit` in
 * `common/currency/rounding-vectors.json` beschreiben die Regel fuer die
 * Kassen.
 */
export function steppedPart<I extends SplitOrderItem>(
  order: SplitOrder<I>,
  requested: Map<string, number>,
  currency: CurrencyDefinition,
): number {
  const stepCents = Math.max(1, Math.round(currency.roundingStep * 100));
  let paidBefore = 0;
  let paidAfter = 0;
  let allItems = 0;
  let settles = true;
  for (const item of order.items) {
    if (item.status === OrderItemStatus.CANCELLED) continue;
    const paid = item.paidQuantity ?? 0;
    const now = paid + (requested.get(item.id) ?? 0);
    paidBefore += itemCents(item, paid);
    paidAfter += itemCents(item, now);
    allItems += itemCents(item, item.quantity);
    if (now < item.quantity) settles = false;
  }
  const rounding = Math.round(Number(order.roundingAmount || 0) * 100);
  const part = settles
    ? allItems + rounding - floorToStep(paidBefore, stepCents)
    : floorToStep(paidAfter, stepCents) - floorToStep(paidBefore, stepCents);
  return part / 100;
}
