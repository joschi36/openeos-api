import { roundToStep, type CurrencyDefinition } from '../../common/currency';
import type { Order } from '../../database/entities/order.entity';

/** Auf Rappen/Cent (tolerant gegen Gleitkomma-Rauschen wie 12.325). */
const toCents = (value: number): number =>
  Math.round(roundToStep(value, 0.01) * 100);

/**
 * Zahlbetrag vor Rundung und Trinkgeld: Waren abzueglich Rabatt, plus
 * Pfand und Servicegebuehr — das, was gerundet wird (Design §3).
 */
export function payableBeforeRounding(
  o: Pick<Order, 'subtotal' | 'discountAmount' | 'pfandTotal' | 'serviceFee'>,
): number {
  return (
    toCents(
      Number(o.subtotal || 0) -
        Number(o.discountAmount || 0) +
        Number(o.pfandTotal || 0) +
        Number(o.serviceFee || 0),
    ) / 100
  );
}

/**
 * 5-Rappen-Rundung (Design §3): rundet den Zahlbetrag vor Trinkgeld
 * kaufmaennisch (halb weg von null) auf den Schritt der Waehrung, haelt die
 * Differenz in `roundingAmount` fest und setzt `total` = Zahlbetrag +
 * Rundung + Trinkgeld. Gilt fuer jede Zahlart. EUR (Schritt 0,01) rundet
 * nichts: `roundingAmount` 0, `total` wie bisher.
 *
 * Erwartet `subtotal`, `discountAmount`, `pfandTotal`, `serviceFee` und
 * `tipAmount` schon aktuell; jede Stelle, die eine Bestellsumme bildet oder
 * aendert (Anlegen, Positionen, Storno, Rabatt an der Kasse), ruft das am
 * Ende auf.
 */
export function applyOrderRounding(
  order: Order,
  currency: CurrencyDefinition,
): void {
  const payableCents = toCents(payableBeforeRounding(order));
  const roundedCents = toCents(
    roundToStep(payableCents / 100, currency.roundingStep),
  );
  const roundingCents = roundedCents - payableCents;
  order.roundingAmount = roundingCents / 100;
  order.total = (roundedCents + toCents(Number(order.tipAmount || 0))) / 100;
}
