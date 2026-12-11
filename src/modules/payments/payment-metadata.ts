/**
 * Schluessel in `payments.metadata`, die nur der Server setzt (Pruefung
 * einer schon belasteten Karte mit abweichendem Betrag, Design §3). Von der
 * Kasse geschickt, wuerden sie eine Pruefung vortaeuschen oder verdecken.
 */
const SERVER_OWNED_KEYS = ['totalMismatch', 'reviewRequired'] as const;

/** Metadaten der Kasse ohne die Schluessel, die nur der Server setzt. */
export function clientPaymentMetadata(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object') return {};
  const copy: Record<string, unknown> = { ...metadata };
  for (const key of SERVER_OWNED_KEYS) delete copy[key];
  return copy;
}
