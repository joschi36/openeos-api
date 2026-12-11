import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Umsatzsteuersaetze wandern aus `common/constants/tax-rates.ts` in die
 * Tabelle `tax_rates` (mit Gueltigkeit, `valid_to` ausschliesslich).
 *
 * Nur Saetze, die fuer Vereine auf Veranstaltungen zaehlen: Regelsatz und
 * die ermaessigten Saetze fuer Speisen und Getraenke (vor Ort und zum
 * Mitnehmen), dazu 0. Exotische Saetze (Beherbergung, Kultur, Buecher)
 * fehlen bewusst. Ein Satz, den niemand geprueft hat, ist schlimmer als
 * kein Satz: er sieht richtig aus und landet auf einem Beleg. Laender ohne
 * Eintrag bekommen deshalb nur 0 (`TaxRatesService.allowedFor`).
 *
 * Geprueft am 2026-12-03. „TEDB“ = Datenbank „Taxes in Europe“ der
 * EU-Kommission (https://ec.europa.eu/taxation_customs/tedb/, verlinkt von
 * https://taxation-customs.ec.europa.eu/taxation/vat/vat-directive/vat-rates_en),
 * Stand inkl. der Aenderungen zum 2026-07-01. Nicht aufgenommen, weil
 * Quellen widerspruechlich oder Regionalsaetze: IE, PT, GR, HR, RO, LV,
 * CY, MT.
 *
 * Gueltig ab: DE 2007-01-01, sonst 2024-01-01, ausser die Quelle nennt
 * einen spaeteren Beginn (EE 24, FI 13,5, SE 6; FI 25,5 seit 2024-09-01,
 * SK 23/19/5 seit 2025-01-01). 2024-01-01 ist ein Platzhalter fuer Saetze,
 * die damals schon galten; Vorgaengersaetze (FI 24, SK 20/10/5, BG 9 %
 * Gastronomie bis 2024-12-31) sind bewusst nicht angelegt.
 *
 * `replaces_id`: ausdruecklicher Vorgaenger, den ein Satz abloest. Nur
 * solche Verknuepfungen verschiebt `TaxRateSuccessionJob`. Seeds haben
 * keine. Ein Land kann mehrere
 * ermaessigte Saetze haben (Label `reduced`, hoeherer zuerst).
 *
 * 0 %: `zeroNotTaxable` (0 % bei steuerpflichtigen Organisationen, nicht
 * steuerbar). Die Schweiz kennt keinen 0-%-Satz: `exempt` (0) steht fuer
 * von der Steuer ausgenommene Leistungen, gedruckt wird dafuer kein Satz
 * (`vatRulesFor('CH').exemptPrintsRate`). Der Sondersatz 3,8 %
 * (Beherbergung) fehlt wie alle exotischen Saetze.
 *
 * Gespiegelt in `src/modules/tax-rates/testing/seeded-tax-rates.ts`
 * (`tax-rates.db.spec.ts` vergleicht beides).
 */
export class CreateTaxRates1845010000000 implements MigrationInterface {
  name = 'CreateTaxRates1845010000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS tax_rates (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        country char(2) NOT NULL,
        rate decimal(5,2) NOT NULL,
        label_key varchar(20) NOT NULL,
        valid_from date NOT NULL,
        valid_to date,
        replaces_id uuid REFERENCES tax_rates(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_tax_rates_country_label_rate_from"
          UNIQUE (country, label_key, rate, valid_from)
      )
    `);
    await queryRunner.query(`
      INSERT INTO tax_rates (country, rate, label_key, valid_from, valid_to)
      VALUES
        -- DE: Quelle § 12 UStG; seit 2026-01-01 Speisen in der Gastronomie
        -- dauerhaft 7 %, Getraenke 19 %
        ('DE', 19, 'standard', '2007-01-01', NULL),
        ('DE', 7, 'reduced', '2007-01-01', NULL),
        ('DE', 0, 'zeroNotTaxable', '2007-01-01', NULL),
        -- AT: Quelle TEDB;
        -- https://www.usp.gv.at/aktuelles/newsliste/neuer_ustsatz.html. 10:
        -- Speisen (auch vor Ort), Wasser/Milchgetraenke; 20: sonstige
        -- Getraenke vor Ort, Alkohol, Merch. Nicht aufgenommen: 13 (Kultur,
        -- Ab-Hof-Wein), 4,9 (ab 2026-07 nur gelistete Grundnahrungsmittel im
        -- Handel)
        ('AT', 20, 'standard', '2024-01-01', NULL),
        ('AT', 10, 'reduced', '2024-01-01', NULL),
        ('AT', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- BE: Quelle TEDB; EY Tax Alert 2026-02-24 (geplante Aenderungen
        -- zurueckgenommen). 12: Speisen in Gastronomie/Catering ohne
        -- Getraenke; 21: Getraenke vor Ort, Alkohol, Merch; 6: Speisen und
        -- alkoholfreie Getraenke zum Mitnehmen. Eine Reform (0/9/22) wird
        -- diskutiert, ist aber nicht beschlossen
        ('BE', 21, 'standard', '2024-01-01', NULL),
        ('BE', 12, 'reduced', '2024-01-01', NULL),
        ('BE', 6, 'reduced', '2024-01-01', NULL),
        ('BE', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- BG: Quelle TEDB. Einheitlich 20 (Gastronomie-Satz 9 seit 2024
        -- entfallen)
        ('BG', 20, 'standard', '2024-01-01', NULL),
        ('BG', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- CH: Quelle ESTV https://www.estv.admin.ch/de/mwst-steuersaetze-schweiz
        -- (CH ist nicht in der TEDB). 8,1: Konsum vor Ort, Alkohol, Merch;
        -- 2,6: Speisen und alkoholfreie Getraenke zum Mitnehmen. Nicht
        -- aufgenommen: 3,8 (Beherbergung)
        ('CH', 8.1, 'standard', '2024-01-01', NULL),
        ('CH', 2.6, 'reduced', '2024-01-01', NULL),
        ('CH', 0, 'exempt', '2024-01-01', NULL),
        -- CZ: Quelle TEDB; dauc.cz (Sekundaerquelle zu 2027). 12: Speisen
        -- (Handel und Gastronomie); 21: Getraenke (ausser
        -- Leitungswasser/Milchgetraenke), Bier, Alkohol, Merch. Ab 2027-01-01
        -- alkoholfreie Getraenke in der Gastronomie 12 (dann pruefen)
        ('CZ', 21, 'standard', '2024-01-01', NULL),
        ('CZ', 12, 'reduced', '2024-01-01', NULL),
        ('CZ', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- DK: Quelle TEDB. Einheitlich 25
        ('DK', 25, 'standard', '2024-01-01', NULL),
        ('DK', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- EE: Quelle TEDB. Regelsatz 24 seit 2025-07-01; kein ermaessigter
        -- Satz fuer Speisen/Getraenke
        ('EE', 24, 'standard', '2025-07-01', NULL),
        ('EE', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- ES: Quelle TEDB. 10: Hosteleria (Speisen und Getraenke zum Verzehr,
        -- auch Alkohol); 21: Alkohol im Handel, Merch. Nicht aufgenommen: 4
        -- (Grundnahrungsmittel im Handel); Kanaren: IGIC statt MwSt
        ('ES', 21, 'standard', '2024-01-01', NULL),
        ('ES', 10, 'reduced', '2024-01-01', NULL),
        ('ES', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- FI: Quelle TEDB;
        -- https://vero.fi/yritykset-ja-yhteisot/verot-ja-maksut/arvonlisaverotus/arvonlisaveroprosentit/.
        -- 13,5 (seit 2026-01-01): Lebensmittel, alkoholfreie Getraenke,
        -- Gastronomie; 25,5: Alkohol, Merch
        ('FI', 25.5, 'standard', '2024-09-01', NULL),
        ('FI', 13.5, 'reduced', '2026-01-01', NULL),
        ('FI', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- FR: Quelle TEDB. 10: Verzehr vor Ort und zum sofortigen Verzehr;
        -- 20: Alkohol, Merch; 5,5: verpackte Lebensmittel/Getraenke zum
        -- spaeteren Verzehr
        ('FR', 20, 'standard', '2024-01-01', NULL),
        ('FR', 10, 'reduced', '2024-01-01', NULL),
        ('FR', 5.5, 'reduced', '2024-01-01', NULL),
        ('FR', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- HU: Quelle TEDB. 5: Speisen und vor Ort zubereitete alkoholfreie
        -- Getraenke in der Gastronomie, Grundnahrungsmittel; 18:
        -- Milch-/Back-/Getreideprodukte; 27: Alkohol, verpackte Softdrinks,
        -- Merch
        ('HU', 27, 'standard', '2024-01-01', NULL),
        ('HU', 18, 'reduced', '2024-01-01', NULL),
        ('HU', 5, 'reduced', '2024-01-01', NULL),
        ('HU', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- IT: Quelle TEDB. 10: Somministrazione (Speisen und Getraenke vor
        -- Ort, auch Alkohol); 22: Getraenke im Handel, Merch. Nicht
        -- aufgenommen: 4/5 (Grundnahrungsmittel im Handel)
        ('IT', 22, 'standard', '2024-01-01', NULL),
        ('IT', 10, 'reduced', '2024-01-01', NULL),
        ('IT', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- LT: Quelle TEDB. Kein ermaessigter Satz fuer Speisen/Getraenke
        ('LT', 21, 'standard', '2024-01-01', NULL),
        ('LT', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- LU: Quelle TEDB. 3: Lebensmittel, alkoholfreie Getraenke,
        -- Gastronomie ohne Alkohol; 17: Alkohol, Merch. Nicht aufgenommen: 14
        -- (Flaschenwein), 8
        ('LU', 17, 'standard', '2024-01-01', NULL),
        ('LU', 3, 'reduced', '2024-01-01', NULL),
        ('LU', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- NL: Quelle TEDB. 9: Speisen und alkoholfreie Getraenke (vor Ort und
        -- zum Mitnehmen, auch Vereinskantinen); 21: Alkohol, Merch
        ('NL', 21, 'standard', '2024-01-01', NULL),
        ('NL', 9, 'reduced', '2024-01-01', NULL),
        ('NL', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- PL: Quelle TEDB. 8: Gastronomie (PKWiU 56) ausser Kaffee, Tee,
        -- Softdrinks, Wasser, Alkohol (23); 23: Merch. Nicht aufgenommen: 5
        -- (Lebensmittel im Handel)
        ('PL', 23, 'standard', '2024-01-01', NULL),
        ('PL', 8, 'reduced', '2024-01-01', NULL),
        ('PL', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- SE: Quelle TEDB; https://data.riksdagen.se/dokument/HD0355.html
        -- (Prop. 2025/26:55). 12: Gastronomie vor Ort; 6 (befristet
        -- 2026-04-01 bis 2027-12-31): Lebensmittel und alkoholfreie
        -- Getraenke als Ware, auch zum Mitnehmen; 25: Alkohol, Merch
        ('SE', 25, 'standard', '2024-01-01', NULL),
        ('SE', 12, 'reduced', '2024-01-01', NULL),
        ('SE', 6, 'reduced', '2026-04-01', '2028-01-01'),
        ('SE', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- SI: Quelle TEDB. 9,5: Speisen, Lebensmittel; 22: Getraenke vor
        -- Ort, Alkohol, Merch
        ('SI', 22, 'standard', '2024-01-01', NULL),
        ('SI', 9.5, 'reduced', '2024-01-01', NULL),
        ('SI', 0, 'zeroNotTaxable', '2024-01-01', NULL),
        -- SK: Quelle TEDB. 5: Speisen in der Gastronomie,
        -- Grundnahrungsmittel; 19: alkoholfreie Getraenke vor Ort, sonstige
        -- Lebensmittel; 23: Alkohol, Merch
        ('SK', 23, 'standard', '2025-01-01', NULL),
        ('SK', 19, 'reduced', '2025-01-01', NULL),
        ('SK', 5, 'reduced', '2025-01-01', NULL),
        ('SK', 0, 'zeroNotTaxable', '2024-01-01', NULL)
      ON CONFLICT (country, label_key, rate, valid_from) DO NOTHING
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS tax_rates`);
  }
}
