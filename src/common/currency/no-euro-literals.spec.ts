import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

const SRC = join(__dirname, '..', '..');

const PATTERNS: RegExp[] = [
  /toFixed\(2\)\.replace\('\.', ','\)/,
  /\$\{[^}]+\} €/,
  /currency: 'EUR'/,
];

/**
 * Orte, an denen EUR bewusst bleibt: die Waehrungsmodule selbst, die
 * deutschen Steuermodule (DSFinV-K, TSE) und der Changelog. Zeilen mit
 * `example` sind Swagger-Beispiele, keine Geldausgabe. Der Produkt-CSV-
 * Export schreibt Zahlen mit Dezimalkomma fuer Tabellenkalkulationen (ohne
 * Waehrung, der Import liest Punkt und Komma) — keine Geldanzeige.
 */
const EXCLUDED = [
  /^common\/currency\//,
  /\.spec\.ts$/,
  /(^|\/)dsfinvk\//,
  /(^|\/)tse\//,
  /(^|\/)changelog\.data\.ts$/,
  /(^|\/)products\/product-csv\.ts$/,
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory()
      ? files(full)
      : full.endsWith('.ts')
        ? [full]
        : [];
  });
}

describe('keine hartcodierten Euro-Formatierungen', () => {
  it('src/** formatiert Geld ueber formatMoney/orgCurrency', () => {
    const offenders: string[] = [];
    for (const file of files(SRC)) {
      const rel = relative(SRC, file).split(sep).join('/');
      if (EXCLUDED.some((re) => re.test(rel))) continue;
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const t = line.trim();
          if (/^(\/\/|\/?\*)/.test(t) || line.includes('example')) return;
          if (PATTERNS.some((re) => re.test(line)))
            offenders.push(`${rel}:${i + 1}: ${t}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});
