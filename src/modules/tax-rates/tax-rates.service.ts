import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { vatRulesFor } from '../../common/vat/country-vat-rules';
import {
  TaxRate,
  type TaxLabelKey,
} from '../../database/entities/tax-rate.entity';

export type { TaxLabelKey };

/** Ein waehlbarer Steuersatz mit dem Schluessel fuer seine Beschriftung. */
export interface TaxRateOption {
  /** Prozentsatz. */
  rate: number;
  labelKey: TaxLabelKey;
}

/** Was der Dienst von einer Organisation braucht. */
export interface TaxRatesOrg {
  country?: string | null;
  settings?: { vatExempt?: boolean; timezone?: string } | null;
}

export const DEFAULT_TIMEZONE = 'Europe/Berlin';

/** Reihenfolge in der Auswahl. */
const LABEL_ORDER: TaxLabelKey[] = [
  'standard',
  'reduced',
  'special',
  'zero',
  'zeroNotTaxable',
  'exempt',
];

const ZERO: TaxRateOption = { rate: 0, labelKey: 'zero' };

/**
 * Normalsatz ohne bzw. mit unbekanntem Land: wie `vatRulesFor(null)`
 * deutsch — der Satz, der vor den Laenderregeln fest im Code stand.
 */
export const LEGACY_STANDARD_RATE = 19;

/**
 * Satz-Art, die fuer Produkte (und den Speisekarten-Import) nicht
 * waehlbar ist: der Sondersatz (CH 3,8 %) gilt nur fuer Beherbergung.
 */
export const PRODUCT_HIDDEN_TAX_LABEL: TaxLabelKey = 'special';

/** Kalendertag (`YYYY-MM-DD`) des Zeitpunkts in der Zeitzone. */
export function localDate(at: Date, timeZone: string): string {
  const format = (zone: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at);
  try {
    return format(timeZone);
  } catch {
    return format(DEFAULT_TIMEZONE);
  }
}

/**
 * Welche Umsatzsteuersaetze darf eine Organisation heute waehlen?
 *
 * Die Saetze stehen in `tax_rates` (Land, Gueltigkeit `valid_from`
 * einschliesslich, `valid_to` ausschliesslich). „Heute“ ist der Kalendertag
 * in der Zeitzone der Organisation. Eine steuerbefreite Organisation
 * (alles ausser ausdruecklichem `vatExempt: false`) und ein unbekanntes
 * Land bekommen nur 0: lieber keine Auswahl anbieten als eine falsche.
 */
@Injectable()
export class TaxRatesService {
  constructor(
    @InjectRepository(TaxRate)
    private readonly repository: Repository<TaxRate>,
  ) {}

  async allowedFor(
    org: TaxRatesOrg,
    at: Date = new Date(),
  ): Promise<TaxRateOption[]> {
    if (org.settings?.vatExempt !== false) return [ZERO];
    const options = await this.countryRates(org, at);
    return options.length > 0 ? options : [ZERO];
  }

  /**
   * Saetze des Landes der Organisation, gueltig an ihrem heutigen
   * Kalendertag — unabhaengig von `vatExempt`. Fuer Satz-Snapshots, die
   * auch Kleinunternehmer festhalten (Pfandart, Servicegebuehr, Trinkgeld
   * ohne Ware): ob MwSt ausgewiesen wird, entscheidet erst die Auswertung.
   * Leer ohne bzw. mit unbekanntem Land.
   */
  async countryRates(
    org: TaxRatesOrg,
    at: Date = new Date(),
  ): Promise<TaxRateOption[]> {
    const country = (org.country || '').toUpperCase();
    if (!country) return [];

    const today = localDate(at, org.settings?.timezone || DEFAULT_TIMEZONE);
    const rows = await this.repository.find({ where: { country } });
    return rows
      .filter(
        (row) =>
          String(row.validFrom) <= today &&
          (row.validTo == null || String(row.validTo) > today),
      )
      .sort(
        (a, b) =>
          LABEL_ORDER.indexOf(a.labelKey) - LABEL_ORDER.indexOf(b.labelKey) ||
          // Mehrere ermaessigte Saetze (z. B. BE 12 / 6): hoeherer zuerst.
          Number(b.rate) - Number(a.rate),
      )
      .map((row) => ({ rate: Number(row.rate), labelKey: row.labelKey }));
  }

  /**
   * Normalsatz des Landes der Organisation (heute), unabhaengig von
   * `vatExempt`. Ohne Land `LEGACY_STANDARD_RATE` (19, Bestand aus der
   * Zeit, als es nur Deutschland gab); ein Land ohne hinterlegte Saetze
   * bekommt 0 — ein ungeprueftes 19 % waere schlimmer als keins.
   */
  async countryStandardRate(org: TaxRatesOrg, at?: Date): Promise<number> {
    if (!org.country) return LEGACY_STANDARD_RATE;
    const options = await this.countryRates(org, at);
    return options.find((o) => o.labelKey === 'standard')?.rate ?? 0;
  }

  /**
   * Saetze, die eine Pfandart haben darf: alle Saetze des Landes (der Satz
   * wird auch bei steuerbefreiten Organisationen festgehalten, wirkt dort
   * aber nicht). Ohne bzw. mit unbekanntem Land nur 0. Ob Pfand ueberhaupt
   * einen Satz hat, sagen die Laenderregeln (`vatRulesFor`).
   */
  async pfandVatRates(org: TaxRatesOrg, at?: Date): Promise<number[]> {
    const options = await this.countryRates(org, at);
    return options.length > 0 ? options.map((o) => o.rate) : [0];
  }

  /**
   * Voreingestellter Pfandsatz: Normalsatz des Landes; ohne bzw. mit
   * unbekanntem Land und dort, wo Pfand kein Entgelt ist (CH), 0.
   */
  async defaultPfandVatRate(org: TaxRatesOrg, at?: Date): Promise<number> {
    if (!vatRulesFor(org.country).pfandTaxable) return 0;
    const options = await this.countryRates(org, at);
    return options.find((o) => o.labelKey === 'standard')?.rate ?? 0;
  }
}

/**
 * Einen deutschen Satz (Demo-Inhalte, Speisekarten-Vorschlag: 19 / 7 / 0)
 * auf die Auswahl `options` abbilden: steht er dort, bleibt er; sonst
 * 19 → Normalsatz, 7 → erster (hoechster) ermaessigter Satz (ohne einen:
 * Normalsatz), alles andere → 0. Nur ein Vorschlag, den der Verein prueft.
 */
export function mapGermanTaxRate(
  rate: number,
  options: readonly TaxRateOption[],
): number {
  if (options.some((o) => o.rate === rate)) return rate;
  const standard = options.find((o) => o.labelKey === 'standard')?.rate;
  const reduced = options.find((o) => o.labelKey === 'reduced')?.rate;
  if (rate === 19) return standard ?? 0;
  if (rate === 7) return reduced ?? standard ?? 0;
  return 0;
}
