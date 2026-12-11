/**
 * Schweizer MWST-Nummer (Art. 26 Abs. 2 lit. a MWSTG): die UID mit dem
 * Zusatz „MWST“, Format `CHE-123.456.789 MWST`. Der Zusatz darf auch
 * franzoesisch (`TVA`) oder italienisch (`IVA`) sein, die englische
 * Abkuerzung `VAT` ist nicht erlaubt (ESTV, „Unternehmens-
 * Identifikationsnummer (UID)“; Recherche 2026-12-05 §6).
 *
 * Gross-/Kleinschreibung, Leerzeichen und fehlende Trennzeichen (`-`, `.`)
 * werden toleriert. Fehlt der Zusatz (`CHE-123.456.789`, so wie viele
 * Vereine ihre Nummer bisher gespeichert haben), gilt „MWST“. Die
 * Pruefziffer der UID wird nicht geprueft.
 */
const SWISS_VAT_NUMBER = /^CHE-?(\d{3})\.?(\d{3})\.?(\d{3})(MWST|TVA|IVA)?$/;

/**
 * Die MWST-Nummer in der gedruckten Form `CHE-123.456.789 MWST` (ohne
 * Zusatz eingegeben: „MWST“), oder `null`, wenn der Wert keine gueltige
 * Schweizer MWST-Nummer ist.
 */
export function swissVatNumber(
  value: string | null | undefined,
): string | null {
  if (typeof value !== 'string') return null;
  const match = SWISS_VAT_NUMBER.exec(value.replace(/\s+/g, '').toUpperCase());
  if (!match) return null;
  const [, a, b, c, suffix = 'MWST'] = match;
  return `CHE-${a}.${b}.${c} ${suffix}`;
}

/** Gilt fuer das Land das Schweizer Format der MWST-Nummer? */
export function usesSwissVatNumber(
  country: string | null | undefined,
): boolean {
  return (country ?? '').trim().toUpperCase() === 'CH';
}
