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
