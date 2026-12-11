const COUNTRY_CURRENCIES: Readonly<Record<string, string[]>> = {
  DE: ['EUR'],
  AT: ['EUR'],
  CH: ['CHF'],
};

export function allowedCurrencies(
  country: string | null | undefined,
): string[] {
  const key = country ? country.toUpperCase() : '';
  return [...(COUNTRY_CURRENCIES[key] ?? ['EUR'])];
}

export function defaultCurrency(country: string | null | undefined): string {
  return allowedCurrencies(country)[0];
}

/**
 * Organisationen, die nur in EUR fuehren duerfen: Deutschland und
 * Organisationen ohne Land (gelten ueberall als deutsch). Cloud-TSE und
 * DSFinV-K kennen keine andere Waehrung; auch ein Super-Admin setzt hier
 * keine Ausnahme.
 */
export function eurOnlyCountry(country: string | null | undefined): boolean {
  return (country || 'DE').trim().toUpperCase() === 'DE';
}
