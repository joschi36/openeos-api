import {
  BUILTIN_PRINT_TEMPLATES,
  PFAND_RETURN_RECEIPT_TEMPLATE,
  TOKEN_RECEIPT_TEMPLATE,
  RECEIPT_TEMPLATE,
  REFUND_RECEIPT_TEMPLATE,
  TSE_PRINT_BLOCK,
  TSE_RECEIPT_TEMPLATES,
  WAITER_SETTLEMENT_TEMPLATE,
  HOSPITALITY_RECEIPT_TEMPLATE,
  ORDER_TICKET_TEMPLATE,
  CURRENCY_DEFAULT,
  agentTemplateMap,
  withCurrency,
  withPaymentLabel,
  withRoundingRow,
  withTaxLabel,
  withTseBlock,
  withVatNumber,
  withoutGuessedTaxRate,
  VAT_NUMBER_LINE,
} from './builtin-templates';
import designerFixtures from './testing/designer-templates.fixture.json';

/** Deutsche Organisation (EUR): eigene Vorlagen gehen wie bisher hinaus. */
const DE_EUR = { country: 'DE', currency: 'EUR' };
/** Schweizer Organisation (CHF): eigene Vorlagen werden angepasst. */
const CH_CHF = { country: 'CH', currency: 'CHF' };

describe('builtin print templates and the Cloud-TSE block', () => {
  it('serves receipt and refund receipt with the TSE block', () => {
    expect(TSE_RECEIPT_TEMPLATES).toEqual([
      RECEIPT_TEMPLATE,
      REFUND_RECEIPT_TEMPLATE,
      PFAND_RETURN_RECEIPT_TEMPLATE,
      TOKEN_RECEIPT_TEMPLATE,
    ]);
    for (const name of TSE_RECEIPT_TEMPLATES) {
      const source = BUILTIN_PRINT_TEMPLATES[name];
      expect(source).toContain(TSE_PRINT_BLOCK);
      expect(source.trimEnd().endsWith('<<CUT>>')).toBe(true);
    }
  });

  it('serves the waiter settlement without TSE block, with signature lines', () => {
    const source = BUILTIN_PRINT_TEMPLATES[WAITER_SETTLEMENT_TEMPLATE];
    expect(TSE_RECEIPT_TEMPLATES).not.toContain(WAITER_SETTLEMENT_TEMPLATE);
    // Kein voller TSE-Block (kein Kassenbeleg), nur der Hinweis auf den
    // abgesicherten Vorgang; Nachdruck als „Kopie“ (Steuerberater Frage 8).
    expect(source).not.toContain('tse.client_id');
    expect(source).toContain('tse.transaction_number');
    expect(source).toContain('-- KOPIE --');
    expect(source).toContain('Kasse / Schichtleitung');
    expect(source).toContain('{% if signatures|default(true) %}');
    expect(source.trimEnd().endsWith('<<CUT>>')).toBe(true);
    expect(agentTemplateMap([], DE_EUR)[WAITER_SETTLEMENT_TEMPLATE]).toBe(
      source,
    );
  });

  it('serves the hospitality receipt, rendering the block list', () => {
    const source = BUILTIN_PRINT_TEMPLATES[HOSPITALITY_RECEIPT_TEMPLATE];
    expect(TSE_RECEIPT_TEMPLATES).not.toContain(HOSPITALITY_RECEIPT_TEMPLATE);
    expect(source).toContain('{% for b in blocks|default([]) %}');
    for (const type of [
      'banner',
      'heading',
      'title',
      'row',
      'item',
      'rule',
      'mono',
      'qr',
      'fill',
    ]) {
      expect(source).toContain(`b.type == "${type}"`);
    }
    expect(source).toContain('wordwrap(cols, true, "\\n")');
    expect(source.trimEnd().endsWith('<<CUT>>')).toBe(true);
    expect(agentTemplateMap([], DE_EUR)[HOSPITALITY_RECEIPT_TEMPLATE]).toBe(
      source,
    );
  });

  it('prints every field the contract requires (§8.6)', () => {
    for (const field of [
      'tse.client_id',
      'tse.bon_number',
      'tse.serial_number',
      'tse.transaction_number',
      'tse.signature_counter',
      'tse.start_time',
      'tse.finish_time',
      'tse.signature_algorithm',
      'tse.log_time_format',
      'tse.signature',
      'tse.qr_code',
    ]) {
      expect(TSE_PRINT_BLOCK).toContain(field);
    }
    expect(TSE_PRINT_BLOCK).toContain('TSE nicht erreichbar');
    expect(TSE_PRINT_BLOCK).toContain('Beleg ohne Signatur');
    // Signatur nach Belegausgabe nur gekennzeichnet, ohne QR-Code.
    expect(TSE_PRINT_BLOCK).toContain('Signatur nach Belegausgabe:');
    expect(TSE_PRINT_BLOCK).toContain('tse.late_signature.signature_counter');
    expect(TSE_PRINT_BLOCK).not.toContain('late_signature.qr');
    // Beginn der ersten Bestellung (DSFinV-K Tz. 2.7.3), signiert und bei Ausfall.
    expect(
      TSE_PRINT_BLOCK.match(/\("Bestellbeginn: " ~ tse\.order_start_time\)/g),
    ).toHaveLength(2);
    expect(TSE_PRINT_BLOCK).toContain('TRAININGSBUCHUNG - KEIN VERKAUF');
    expect(TSE_PRINT_BLOCK).toContain('<<QRCODE:{{ tse.qr_code }}>>');
    // Jinja bekommt "\n" als Escape, keinen echten Zeilenumbruch.
    expect(TSE_PRINT_BLOCK).toContain('wordwrap(tse_cols, true, "\\n")');
  });

  it('prints the Beleg-Nr. with and without TSE signature', () => {
    expect(TSE_PRINT_BLOCK.match(/^Beleg-Nr\.: /gm) ?? []).toHaveLength(0);
    expect(
      TSE_PRINT_BLOCK.match(/\("Beleg-Nr\.: " ~ tse\.bon_number\)/g),
    ).toHaveLength(2);
  });

  it('derives the line width from the printer columns or paper width', () => {
    for (const source of Object.values(BUILTIN_PRINT_TEMPLATES)) {
      expect(source).toContain(
        '{% set cols = columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}',
      );
      // Feste Spaltenbreiten (ljust(cols - 14) + rjust(10)) ergaben 43
      // Zeichen auf 42-Zeichen-Druckern.
      expect(source).not.toMatch(/ljust\(cols - \d+\)/);
    }
    expect(TSE_PRINT_BLOCK).toContain(
      'columns|default(42 if paper_width|default(80) == 80 else 32, true)|int',
    );
  });

  it('adds the block to a custom receipt before feed and cut', () => {
    const custom = [
      '{% set cols = 42 %}',
      '{{ organization.name }}',
      'GESAMT {{ total }}',
      '<<FEED:3>>',
      '<<CUT>>',
    ].join('\n');
    const result = withTseBlock(custom);
    const blockAt = result.indexOf(TSE_PRINT_BLOCK);
    expect(blockAt).toBeGreaterThan(result.indexOf('GESAMT'));
    expect(blockAt).toBeLessThan(result.indexOf('<<FEED:3>>'));
    expect(result.endsWith('<<CUT>>')).toBe(true);
  });

  it('appends the block when a custom template has no cut', () => {
    const result = withTseBlock('Hallo {{ total }}\n');
    expect(result.startsWith('Hallo {{ total }}\n')).toBe(true);
    expect(result.endsWith(TSE_PRINT_BLOCK)).toBe(true);
  });

  it('leaves templates that already print the TSE data alone', () => {
    const own = 'Kasse {{ tse.client_id }}\n<<CUT>>';
    expect(withTseBlock(own)).toBe(own);
    expect(withTseBlock(BUILTIN_PRINT_TEMPLATES[RECEIPT_TEMPLATE])).toBe(
      BUILTIN_PRINT_TEMPLATES[RECEIPT_TEMPLATE],
    );
  });

  it('prints the deposit return receipt with number, lines, VAT and cash', () => {
    const source = BUILTIN_PRINT_TEMPLATES[PFAND_RETURN_RECEIPT_TEMPLATE];
    for (const part of [
      'return_number',
      'item.unit_amount|currency(currency.ascii)',
      'tax_lines',
      '"AUSGEZAHLT:"',
      'payment_label|default("Bar")',
      'device_name',
      'actor_name',
      '-- NACHDRUCK --',
      '** TESTMODUS **',
    ]) {
      expect(source).toContain(part);
    }
  });

  it('shows the deposit on the sales receipt (part of GESAMT and VAT)', () => {
    const source = BUILTIN_PRINT_TEMPLATES[RECEIPT_TEMPLATE];
    expect(source).toContain(
      '{{ row("Pfand:", pfand_total|float|currency(currency.ascii)) }}',
    );
    expect(source).toContain(
      '{{ row("Rabatt:", (0 - discount_amount|float)|currency(currency.ascii)) }}',
    );
  });

  it('serves builtin templates to agents unless the org has its own', () => {
    const map = agentTemplateMap(
      [
        {
          type: RECEIPT_TEMPLATE,
          template: { generatedTemplate: 'Bon {{ payment_method }}\n<<CUT>>' },
        },
      ],
      DE_EUR,
    );
    expect(map[PFAND_RETURN_RECEIPT_TEMPLATE]).toBe(
      BUILTIN_PRINT_TEMPLATES[PFAND_RETURN_RECEIPT_TEMPLATE],
    );
    expect(map[RECEIPT_TEMPLATE]).toContain(
      '{{ payment_label|default(payment_method) }}',
    );
    expect(map[RECEIPT_TEMPLATE]).toContain(TSE_PRINT_BLOCK);
  });

  it('prints the tip and the § 19 notice (Steuerberater 2026-11-10, Fragen 3 und 9)', () => {
    const receipt = BUILTIN_PRINT_TEMPLATES.receipt;
    expect(receipt).toContain(
      'row("Trinkgeld:", tip_amount|float|currency(currency.ascii))',
    );
    // Servicegebuehr des Shops als eigene Zeile (eigene Leistung, 19 %).
    expect(receipt).toContain(
      'row("Servicegebuehr:", service_fee|float|currency(currency.ascii))',
    );
    for (const name of ['receipt', 'refund_receipt', 'pfand_return_receipt']) {
      expect({
        name,
        notice: BUILTIN_PRINT_TEMPLATES[name].includes(
          'vat_exempt_notice|replace("§", "Par.")|wordwrap(cols, true, "\\n")',
        ),
      }).toEqual({ name, notice: true });
    }
  });
});

describe('builtin templates and the 19 % fallback', () => {
  // Auftraege mit `tax_amount`, aber ohne `tax_lines` (eigene
  // POST /print-jobs-Daten): ausserhalb der Schweiz wie bisher „19%“, wenn
  // kein `tax_rate` kommt; in der Schweiz (MWST/CHF) gibt es den Satz nicht.
  it('keeps the tax_rate|default("19") line of the receipt outside Switzerland', () => {
    const receipt = BUILTIN_PRINT_TEMPLATES[RECEIPT_TEMPLATE];
    expect(receipt).toContain('tax_lines');
    expect(receipt).toContain(
      '{% elif tax_amount is defined and (tax_rate is defined or (tax_word != "MWST" and currency.ascii != "CHF")) %}\n' +
        '{{ row("enth. " ~ tax_word ~ " " ~ tax_rate|default("19") ~ "%:", tax_amount|currency(currency.ascii)) }}\n' +
        '{% endif %}',
    );
    // `tax_word` ist ohne `tax_label` „MwSt“: dieselbe Zeile wie bisher.
    expect(receipt).toContain(
      '{% set tax_word = tax_label|default("MwSt", true) %}',
    );
  });

  it('no other builtin template guesses a rate', () => {
    for (const [name, source] of Object.entries(BUILTIN_PRINT_TEMPLATES)) {
      if (name === RECEIPT_TEMPLATE) continue;
      expect(source).not.toMatch(/tax_rate\s*\|\s*default\(/);
    }
  });
});

/*
 * Schweizer Belege (Design §4b): eingetragene Organisationen drucken ihre
 * MWST-Nummer im Kopf und „MWST“ statt „MwSt“ (`tax_label`); ohne
 * `tax_label` (aeltere Auftraege, Deutschland) bleibt der Text wie bisher.
 */
describe('builtin templates: Swiss receipt content', () => {
  const receiptsWithHeader = [
    RECEIPT_TEMPLATE,
    REFUND_RECEIPT_TEMPLATE,
    PFAND_RETURN_RECEIPT_TEMPLATE,
    TOKEN_RECEIPT_TEMPLATE,
  ];

  it('prints the MWST number in the header, right after phone', () => {
    const header =
      '{% if organization.vat_number is defined and organization.vat_number %}\n' +
      '<<CENTER>>{{ organization.vat_number|wordwrap(cols, true, "\\n") }}<</CENTER>>\n' +
      '{% endif %}\n<<CENTER>>{{ sep }}<</CENTER>>';
    for (const name of receiptsWithHeader) {
      expect({
        name,
        header: BUILTIN_PRINT_TEMPLATES[name].includes(header),
      }).toEqual({ name, header: true });
    }
  });

  it('labels the tax rows with tax_label, defaulting to MwSt', () => {
    for (const name of receiptsWithHeader) {
      const source = BUILTIN_PRINT_TEMPLATES[name];
      expect({ name, fixed: source.includes('"enth. MwSt "') }).toEqual({
        name,
        fixed: false,
      });
      expect({
        name,
        label: source.includes(
          '{% set tax_word = tax_label|default("MwSt", true) %}',
        ),
      }).toEqual({ name, label: true });
      expect(source).toContain(
        'row("enth. " ~ tax_word ~ " " ~ (tl.rate|int if tl.rate == tl.rate|int else tl.rate) ~ "%:", tl.tax|currency(currency.ascii))',
      );
    }
    expect(BUILTIN_PRINT_TEMPLATES[RECEIPT_TEMPLATE]).toContain(
      'row("enth. " ~ tax_word ~ " " ~ tax_rate|default("19") ~ "%:", tax_amount|currency(currency.ascii))',
    );
  });

  it('shows the amount each MWST rate applies to (only with tax_label MWST)', () => {
    const swiss =
      '{% if tax_word == "MWST" and tl.gross is defined %}\n' +
      '{% set tl_label = "enth. MWST " ~ (tl.rate|int if tl.rate == tl.rate|int else tl.rate) ~ "% auf " ~ tl.gross|currency(currency.ascii) ~ ":" %}\n' +
      '{% set tl_tax = tl.tax|currency(currency.ascii) %}\n' +
      '{% if tl_label|length + tl_tax|length + 1 <= cols %}\n' +
      '{{ row(tl_label, tl_tax) }}\n' +
      '{% else %}\n' +
      '{{ tl_label|wordwrap(cols, true, "\\n") }}\n' +
      '{{ tl_tax|rjust(cols) }}\n' +
      '{% endif %}\n' +
      '{% else %}\n' +
      '{{ row("enth. " ~ tax_word ~ " " ~ (tl.rate|int if tl.rate == tl.rate|int else tl.rate) ~ "%:", tl.tax|currency(currency.ascii)) }}\n' +
      '{% endif %}\n';
    for (const name of [
      RECEIPT_TEMPLATE,
      REFUND_RECEIPT_TEMPLATE,
      TOKEN_RECEIPT_TEMPLATE,
    ]) {
      expect({
        name,
        swiss: BUILTIN_PRINT_TEMPLATES[name].includes(swiss),
      }).toEqual({ name, swiss: true });
    }
    // Pfand ist in der Schweiz kein Entgelt: der Pfandbeleg hat dort keine
    // Steuerzeilen und bleibt wie er ist.
    expect(
      BUILTIN_PRINT_TEMPLATES[PFAND_RETURN_RECEIPT_TEMPLATE],
    ).not.toContain('tl.gross');
  });
});

/*
 * Waehrung und Rundung (Design §6): Die Vorlagen rufen
 * `|currency(currency.ascii)` — aeltere Agenten drucken damit „CHF“ (mit
 * deutschen Trennzeichen), neuere lesen die Definition aus dem Auftrag.
 * Auftraege von vor dem Deploy haben kein `currency`: die Vorlage setzt
 * dann EUR ein und druckt wie bisher.
 */
describe('builtin templates: currency and rounding row', () => {
  /** `|currency` ohne Argument (nicht `currency_short`, nicht `currency(`). */
  const BARE = /\|\s*currency(?![\w(])/;

  it('defaults the currency descriptor to EUR at the top of every template', () => {
    // Auch ein `currency` ohne Definition (nur der Code als Zeichenkette,
    // null) faellt auf EUR zurueck.
    expect(CURRENCY_DEFAULT).toBe(
      "{% set currency = currency if currency is defined and currency is mapping else {'ascii':'EUR','short':'EUR','format':{'decimalSeparator':',','groupSeparator':'.','symbolFirst':False}} %}",
    );
    for (const [name, source] of Object.entries(BUILTIN_PRINT_TEMPLATES)) {
      // Vor jeder Verwendung: gleich nach dem Kommentar zur Zeilenbreite.
      const guardAt = source.indexOf(CURRENCY_DEFAULT);
      expect({ name, guard: guardAt >= 0 }).toEqual({ name, guard: true });
      const firstUse = source.indexOf('currency.');
      expect({ name, before: firstUse < 0 || guardAt < firstUse }).toEqual({
        name,
        before: true,
      });
      expect({ name, bare: BARE.test(source) }).toEqual({ name, bare: false });
    }
  });

  it('prints the total in the job currency, EUR for jobs without one', () => {
    const receipt = BUILTIN_PRINT_TEMPLATES[RECEIPT_TEMPLATE];
    // Ohne `currency` im Auftrag: ascii 'EUR' -> „12,50 EUR“ wie bisher.
    expect(CURRENCY_DEFAULT).toContain("else {'ascii':'EUR'");
    expect(receipt).toContain(
      '<<BOLD>>{{ row("GESAMT:", total|default(0)|currency(currency.ascii)) }}<</BOLD>>',
    );
  });

  it('prints the Rundung row directly above the total, only when non-zero', () => {
    const rounding =
      '{% if rounding_amount is defined and rounding_amount|float != 0 %}\n' +
      '{{ row("Rundung:", rounding_amount|float|currency(currency.ascii)) }}\n' +
      '{% endif %}\n';
    const total =
      '<<BOLD>>{{ row("GESAMT:", total|default(0)|currency(currency.ascii)) }}<</BOLD>>';
    for (const name of [RECEIPT_TEMPLATE, ORDER_TICKET_TEMPLATE]) {
      expect({
        name,
        row: BUILTIN_PRINT_TEMPLATES[name].includes(rounding + total),
      }).toEqual({ name, row: true });
    }
  });

  it('prints item amounts with currency(currency.ascii) at every width', () => {
    // Keine Kurzform: „Fr. 1'234.50“ ist so breit wie „CHF 1'234.50“, und
    // EUR bliebe sonst nur gleich, wenn der Agent „€“ abbildet.
    for (const name of [
      RECEIPT_TEMPLATE,
      REFUND_RECEIPT_TEMPLATE,
      PFAND_RETURN_RECEIPT_TEMPLATE,
      TOKEN_RECEIPT_TEMPLATE,
    ]) {
      expect({
        name,
        items: BUILTIN_PRINT_TEMPLATES[name].includes(
          '{% set amount = item.total|currency(currency.ascii) %}',
        ),
      }).toEqual({ name, items: true });
    }
    expect(BUILTIN_PRINT_TEMPLATES[ORDER_TICKET_TEMPLATE]).toContain(
      '{% set amount = "" if no_prices else item.total|currency(currency.ascii) %}',
    );
    expect(BUILTIN_PRINT_TEMPLATES[RECEIPT_TEMPLATE]).toContain(
      '{% set amount = t.amount|currency(currency.ascii) %}',
    );
    for (const [name, source] of Object.entries(BUILTIN_PRINT_TEMPLATES)) {
      expect({
        name,
        short: /currency_short|money_short|is filter/.test(source),
      }).toEqual({ name, short: false });
    }
  });
});

describe('org-designed templates are patched at send time', () => {
  // Aufbau wie `template-generator.ts` (openeos-web) ihn speichert.
  const designed = [
    '{% set cols = 42 %}',
    '{% set sep = "=" * cols %}',
    '{% for item in items|default([]) %}',
    '{{ "%-3s"|format(item.quantity ~ "x") }} {{ item.name.ljust(cols - 14) }} {{ item.total|currency|rjust(10) }}',
    '{% endfor %}',
    '{{ ("Zwischensumme:").ljust(cols - 12) }}{{ (subtotal|currency)|rjust(12) }}',
    '{% if tax_amount is defined and tax_amount %}',
    '{% if tax_lines is defined and tax_lines %}',
    '{% for tax_line in tax_lines %}',
    '{{ ("enth. MwSt " ~ tax_line.rate ~ "%:").ljust(cols - 12) }}{{ (tax_line.tax|currency)|rjust(12) }}',
    '{% endfor %}',
    '{% else %}',
    '{{ ("MwSt " ~ tax_rate|default("19") ~ "%:").ljust(cols - 12) }}{{ (tax_amount|currency)|rjust(12) }}',
    '{% endif %}',
    '{% endif %}',
    '<<BOLD>>{{ ("GESAMT:").ljust(cols - 12) }}{{ (total|default(0)|currency)|rjust(12) }}<</BOLD>>',
    'MwSt-Hinweis: "MwSt " bleibt Text',
    '<<CUT>>',
  ].join('\n');

  it('passes the ascii currency to every currency call', () => {
    expect(withCurrency('Summe {{ total|currency }}\n<<CUT>>')).toBe(
      `${CURRENCY_DEFAULT}\nSumme {{ total|currency(currency.ascii) }}\n<<CUT>>`,
    );
    const patched = withCurrency(designed);
    expect(patched.startsWith(`${CURRENCY_DEFAULT}\n`)).toBe(true);
    expect(patched).not.toMatch(/\|\s*currency(?![\w(])/);
    expect(patched).toContain(
      '{{ item.total|currency(currency.ascii)|rjust(10) }}',
    );
    expect(patched).toContain(
      '(total|default(0)|currency(currency.ascii))|rjust(12)',
    );
    // Schon mitgegebene Argumente bleiben.
    expect(withCurrency('{{ total|currency("CHF") }}')).toBe(
      '{{ total|currency("CHF") }}',
    );
    // Ohne Geldbetrag nichts zu tun.
    expect(withCurrency('{{ order_number }}')).toBe('{{ order_number }}');
  });

  it('is idempotent', () => {
    const once = withCurrency(designed);
    expect(withCurrency(once)).toBe(once);
    const rounded = withRoundingRow(once);
    expect(withRoundingRow(rounded)).toBe(rounded);
  });

  it('adds the Rundung row right before the total line', () => {
    const result = withRoundingRow(designed);
    const lines = result.split('\n');
    const total = lines.findIndex((l) => l.includes('"GESAMT:"'));
    expect(lines.slice(total - 4, total)).toEqual([
      '{% if rounding_amount is defined and rounding_amount|float != 0 %}',
      '{% set rounding_cols = cols if cols is defined else columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}',
      'Rundung:{{ (rounding_amount|float|currency(currency.ascii))|rjust(rounding_cols - 8) }}',
      '{% endif %}',
    ]);
    // Nur einmal, nicht vor Zwischensumme/Positionen.
    expect(result.match(/Rundung:/g)).toHaveLength(1);
    // Ohne Summenzeile keine Rundungszeile.
    expect(withRoundingRow('{{ item.total|currency }}')).toBe(
      '{{ item.total|currency }}',
    );
    // Eigene Rundungszeile: unveraendert.
    const own = 'R {{ rounding_amount }}\n{{ total|currency }}';
    expect(withRoundingRow(own)).toBe(own);
  });

  it('labels hardcoded MwSt rows with tax_label', () => {
    const result = withTaxLabel(designed);
    expect(result).toContain(
      '{{ (("enth. " ~ tax_label|default("MwSt", true) ~ " ") ~ tax_line.rate ~ "%:").ljust(cols - 12) }}',
    );
    expect(result).toContain(
      '{{ ((tax_label|default("MwSt", true) ~ " ") ~ tax_rate|default("19") ~ "%:").ljust(cols - 12) }}',
    );
    // Text ausserhalb von Jinja-Ausdruecken bleibt.
    expect(result).toContain('MwSt-Hinweis: "MwSt " bleibt Text');
    expect(withTaxLabel(result)).toBe(result);
  });

  it('adds the MWST number right after the organisation header', () => {
    // Kopf wie der Generator ihn baut: Name, Anschrift, Telefon.
    const receipt = [
      '{% set cols = 42 %}',
      '<<CENTER>><<BIG>>{{ organization.name|default("") }}<</BIG>><</CENTER>>',
      '{% if organization.address is defined and organization.address %}',
      '<<CENTER>>{{ organization.address }}<</CENTER>>',
      '{% endif %}',
      '{% if organization.phone is defined and organization.phone %}',
      'Tel: {{ organization.phone }}',
      '{% endif %}',
      '{{ sep }}',
      '<<BOLD>>{{ ("GESAMT:").ljust(cols - 12) }}{{ (total|default(0)|currency)|rjust(12) }}<</BOLD>>',
      'Danke, {{ organization.name }}',
      '<<CUT>>',
    ].join('\n');
    const lines = withVatNumber(receipt).split('\n');
    expect(lines.slice(8, 13)).toEqual([
      ...VAT_NUMBER_LINE.split('\n'),
      '{{ sep }}',
    ]);
    // Nur einmal, auch beim zweiten Durchlauf.
    const once = withVatNumber(receipt);
    expect(withVatNumber(once)).toBe(once);
    expect(once.split('organization.vat_number is defined')).toHaveLength(2);
    // Gleiche Zeile wie der Kopf der mitgelieferten Vorlage, nur gesetzt.
    expect(VAT_NUMBER_LINE).toBe(
      [
        '{% if organization is defined and organization.vat_number is defined and organization.vat_number %}',
        '{% set vat_cols = cols if cols is defined else columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}',
        '<<CENTER>>{{ organization.vat_number|wordwrap(vat_cols, true, "\\n") }}<</CENTER>>',
        '{% endif %}',
      ].join('\n'),
    );
  });

  it('puts the MWST number at the top without a recognisable header', () => {
    expect(withVatNumber('GESAMT {{ total }}\n<<CUT>>')).toBe(
      `${VAT_NUMBER_LINE}\nGESAMT {{ total }}\n<<CUT>>`,
    );
    // Header inside a condition of its own: the number stays after it.
    const wrapped = [
      '{% if organization.name is defined and organization.name %}',
      '{{ organization.name }}',
      '{% endif %}',
      'Bon',
    ].join('\n');
    expect(withVatNumber(wrapped).split('\n').slice(3)).toEqual([
      ...VAT_NUMBER_LINE.split('\n'),
      'Bon',
    ]);
    // Vorlage mit eigener Nummer: unveraendert.
    const own = '{{ organization.vat_number }}\nBon';
    expect(withVatNumber(own)).toBe(own);
  });

  it('applies all patches in agentTemplateMap, once', () => {
    const map = agentTemplateMap(
      [
        {
          type: RECEIPT_TEMPLATE,
          template: {
            generatedTemplate: 'GESAMT {{ total|currency }}\n<<CUT>>',
          },
        },
        { type: ORDER_TICKET_TEMPLATE, template: designed },
      ],
      CH_CHF,
    );
    const receipt = map[RECEIPT_TEMPLATE];
    expect(receipt.startsWith(`${CURRENCY_DEFAULT}\n`)).toBe(true);
    expect(receipt).toContain('GESAMT {{ total|currency(currency.ascii) }}');
    expect(receipt.indexOf('Rundung:')).toBeGreaterThan(0);
    expect(receipt.indexOf('Rundung:')).toBeLessThan(receipt.indexOf('GESAMT'));
    expect(receipt).toContain(TSE_PRINT_BLOCK);
    expect(receipt.split(CURRENCY_DEFAULT)).toHaveLength(2);
    // MWST-Nummer nur auf dem Kassenbon.
    expect(receipt).toContain(VAT_NUMBER_LINE);
    const ticket = map[ORDER_TICKET_TEMPLATE];
    expect(ticket).toContain('tax_label|default("MwSt", true)');
    expect(ticket.match(/Rundung:/g)).toHaveLength(1);
    expect(ticket).not.toContain('vat_number');
    // Schon gepatchte Vorlage (z. B. neu gespeichert): nichts doppelt.
    const again = agentTemplateMap(
      [
        { type: ORDER_TICKET_TEMPLATE, template: ticket },
        { type: RECEIPT_TEMPLATE, template: receipt },
      ],
      CH_CHF,
    );
    expect(again[ORDER_TICKET_TEMPLATE]).toBe(ticket);
    expect(again[RECEIPT_TEMPLATE]).toBe(receipt);
    // Mitgelieferte Vorlagen gehen unveraendert raus.
    expect(map[REFUND_RECEIPT_TEMPLATE]).toBe(
      BUILTIN_PRINT_TEMPLATES[REFUND_RECEIPT_TEMPLATE],
    );
  });
});

/*
 * Schutz beim Anpassen eigener Vorlagen: nur auf oberster Ebene einfuegen,
 * nur in Jinja-Tags ersetzen, nie werfen.
 */
describe('org-template patches leave what they cannot safely patch', () => {
  const total =
    '<<BOLD>>{{ ("GESAMT:").ljust(cols - 12) }}{{ (total|default(0)|currency)|rjust(12) }}<</BOLD>>';

  it('withRoundingRow: no insert inside a multi-line tag or comment', () => {
    const inComment = ['{#', total, '#}', '<<CUT>>'].join('\n');
    expect(withRoundingRow(inComment)).toBe(inComment);
    const inExpr = ['{{ "x" ~', '   (total|currency) }}', '<<CUT>>'].join('\n');
    expect(withRoundingRow(inExpr)).toBe(inExpr);
    const inRaw = ['{% raw %}', total, '{% endraw %}'].join('\n');
    expect(withRoundingRow(inRaw)).toBe(inRaw);
    // Summenzeile nur im freien Text: keine Summe im Sinne der Vorlage.
    expect(withRoundingRow('GESAMT total|currency')).toBe(
      'GESAMT total|currency',
    );
    // Nach einem geschlossenen mehrzeiligen Kommentar wird eingefuegt.
    const after = ['{# Kopf', 'Zeile #}', total].join('\n');
    expect(withRoundingRow(after).split('\n')[2]).toBe(
      '{% if rounding_amount is defined and rounding_amount|float != 0 %}',
    );
  });

  it('withVatNumber: no insert inside a multi-line tag', () => {
    const multi = ['{{ organization.name ~', '   " " }}', 'Bon'].join('\n');
    // Kopfzeile 1 offen, Einfuegestelle (Zeile 2) mitten im Ausdruck.
    expect(withVatNumber(multi)).toBe(multi);
    const comment = ['{# organization.name', '#}', 'Bon'].join('\n');
    expect(withVatNumber(comment)).toBe(comment);
  });

  it('withTaxLabel: only inside tags, not in comments or raw blocks', () => {
    const source = [
      '{# "MwSt " im Kommentar #}',
      '{% raw %}{{ "MwSt " }}{% endraw %}',
      '{{ "MwSt " ~ tax_rate }}',
    ].join('\n');
    expect(withTaxLabel(source).split('\n')).toEqual([
      '{# "MwSt " im Kommentar #}',
      '{% raw %}{{ "MwSt " }}{% endraw %}',
      '{{ (tax_label|default("MwSt", true) ~ " ") ~ tax_rate }}',
    ]);
  });

  it('withCurrency: only inside tags, with a strict lookahead', () => {
    expect(withCurrency('Preis |currency im Text')).toBe(
      'Preis |currency im Text',
    );
    const raw = '{% raw %}{{ total|currency }}{% endraw %}';
    expect(withCurrency(raw)).toBe(raw);
    expect(withCurrency('{# total|currency #}')).toBe('{# total|currency #}');
    // Argument nach Leerzeichen und andere Filter bleiben.
    expect(withCurrency('{{ total|currency ("CHF") }}')).toBe(
      '{{ total|currency ("CHF") }}',
    );
    expect(withCurrency('{{ total|currency_x }}')).toBe(
      '{{ total|currency_x }}',
    );
    expect(withCurrency('{{ a|currency }} {{ "|currency" }}')).toBe(
      `${CURRENCY_DEFAULT}\n{{ a|currency(currency.ascii) }} {{ "|currency(currency.ascii)" }}`,
    );
  });

  it('withCurrency: a template with its own currency variable stays', () => {
    for (const source of [
      '{% set currency = "CHF" %}{{ total|currency }}',
      '{% set currency %}CHF{% endset %}{{ total|currency }}',
      '{% for currency in ["EUR"] %}{{ total|currency }}{% endfor %}',
      '{% macro m(total, currency) %}{{ total|currency }}{% endmacro %}',
    ]) {
      expect(withCurrency(source)).toBe(source);
    }
    // Unser eigener Rueckfall zaehlt nicht als eigene Variable.
    const once = withCurrency('{{ total|currency }}');
    expect(withCurrency(once)).toBe(once);
    expect(once).toContain('total|currency(currency.ascii)');
  });

  it('never throws: broken templates go out unpatched where unsafe', () => {
    const broken = '{{ total|currency\n{% if x %}\n<<CUT>>';
    expect(() =>
      agentTemplateMap([{ type: RECEIPT_TEMPLATE, template: broken }], CH_CHF),
    ).not.toThrow();
    const map = agentTemplateMap(
      [{ type: RECEIPT_TEMPLATE, template: broken }],
      CH_CHF,
    );
    // Der offene Ausdruck bleibt, wie er ist.
    expect(map[RECEIPT_TEMPLATE]).toContain('{{ total|currency\n');
    expect(map[RECEIPT_TEMPLATE]).not.toContain('Rundung:');
  });
});

/*
 * Fruehere Designer-Vorlagen: `tax_rate|default("19")` druckt in der
 * Schweiz keinen geratenen Satz (Challenge 3); Deutschland bleibt.
 */
describe('legacy tax_rate default in org templates', () => {
  const legacy = [
    '{% if tax_lines is defined and tax_lines %}',
    '{% for tax_line in tax_lines %}',
    '{{ ("enth. MwSt " ~ tax_line.rate ~ "%:").ljust(cols - 12) }}{{ (tax_line.tax|currency)|rjust(12) }}',
    '{% endfor %}',
    '{% else %}',
    '{{ ("MwSt " ~ tax_rate|default("19") ~ "%:").ljust(cols - 12) }}{{ (tax_amount|currency)|rjust(12) }}',
    '{% endif %}',
  ].join('\n');

  it('CH: the line prints only with a rate from the API', () => {
    const patched = withoutGuessedTaxRate(legacy, 'CH');
    expect(patched).not.toMatch(/default\(\s*["']?19/);
    expect(patched.split('\n').slice(5, 8)).toEqual([
      '{% if tax_rate is defined and tax_rate %}',
      '{{ ("MwSt " ~ tax_rate ~ "%:").ljust(cols - 12) }}{{ (tax_amount|currency)|rjust(12) }}',
      '{% endif %}',
    ]);
    expect(withoutGuessedTaxRate(patched, 'CH')).toBe(patched);
    // Im Versand an den Agenten auch.
    const map = agentTemplateMap(
      [{ type: RECEIPT_TEMPLATE, template: legacy }],
      CH_CHF,
    );
    expect(map[RECEIPT_TEMPLATE]).not.toMatch(/default\(\s*["']?19/);
  });

  it('CH: inside a block statement only the fallback goes', () => {
    const statement =
      "{% if tax_rate|default('19') %}\nMwSt {{ tax_rate|default(19) }}\n{% endif %}";
    const patched = withoutGuessedTaxRate(statement, 'ch');
    expect(patched).not.toMatch(/default\(\s*["']?19/);
    expect(patched.startsWith('{% if tax_rate|default("") %}')).toBe(true);
  });

  it('DE (and no country): unchanged', () => {
    expect(withoutGuessedTaxRate(legacy, 'DE')).toBe(legacy);
    expect(withoutGuessedTaxRate(legacy, null)).toBe(legacy);
    const map = agentTemplateMap(
      [{ type: RECEIPT_TEMPLATE, template: legacy }],
      DE_EUR,
    );
    expect(map[RECEIPT_TEMPLATE]).toContain('tax_rate|default("19")');
  });
});

/*
 * Finding 3 (Review #224): eigene Vorlagen einer EUR-Organisation gehen
 * genau so an den Agenten wie bisher — keine Umschreibung zur Druckzeit.
 * Erwartet ist, was `agentTemplateMap` auf dev fuer dieselbe Vorlage
 * ausliefert (`devServed`, mit dem Code von dev erzeugt; Designer-Vorlagen
 * aus `template-generator.ts` von openeos-web, alter und neuer Aufbau).
 * Ein Renderer fuer Jinja2 fehlt hier; die gerenderten Belege prueft der
 * Drucker-Agent mit denselben Vorlagen.
 */
describe('EUR organizations: own templates go out exactly as on dev', () => {
  type Fixture = {
    name: string;
    type: string;
    form: 'generated' | 'string';
    source: string;
    devServed: string;
  };
  const fixtures = designerFixtures.templates as Fixture[];
  const stored = (f: Fixture) =>
    f.form === 'string' ? f.source : { generatedTemplate: f.source };

  it('has old and new designer layouts and stored builtin copies', () => {
    expect(fixtures.map((f) => f.name)).toEqual([
      'receiptCurrent80',
      'receiptBeforeTaxLines58',
      'receiptCustomLabels80',
      'orderTicketCurrent80',
      'kitchenTicketCurrent58',
      'devBuiltinReceipt',
      'devBuiltinRefundReceipt',
    ]);
    // Alter Aufbau: geratener Satz und Rohwert der Zahlart wie damals.
    const old = fixtures[1].source;
    expect(old).toContain('tax_rate|default("19")');
    expect(old).toContain('{{ payment_method }}');
    expect(old).not.toContain('tax_lines');
  });

  it.each(fixtures.map((f) => [f.name, f] as const))(
    '%s: byte for byte what dev served',
    (_name, f) => {
      for (const org of [
        DE_EUR,
        { country: 'AT', currency: 'EUR' },
        { country: null, currency: 'EUR' },
        { country: 'DE', currency: 'eur' },
      ]) {
        const map = agentTemplateMap(
          [{ type: f.type, template: stored(f) }],
          org,
        );
        expect(map[f.type]).toBe(f.devServed);
      }
      // Die Umformung von dev: Zahlart-Anzeigename, bei Bons der TSE-Block.
      const devTransform = TSE_RECEIPT_TEMPLATES.includes(f.type)
        ? withTseBlock(withPaymentLabel(f.source))
        : withPaymentLabel(f.source);
      expect(f.devServed).toBe(devTransform);
      // Keine der Schweizer Anpassungen.
      const served = agentTemplateMap(
        [{ type: f.type, template: stored(f) }],
        DE_EUR,
      )[f.type];
      expect(served).not.toContain('currency(currency.ascii)');
      expect(served).not.toContain('rounding_amount');
      expect(served).not.toContain('organization.vat_number');
      expect(served.includes('tax_label|default("MwSt", true)')).toBe(
        f.source.includes('tax_label|default("MwSt", true)'),
      );
    },
  );

  it('builtin templates: served as this release defines them, next to own ones and alone', () => {
    const own = fixtures.filter((f) => f.form === 'generated');
    const map = agentTemplateMap(
      own.map((f) => ({ type: f.type, template: stored(f) })),
      DE_EUR,
    );
    for (const [name, source] of Object.entries(BUILTIN_PRINT_TEMPLATES)) {
      if (own.some((f) => f.type === name)) continue;
      expect({ name, same: map[name] === source }).toEqual({
        name,
        same: true,
      });
    }
    expect(agentTemplateMap([], DE_EUR)).toEqual(BUILTIN_PRINT_TEMPLATES);
  });

  it('a CHF organization gets the Swiss patches on the same templates', () => {
    for (const f of fixtures.filter((x) => x.form === 'generated')) {
      const served = agentTemplateMap(
        [{ type: f.type, template: stored(f) }],
        CH_CHF,
      )[f.type];
      // Mit Geldbetraegen angepasst; ohne (Kuechenbon) nichts zu tun.
      expect({ name: f.name, changed: served !== f.devServed }).toEqual({
        name: f.name,
        changed: /\|\s*currency/.test(f.source),
      });
      expect(served).not.toMatch(/\|\s*currency(?![\w(])/);
      if (TSE_RECEIPT_TEMPLATES.includes(f.type)) {
        expect(served).toContain(TSE_PRINT_BLOCK);
      }
    }
    const old = fixtures.find((f) => f.name === 'receiptBeforeTaxLines58')!;
    const swiss = agentTemplateMap(
      [{ type: old.type, template: stored(old) }],
      CH_CHF,
    )[old.type];
    expect(swiss).toContain('Rundung:');
    expect(swiss).toContain(VAT_NUMBER_LINE);
    expect(swiss).not.toMatch(/default\(\s*["']?19/);
  });
});
