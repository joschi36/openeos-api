/**
 * Was diese API kann, als Liste in jeder Organisations-Antwort
 * (`capabilities`: `GET /organizations/:id` und die anderen
 * Organisations-Antworten, `GET /device-api/organization`). Web und Kasse
 * laufen auch gegen einen API-Stand ohne eine Faehigkeit: neue Felder und
 * Endpunkte nutzen sie erst, wenn die Faehigkeit hier steht. So lassen sich
 * API und Web getrennt ausrollen und zurueckrollen.
 *
 * - `currency`: Waehrungsdefinition `currency` (Organisation, Druckauftrag)
 *   und Formate je Waehrung.
 * - `tax-rates`: `GET /organizations/:id/tax-rates` (auch `?scope=country`).
 * - `rounding`: Rundung auf den Schritt der Waehrung (CHF 0.05) durch den
 *   Server: `roundingAmount` an der Bestellung (in `total` enthalten),
 *   400 AMOUNT_NOT_ON_STEP fuer Betraege ausserhalb des Schritts,
 *   Rundungszeile auf Bon, Bericht und Export.
 * - `payment-quote`: der Server nennt den Zahlbetrag
 *   (`POST /device-api/orders/quote`), `expectedTotal` und `requestId` an
 *   Sammelzahlung und Bestellung mit Zahlung (Antwort `replayed` bzw.
 *   `paymentReplayed`), 409 PAYABLE_TOTAL_MISMATCH /
 *   PAYMENT_TRANSACTION_ALREADY_BOOKED, Pruefmarkierung `reviewRequired`
 *   mit Filter und `POST …/orders/:orderId/review/resolve`. Ohne die
 *   Faehigkeit lehnt die API `expectedTotal`/`requestId` als unbekannte
 *   Felder ab (400).
 *
 * Nur ergaenzen, nie umbenennen: Clients pruefen auf den Namen.
 */
export const API_CAPABILITIES = [
  'currency',
  'tax-rates',
  'rounding',
  'payment-quote',
] as const;

export type ApiCapability = (typeof API_CAPABILITIES)[number];
