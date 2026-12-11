/**
 * Schluessel in `payments.metadata`, die nur der Server setzt. Von der
 * Kasse (oder der Verwaltung) geschickt, wuerden sie eine Pruefung
 * vortaeuschen oder verdecken (`totalMismatch`, `reviewRequired`, Design
 * §3) bzw. eine Buchung als Wiederholung einer anderen ausgeben, sodass
 * nichts gebucht wird und die Bestellungen offen bleiben (`requestId`,
 * `batchId`, `batchOrderIds`, `batchOrderCount`, `offStep`; gelesen von
 * der Erkennung von Wiederholungen der Sammelzahlung). Gilt fuer die
 * Sammelzahlung, die Bestellung mit Zahlung und die Einzel- und
 * Teilzahlung der Verwaltung; die Sammelzahlung setzt ihre Schluessel
 * danach selbst.
 */
export const SERVER_OWNED_PAYMENT_METADATA_KEYS = [
  'totalMismatch',
  'reviewRequired',
  'requestId',
  'batchId',
  'batchOrderIds',
  'batchOrderCount',
  'offStep',
] as const;

/** Metadaten der Kasse ohne die Schluessel, die nur der Server setzt. */
export function clientPaymentMetadata(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object') return {};
  const copy: Record<string, unknown> = { ...metadata };
  for (const key of SERVER_OWNED_PAYMENT_METADATA_KEYS) delete copy[key];
  return copy;
}
