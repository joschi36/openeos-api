/**
 * Umsatzsteuer ist nicht nur ein Satz: die Rechnung steckt voller
 * deutscher Regeln. Diese Regeln je Land (Design §4a, Quellen in
 * `docs/chf-support/ch-vat-research.md`):
 *
 * | Regel              | DE (wie bisher)                                  | CH |
 * |--------------------|--------------------------------------------------|----|
 * | `pfandTaxable`     | ja, Satz der Pfandart (Abschn. 10.1 Abs. 8 UStAE) | nein: kein Entgelt, wenn eigene Zeile und bei Rueckgabe erstattet (Art. 18 Abs. 2 lit. h MWSTG, MI 04 Ziff. 3.7) |
 * | `tipsTaxable`      | Trinkgeld an den Verein (TrinkgeldAG) ist Entgelt | nein: steht dem Personal zu (BI 08 Ziff. 8.3); v1 behandelt jedes Trinkgeld so |
 * | `exemptPrintsRate` | 0 % wird wie jeder Satz gedruckt                  | nein: es gibt keinen 0-%-Satz; wer bei einer ausgenommenen Leistung einen Satz druckt, optiert (Art. 22) und schuldet die Steuer (Art. 27) |
 *
 * Wertmarken folgen in beiden Laendern denselben Regeln (Mehrzweck =
 * Wertgutschein, Einzweck = Leistungsgutschein), siehe `token-rules.ts`.
 * Unbekannte Laender und Organisationen ohne Land rechnen deutsch — wie
 * vor der Einfuehrung der Laenderregeln.
 */
export interface CountryVatRules {
  /** Pfand gehoert zum Entgelt (zum Satz seiner Pfandart). */
  pfandTaxable: boolean;
  /** Trinkgeld an den Verein gehoert zum Entgelt (Satz der Ware). */
  tipsTaxable: boolean;
  /** Positionen mit 0 % (ausgenommen/steuerfrei) zeigen ihren Satz. */
  exemptPrintsRate: boolean;
}

export const DE_VAT_RULES: Readonly<CountryVatRules> = Object.freeze({
  pfandTaxable: true,
  tipsTaxable: true,
  exemptPrintsRate: true,
});

export const CH_VAT_RULES: Readonly<CountryVatRules> = Object.freeze({
  pfandTaxable: false,
  tipsTaxable: false,
  exemptPrintsRate: false,
});

const COUNTRY_VAT_RULES: Readonly<Record<string, Readonly<CountryVatRules>>> = {
  DE: DE_VAT_RULES,
  CH: CH_VAT_RULES,
};

/** Regeln fuer das Land der Organisation (ISO 3166-1, Gross/klein egal). */
export function vatRulesFor(
  country: string | null | undefined,
): CountryVatRules {
  const key = country ? country.toUpperCase() : '';
  return { ...(COUNTRY_VAT_RULES[key] ?? DE_VAT_RULES) };
}
