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
 *
 * Nur ergaenzen, nie umbenennen: Clients pruefen auf den Namen.
 */
export const API_CAPABILITIES = ['currency', 'tax-rates'] as const;

export type ApiCapability = (typeof API_CAPABILITIES)[number];
