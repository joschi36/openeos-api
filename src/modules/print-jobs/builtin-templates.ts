/**
 * Mitgelieferte Vorlagen fuer den Kassenbeleg (mit TSE-Angaben), den
 * Gegenbeleg (Erstattung/Storno) und den Storno-Bon der Kueche. Gerendert wird im Drucker-Agenten (Jinja2, wie
 * `receipt` und `kitchen_ticket`). Der Agent bringt sie ab seiner naechsten
 * Version selbst mit; bis dahin liefert sie `GET /device-api/templates` aus
 * (der Agent holt die Vorlagen beim Start und speichert sie), sofern die
 * Organisation keine eigene Vorlage dieses Typs hat.
 *
 * Die Vorlagen sind Byte fuer Byte gleich den gleichnamigen
 * `src/templates/*.jinja2` des Agenten (Waehrung und Rundungszeile
 * uebernimmt der Agent mit seinem naechsten Release; bis dahin gehen die
 * Server-Vorlagen vor). Die Zeilenbreite `cols` kommt aus
 * `columns` (Zeichen pro Zeile des Druckers, vom Agenten gesetzt) oder aus
 * `paper_width` (80 mm = 42, 58 mm = 32); keine Zeile wird breiter.
 */
export const RECEIPT_TEMPLATE = 'receipt';
export const REFUND_RECEIPT_TEMPLATE = 'refund_receipt';
export const CANCELLATION_TICKET_TEMPLATE = 'cancellation_ticket';
export const ORDER_TICKET_TEMPLATE = 'order_ticket';
/** Beleg einer Pfand-Auszahlung („Pfandrückgabe“, openeos-web#116). */
export const PFAND_RETURN_RECEIPT_TEMPLATE = 'pfand_return_receipt';
/** Kellnerabrechnung bzw. Zwischenstand (bedienungen-plan.md §9). */
export const WAITER_SETTLEMENT_TEMPLATE = 'waiter_settlement';
/** Bewirtungsbeleg (openeos-web#9). */
export const HOSPITALITY_RECEIPT_TEMPLATE = 'hospitality_receipt';
/** Verkauf bzw. Ruecktausch von Wertmarken. */
export const TOKEN_RECEIPT_TEMPLATE = 'token_receipt';

/**
 * Waehrung im Druckauftrag (Design §6): Jeder Auftrag traegt die
 * Waehrungsdefinition der Organisation (`currency`). Die Vorlagen rufen
 * `|currency(currency.ascii)` — aeltere Agenten (Filter mit Symbol als
 * Argument) drucken damit „CHF“ statt „EUR“, neuere lesen Trennzeichen und
 * Stellung aus `currency`. Auftraege von vor dem Deploy haben kein
 * `currency` (oder nur den Code als Zeichenkette): dann EUR, die Ausgabe
 * bleibt wie bisher. Steht am Anfang jeder Vorlage; die Zeile selbst
 * druckt nichts.
 */
export const CURRENCY_DEFAULT =
  "{% set currency = currency if currency is defined and currency is mapping else {'ascii':'EUR','short':'EUR','format':{'decimalSeparator':',','groupSeparator':'.','symbolFirst':False}} %}";

/**
 * Rundungszeile (CHF auf 0.05, Design §3) direkt ueber der Summe; nur wenn
 * die Bestellung gerundet wurde (EUR nie).
 */
const ROUNDING_ROW =
  '{% if rounding_amount is defined and rounding_amount|float != 0 %}\n' +
  '{{ row("Rundung:", rounding_amount|float|currency(currency.ascii)) }}\n' +
  '{% endif %}\n';

/**
 * Steuerzeilen je Satz. Eingetragene Schweizer Organisationen (`tax_label`
 * „MWST“) zeigen zu jedem Satz den Betrag, auf den er sich bezieht (Satz
 * je Position oder Gruppe, Design §4b): „enth. MWST 8.1% auf CHF 10.00:“;
 * passt das nicht in die Zeile, steht die Steuer rechtsbuendig darunter.
 * Ohne „MWST“ (Deutschland, aeltere Auftraege) wie bisher.
 */
const TAX_LINES =
  '{% for tl in tax_lines %}\n' +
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
  '{% endif %}\n' +
  '{% endfor %}\n';

/**
 * Bewirtungsbeleg: Die API schickt den fertigen Aufbau als `blocks`
 * (dieselben Bausteine wie Beleg-Seite, PDF und Mail, Text ohne Umlaute);
 * die Vorlage setzt ihn auf die Zeilenbreite. Nur vom Server ausgeliefert.
 */
const HOSPITALITY_RECEIPT_SOURCE = `{# Zeichen pro Zeile: \`columns\` des Druckers, sonst 42 (80 mm) bzw. 32 (58 mm).
   Keine Zeile darf breiter sein, BIG zaehlt doppelt. #}
{% set cols = columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}
${CURRENCY_DEFAULT}
{% for b in blocks|default([]) %}
{% if b.type == "banner" %}
<<CENTER>><<BOLD>>{{ ("** " ~ b.text ~ " **")|wordwrap(cols, true, "\\n") }}<</BOLD>><</CENTER>>
{% elif b.type == "heading" %}
<<CENTER>><<BOLD>><<BIG>>{{ b.text|wordwrap(cols // 2, true, "\\n") }}<</BIG>><</BOLD>><</CENTER>>
{% elif b.type == "title" %}
<<CENTER>><<BOLD>>{{ b.text|wordwrap(cols, true, "\\n") }}<</BOLD>><</CENTER>>
{% elif b.type == "center" %}
<<CENTER>>{{ b.text|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% elif b.type == "text" and b.bold %}
<<BOLD>>{{ b.text|wordwrap(cols, true, "\\n") }}<</BOLD>>
{% elif b.type == "text" or b.type == "note" %}
{{ b.text|wordwrap(cols, true, "\\n") }}
{% elif b.type == "row" %}
{% set label = b.label ~ ":" %}
{% if label|length + b.value|length + 1 <= cols %}
{% if b.bold %}
<<BOLD>>{{ label }}{{ b.value|rjust(cols - label|length) }}<</BOLD>>
{% else %}
{{ label }}{{ b.value|rjust(cols - label|length) }}
{% endif %}
{% else %}
{{ label|wordwrap(cols, true, "\\n") }}
{% if b.value|length <= cols %}
{{ b.value|rjust(cols) }}
{% else %}
{{ b.value|wordwrap(cols, true, "\\n") }}
{% endif %}
{% endif %}
{% elif b.type == "item" %}
{% set qty = "%-3s"|format(b.qty) %}
{% set name_width = cols - qty|length - b.amount|length - 2 %}
{% set name_lines = (b.name|wordwrap(name_width, true, "\\n")).split("\\n") %}
{{ qty }} {{ name_lines[0].ljust(name_width) }} {{ b.amount }}
{% for rest in name_lines[1:] %}
{{ " " * (qty|length + 1) }}{{ rest }}
{% endfor %}
{% elif b.type == "rule" %}
{{ ("=" if b.double else "-") * cols }}
{% elif b.type == "mono" %}
{% if b.label %}
{{ (b.label ~ ":")|wordwrap(cols, true, "\\n") }}
{% endif %}
{{ b.text|wordwrap(cols, true, "\\n") }}
{% elif b.type == "qr" %}
<<CENTER>><<QRCODE:{{ b.value }}>><</CENTER>>
{% elif b.type == "fill" %}

{{ (b.label ~ ":")|wordwrap(cols, true, "\\n") }}
{% for n in range(b.lines) %}

{{ "_" * cols }}
{% endfor %}
{% endif %}
{% endfor %}
<<FEED:3>>
<<CUT>>
`;

/**
 * Bestellbon wie die Vorlage `order_ticket.jinja2` des Drucker-Agenten,
 * mit `hide_prices`: In der Betriebsart „Nur Bons“ (orders_only) druckt er
 * keine Betraege, keine Summe und keine Zahlart. Weil der Agent Vorlagen
 * vom Server vor seinen eigenen nimmt, gilt das auch fuer aeltere Agenten.
 * Kuechen- und Abholbon des Agenten enthalten keine Preise.
 */
const ORDER_TICKET_SOURCE = `{# Zeichen pro Zeile: \`columns\` des Druckers, sonst 42 (80 mm) bzw. 32 (58 mm).
   Keine Zeile darf breiter sein, BIG zaehlt doppelt. #}
{% set cols = columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}
${CURRENCY_DEFAULT}
{% set sep = "=" * cols %}
{% set line = "-" * cols %}
{% macro row(label, value) %}{{ label }}{{ value|rjust(cols - label|length) }}{% endmacro %}
{% set no_prices = hide_prices|default(false) %}
{% if is_test %}
<<CENTER>><<BOLD>><<BIG>>** TESTMODUS **<</BIG>><</BOLD>><</CENTER>>

{% endif %}
<<CENTER>><<BIG>>BESTELLUNG<</BIG>><</CENTER>>
{{ sep }}
<<CENTER>><<BIG>>#{{ daily_number|default(order_number|default("---")) }}<</BIG>><</CENTER>>
{{ line }}
{% if table_number is defined and table_number %}
{{ ("Tisch: " ~ table_number)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if customer_name is defined and customer_name %}
{{ ("Kunde: " ~ customer_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
Datum: {{ created_at|strftime("%d.%m.%Y %H:%M") }}
{{ sep }}
{% for item in items|default([]) %}
{% set qty = "%-3s"|format(item.quantity ~ "x") %}
{% set amount = "" if no_prices else item.total|currency(currency.ascii) %}
{% set name_width = cols - qty|length - amount|length - (1 if no_prices else 2) %}
{% set name_lines = (item.name|wordwrap(name_width, true, "\\n")).split("\\n") %}
{% if no_prices %}
{{ qty }} {{ name_lines[0] }}
{% else %}
{{ qty }} {{ name_lines[0].ljust(name_width) }} {{ amount }}
{% endif %}
{% for rest in name_lines[1:] %}
{{ " " * (qty|length + 1) }}{{ rest }}
{% endfor %}
{% if item.options is defined and item.options %}
{% for opt in item.options %}
     {{ opt|wordwrap(cols - 5, true, "\\n     ") }}
{% endfor %}
{% endif %}
{% if item.notes %}
     {{ item.notes|wordwrap(cols - 5, true, "\\n     ") }}
{% endif %}
{% endfor %}
{{ sep }}
{% if not no_prices %}
${ROUNDING_ROW}<<BOLD>>{{ row("GESAMT:", total|default(0)|currency(currency.ascii)) }}<</BOLD>>
{% if payment_method is defined %}
{{ line }}
{{ ("Zahlungsart: " ~ payment_label|default(payment_method))|wordwrap(cols, true, "\\n") }}
{% endif %}
{% endif %}
<<FEED:3>>
<<CUT>>
`;

/**
 * TSE-Angaben auf Kassenbeleg und Gegenbeleg (Cloud-TSE-Plan §8.6,
 * AEAO zu § 146a Nr. 2.2, DSFinV-K Anhang I): Kassen-ID (Client-ID),
 * Beleg-Nr., TSE-Seriennummer und Signatur ungekuerzt (umbrochen), Transaktionsnummer,
 * Signaturzaehler, Start/Ende in UTC wie geliefert, QR-Code (V0), bei
 * Bestellungen vorher der Bestellbeginn (DSFinV-K Tz. 2.7.3). Ohne
 * Signatur nur „TSE nicht erreichbar – Beleg ohne Signatur“ (Ausfallbeleg);
 * kam die Signatur erst nach der Ausgabe, nennt sie nur ein Nachdruck,
 * gekennzeichnet „Signatur nach Belegausgabe“ und ohne QR-Code. Bei
 * Training der Trainingsvermerk. Ohne `tse` im Auftrag druckt der Block
 * nichts.
 *
 * Gleicher Text wie in `receipt.jinja2`/`refund_receipt.jinja2` des
 * Drucker-Agenten. Der Block ist eigenstaendig (braucht weder `cols` noch
 * `line`), damit er auch an eigene Vorlagen der Organisation gehaengt
 * werden kann ({@link withTseBlock}).
 */
export const TSE_PRINT_BLOCK = `{# TSE-Angaben nach AEAO zu § 146a Nr. 2.2 und DSFinV-K Anhang I (Vertrag:
   Cloud-TSE-Plan §8.6): Kassen-ID (Client-ID), Beleg-Nr.,
   TSE-Seriennummer und Signatur ungekuerzt (umbrochen), Transaktionsnummer,
   Signaturzaehler, Start/Ende in UTC wie von der TSE geliefert, QR-Code
   (V0). Ohne Signatur nur der Ausfallvermerk, bei Trainingsbuchungen der
   Trainingsvermerk. Eigenstaendig (braucht weder \`cols\` noch \`line\`), damit
   die API den Block auch an eigene Vorlagen haengen kann. #}
{% if tse is defined and tse %}
{% set tse_cols = cols if cols is defined else columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}
{{ "-" * tse_cols }}
{% if tse.failed %}
<<CENTER>><<BOLD>>TSE nicht erreichbar<</BOLD>><</CENTER>>
<<CENTER>>Beleg ohne Signatur<</CENTER>>
{{ ("Kassen-ID: " ~ tse.client_id)|wordwrap(tse_cols, true, "\\n") }}
{% if tse.bon_number %}
{{ ("Beleg-Nr.: " ~ tse.bon_number)|wordwrap(tse_cols, true, "\\n") }}
{% endif %}
{% if tse.order_start_time is defined and tse.order_start_time %}
{{ ("Bestellbeginn: " ~ tse.order_start_time)|wordwrap(tse_cols, true, "\\n") }}
{% endif %}
{% if tse.serial_number %}
TSE-Seriennummer:
{{ tse.serial_number|wordwrap(tse_cols, true, "\\n") }}
{% endif %}
{% if tse.late_signature is defined and tse.late_signature %}
{{ ("Signatur nach Belegausgabe:")|wordwrap(tse_cols, true, "\\n") }}
{{ ("TSE-Transaktion: " ~ tse.late_signature.transaction_number)|wordwrap(tse_cols, true, "\\n") }}
{{ ("Signaturzaehler: " ~ tse.late_signature.signature_counter)|wordwrap(tse_cols, true, "\\n") }}
{{ ("Ende:  " ~ tse.late_signature.finish_time)|wordwrap(tse_cols, true, "\\n") }}
{% endif %}
{% else %}
{% if tse.training %}
<<CENTER>><<BOLD>>TRAININGSBUCHUNG - KEIN VERKAUF<</BOLD>><</CENTER>>
{% endif %}
{{ ("Kassen-ID: " ~ tse.client_id)|wordwrap(tse_cols, true, "\\n") }}
{% if tse.bon_number %}
{{ ("Beleg-Nr.: " ~ tse.bon_number)|wordwrap(tse_cols, true, "\\n") }}
{% endif %}
TSE-Seriennummer:
{{ tse.serial_number|wordwrap(tse_cols, true, "\\n") }}
{{ ("TSE-Transaktion: " ~ tse.transaction_number)|wordwrap(tse_cols, true, "\\n") }}
{{ ("Signaturzaehler: " ~ tse.signature_counter)|wordwrap(tse_cols, true, "\\n") }}
{% if tse.order_start_time is defined and tse.order_start_time %}
{{ ("Bestellbeginn: " ~ tse.order_start_time)|wordwrap(tse_cols, true, "\\n") }}
{% endif %}
{{ ("Start: " ~ tse.start_time)|wordwrap(tse_cols, true, "\\n") }}
{{ ("Ende:  " ~ tse.finish_time)|wordwrap(tse_cols, true, "\\n") }}
{{ ("Algorithmus: " ~ tse.signature_algorithm)|wordwrap(tse_cols, true, "\\n") }}
{{ ("Zeitformat: " ~ tse.log_time_format)|wordwrap(tse_cols, true, "\\n") }}
Signatur:
{{ tse.signature|wordwrap(tse_cols, true, "\\n") }}
{% if tse.qr_code %}
<<CENTER>><<QRCODE:{{ tse.qr_code }}>><</CENTER>>
{% endif %}
{% endif %}
{% endif %}
`;

/**
 * Kassenbeleg wie `receipt.jinja2` des Drucker-Agenten (ab 0.2.4) mit dem
 * TSE-Block. Der Server liefert ihn mit, damit auch aeltere Agenten die
 * TSE-Angaben drucken — der Agent nimmt Vorlagen vom Server vor seinen
 * eigenen.
 */
const RECEIPT_SOURCE =
  `{# Zeichen pro Zeile: \`columns\` des Druckers, sonst 42 (80 mm) bzw. 32 (58 mm).
   Keine Zeile darf breiter sein, BIG zaehlt doppelt. #}
{% set cols = columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}
${CURRENCY_DEFAULT}
{% set sep = "=" * cols %}
{% set line = "-" * cols %}
{% macro row(label, value) %}{{ label }}{{ value|rjust(cols - label|length) }}{% endmacro %}
{# Steuerwort der Steuerzeilen: in der Schweiz „MWST“ (tax_label), sonst „MwSt“. #}
{% set tax_word = tax_label|default("MwSt", true) %}
{% if is_test %}
<<CENTER>><<BOLD>><<BIG>>** TESTMODUS **<</BIG>><</BOLD>><</CENTER>>

{% endif %}
{% if reprint is defined and reprint %}
<<CENTER>><<BOLD>>-- NACHDRUCK --<</BOLD>><</CENTER>>
{% endif %}
<<CENTER>><<BIG>>{{ organization.name|default("OpenEOS")|wordwrap(cols // 2, true, "\\n") }}<</BIG>><</CENTER>>
{% if organization.address is defined and organization.address %}
<<CENTER>>{{ organization.address|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
{% if organization.phone is defined and organization.phone %}
<<CENTER>>{{ ("Tel: " ~ organization.phone)|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
{# MWST-Nummer eingetragener Schweizer Organisationen (Art. 26 MWSTG). #}
{% if organization.vat_number is defined and organization.vat_number %}
<<CENTER>>{{ organization.vat_number|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
<<CENTER>>{{ sep }}<</CENTER>>
{% if event_name is defined %}
<<CENTER>>{{ event_name|wordwrap(cols, true, "\\n") }}<</CENTER>>
<<CENTER>>{{ line }}<</CENTER>>
{% endif %}
<<BOLD>>{{ ("Bestellung #" ~ order_number|default("---"))|wordwrap(cols, true, "\\n") }}<</BOLD>>
Datum: {{ created_at|strftime("%d.%m.%Y %H:%M") }}
{% if table_number is defined and table_number %}
{{ ("Tisch: " ~ table_number)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if customer_name is defined and customer_name %}
{{ ("Kunde: " ~ customer_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
{{ line }}
{# Betrag rechtsbuendig am Zeilenende, der Name nimmt den Rest und bricht
   in Folgezeilen um statt den Betrag zu verschieben. #}
{% for item in items|default([]) %}
{% set qty = "%-3s"|format(item.quantity ~ "x") %}
{% set amount = item.total|currency(currency.ascii) %}
{% set name_width = cols - qty|length - amount|length - 2 %}
{% set name_lines = (item.name|wordwrap(name_width, true, "\\n")).split("\\n") %}
{{ qty }} {{ name_lines[0].ljust(name_width) }} {{ amount }}
{% for rest in name_lines[1:] %}
{{ " " * (qty|length + 1) }}{{ rest }}
{% endfor %}
{% if item.notes %}
     {{ ("Hinweis: " ~ item.notes)|wordwrap(cols - 5, true, "\\n     ") }}
{% endif %}
{% endfor %}
{{ sep }}
{% if subtotal is defined %}
{{ row("Zwischensumme:", subtotal|currency(currency.ascii)) }}
{% endif %}
{% if discount_amount is defined and discount_amount and discount_amount|float > 0 %}
{{ row("Rabatt:", (0 - discount_amount|float)|currency(currency.ascii)) }}
{% endif %}
{# Pfand gehoert zum Entgelt und steckt in GESAMT und in der MwSt. #}
{% if pfand_total is defined and pfand_total and pfand_total|float > 0 %}
{{ row("Pfand:", pfand_total|float|currency(currency.ascii)) }}
{% endif %}
{# Servicegebuehr (Shop): eigene Leistung mit eigenem Satz, steckt in GESAMT. #}
{% if service_fee is defined and service_fee and service_fee|float > 0 %}
{{ row("Servicegebuehr:", service_fee|float|currency(currency.ascii)) }}
{% endif %}
{# Trinkgeld steckt in GESAMT; an den Verein ist es Entgelt und in der MwSt. #}
{% if tip_amount is defined and tip_amount and tip_amount|float > 0 %}
{{ row("Trinkgeld:", tip_amount|float|currency(currency.ascii)) }}
{% endif %}
{# Preise sind brutto: ausgewiesen wird die enthaltene MwSt, je Satz eine
   Zeile. Bei gemischten Saetzen schickt die API keinen \`tax_rate\` — die alte
   Einzelzeile haette dann pauschal "19%" neben die Gesamtsumme geschrieben.
   Der alte Rueckfall auf 19 % (Auftraege mit \`tax_amount\`, aber ohne
   \`tax_lines\`) bleibt ausserhalb der Schweiz; in der Schweiz (MWST, CHF)
   gibt es den Satz nicht, dort nur ein Satz, den die API schickt. #}
{% if tax_lines is defined and tax_lines %}
${TAX_LINES}{% elif tax_amount is defined and (tax_rate is defined or (tax_word != "MWST" and currency.ascii != "CHF")) %}
{{ row("enth. " ~ tax_word ~ " " ~ tax_rate|default("19") ~ "%:", tax_amount|currency(currency.ascii)) }}
{% endif %}
{% if vat_exempt_notice is defined and vat_exempt_notice %}
{{ vat_exempt_notice|replace("§", "Par.")|wordwrap(cols, true, "\\n") }}
{% endif %}
${ROUNDING_ROW}<<BOLD>>{{ row("GESAMT:", total|default(0)|currency(currency.ascii)) }}<</BOLD>>
{{ line }}
{# Wertmarken (Mehrzweck-/Einzweckgutschein): mit Marken bezahlter Teil,
   Wechselgeld in Marken gibt es nicht. #}
{% if tokens is defined and tokens %}
Bezahlt mit Wertmarken:
{% for t in tokens %}
{% set qty = "%-3s"|format(t.count_label|default(t.count) ~ "x") %}
{% set amount = t.amount|currency(currency.ascii) %}
{% set name_width = cols - qty|length - amount|length - 2 %}
{% set name_lines = ((t.name ~ " je " ~ t.unit_value|default(0)|currency(currency.ascii))|wordwrap(name_width, true, "\\n")).split("\\n") %}
{{ qty }} {{ name_lines[0].ljust(name_width) }} {{ amount }}
{% for rest in name_lines[1:] %}
{{ " " * (qty|length + 1) }}{{ rest }}
{% endfor %}
{% endfor %}
{% if token_note is defined and token_note %}
{{ token_note|replace("§", "Par.")|wordwrap(cols, true, "\\n") }}
{% endif %}
{% endif %}
{% if payment_method is defined %}
{{ ("Zahlungsart: " ~ payment_label|default(payment_method))|wordwrap(cols, true, "\\n") }}
{% if paid_amount is defined %}
Bezahlt: {{ paid_amount|currency(currency.ascii) }}
{% endif %}
{% if change is defined and change > 0 %}
Rueckgeld: {{ change|currency(currency.ascii) }}
{% endif %}
{% endif %}
` +
  TSE_PRINT_BLOCK +
  `{{ line }}
{% if qr_url is defined %}
<<CENTER>><<QRCODE:{{ qr_url }}>><</CENTER>>
{% endif %}
<<CENTER>>Vielen Dank fuer Ihren Einkauf!<</CENTER>>
<<CENTER>>{{ created_at|strftime("%d.%m.%Y %H:%M") }}<</CENTER>>
<<FEED:3>>
<<CUT>>
`;

/** Gegenbeleg wie `refund_receipt.jinja2` des Drucker-Agenten, mit TSE-Block. */
const REFUND_RECEIPT_SOURCE =
  `{# Zeichen pro Zeile: \`columns\` des Druckers, sonst 42 (80 mm) bzw. 32 (58 mm).
   Keine Zeile darf breiter sein, BIG zaehlt doppelt. #}
{% set cols = columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}
${CURRENCY_DEFAULT}
{% set sep = "=" * cols %}
{% set line = "-" * cols %}
{% macro row(label, value) %}{{ label }}{{ value|rjust(cols - label|length) }}{% endmacro %}
{# Steuerwort der Steuerzeilen: in der Schweiz „MWST“ (tax_label), sonst „MwSt“. #}
{% set tax_word = tax_label|default("MwSt", true) %}
{% if is_test %}
<<CENTER>><<BOLD>><<BIG>>** TESTMODUS **<</BIG>><</BOLD>><</CENTER>>

{% endif %}
<<CENTER>><<BIG>>{{ organization.name|default("OpenEOS")|wordwrap(cols // 2, true, "\\n") }}<</BIG>><</CENTER>>
{% if organization.address is defined and organization.address %}
<<CENTER>>{{ organization.address|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
{% if organization.phone is defined and organization.phone %}
<<CENTER>>{{ ("Tel: " ~ organization.phone)|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
{# MWST-Nummer eingetragener Schweizer Organisationen (Art. 26 MWSTG). #}
{% if organization.vat_number is defined and organization.vat_number %}
<<CENTER>>{{ organization.vat_number|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
<<CENTER>>{{ sep }}<</CENTER>>
<<CENTER>><<BOLD>><<BIG>>{{ "STORNO" if refund_kind|default("refund") == "cancellation" else "ERSTATTUNG" }}<</BIG>><</BOLD>><</CENTER>>
<<CENTER>>Gegenbeleg<</CENTER>>
{% if reprint %}
<<CENTER>><<BOLD>>-- NACHDRUCK --<</BOLD>><</CENTER>>
{% endif %}
{{ line }}
<<BOLD>>{{ ("Beleg " ~ refund_number|default("---"))|wordwrap(cols, true, "\\n") }}<</BOLD>>
Datum: {{ created_at|strftime("%d.%m.%Y %H:%M") }}
{{ ("Zu Bestellung #" ~ order_number|default("---") ~ ((" (Nr. " ~ daily_number ~ ")") if daily_number is defined and daily_number else ""))|wordwrap(cols, true, "\\n") }}
{% if original_created_at is defined and original_created_at %}
vom {{ original_created_at|strftime("%d.%m.%Y %H:%M") }}
{% endif %}
{% if table_number is defined and table_number %}
{{ ("Tisch: " ~ table_number)|wordwrap(cols, true, "\\n") }}
{% endif %}
{{ line }}
{# Wie auf dem Kassenbeleg: Betrag rechtsbuendig, der Name bricht um. #}
{% for item in items|default([]) %}
{% set qty = "%-3s"|format("-" ~ item.quantity ~ "x") %}
{% set amount = item.total|currency(currency.ascii) %}
{% set name_width = cols - qty|length - amount|length - 2 %}
{% set name_lines = (item.name|wordwrap(name_width, true, "\\n")).split("\\n") %}
{{ qty }} {{ name_lines[0].ljust(name_width) }} {{ amount }}
{% for rest in name_lines[1:] %}
{{ " " * (qty|length + 1) }}{{ rest }}
{% endfor %}
{% endfor %}
{% if pfand_amount is defined and pfand_amount %}
{{ row("Pfand:", pfand_amount|currency(currency.ascii)) }}
{% endif %}
{% if tip_amount is defined and tip_amount %}
{{ row("Trinkgeld:", tip_amount|currency(currency.ascii)) }}
{% endif %}
{{ sep }}
{% if tax_lines is defined and tax_lines %}
${TAX_LINES}{% endif %}
{% if vat_exempt_notice is defined and vat_exempt_notice %}
{{ vat_exempt_notice|replace("§", "Par.")|wordwrap(cols, true, "\\n") }}
{% endif %}
<<BOLD>>{{ row("ERSTATTET:", total|default(0)|currency(currency.ascii)) }}<</BOLD>>
{{ line }}
{{ ("Rueckgabe: " ~ payment_label|default(payment_method))|wordwrap(cols, true, "\\n") }}
{% if refund_status is defined and refund_status == "manual" %}
(manuell erstattet)
{% endif %}
{% if provider_reference is defined and provider_reference %}
{{ ("Transaktion: " ~ provider_reference)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if reason is defined and reason %}
{{ ("Grund: " ~ reason)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if actor_name is defined and actor_name %}
{{ ("Bediener: " ~ actor_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if device_name is defined and device_name %}
{{ ("Kasse: " ~ device_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
` +
  TSE_PRINT_BLOCK +
  `{{ line }}
<<CENTER>>Betrag erhalten:<</CENTER>>


<<CENTER>>________________________<</CENTER>>
<<CENTER>>Unterschrift<</CENTER>>
<<FEED:3>>
<<CUT>>
`;

/**
 * Beleg einer Pfand-Auszahlung: negative Betraege je Pfandart, MwSt je
 * Satz (Rueckgabe mindert das Entgelt, § 17 UStG; fehlt bei
 * steuerbefreiten Organisationen), Zahlart Bar, Kasse/Bediener, Datum,
 * Belegnummer und — mit Cloud-TSE — der TSE-Block. Nur vom Server
 * ausgeliefert (der Agent kennt die Vorlage nicht selbst).
 */
const PFAND_RETURN_RECEIPT_SOURCE =
  `{# Zeichen pro Zeile: \`columns\` des Druckers, sonst 42 (80 mm) bzw. 32 (58 mm).
   Keine Zeile darf breiter sein, BIG zaehlt doppelt. #}
{% set cols = columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}
${CURRENCY_DEFAULT}
{% set sep = "=" * cols %}
{% set line = "-" * cols %}
{% macro row(label, value) %}{{ label }}{{ value|rjust(cols - label|length) }}{% endmacro %}
{# Steuerwort der Steuerzeilen: in der Schweiz „MWST“ (tax_label), sonst „MwSt“. #}
{% set tax_word = tax_label|default("MwSt", true) %}
{% if is_test %}
<<CENTER>><<BOLD>><<BIG>>** TESTMODUS **<</BIG>><</BOLD>><</CENTER>>

{% endif %}
<<CENTER>><<BIG>>{{ organization.name|default("OpenEOS")|wordwrap(cols // 2, true, "\\n") }}<</BIG>><</CENTER>>
{% if organization.address is defined and organization.address %}
<<CENTER>>{{ organization.address|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
{% if organization.phone is defined and organization.phone %}
<<CENTER>>{{ ("Tel: " ~ organization.phone)|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
{# MWST-Nummer eingetragener Schweizer Organisationen (Art. 26 MWSTG). #}
{% if organization.vat_number is defined and organization.vat_number %}
<<CENTER>>{{ organization.vat_number|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
<<CENTER>>{{ sep }}<</CENTER>>
<<CENTER>><<BOLD>><<BIG>>PFAND<</BIG>><</BOLD>><</CENTER>>
<<CENTER>><<BOLD>>Rueckgabe / Auszahlung<</BOLD>><</CENTER>>
{% if reprint %}
<<CENTER>><<BOLD>>-- NACHDRUCK --<</BOLD>><</CENTER>>
{% endif %}
{{ line }}
<<BOLD>>{{ ("Beleg " ~ return_number|default("---", true))|wordwrap(cols, true, "\\n") }}<</BOLD>>
Datum: {{ created_at|strftime("%d.%m.%Y %H:%M") }}
{{ line }}
{% for item in items|default([]) %}
{% set qty = "%-4s"|format("-" ~ item.quantity ~ "x") %}
{% set amount = item.total|currency(currency.ascii) %}
{% set name_width = cols - qty|length - amount|length - 2 %}
{% set name_lines = (item.name|wordwrap(name_width, true, "\\n")).split("\\n") %}
{{ qty }} {{ name_lines[0].ljust(name_width) }} {{ amount }}
{% for rest in name_lines[1:] %}
{{ " " * (qty|length + 1) }}{{ rest }}
{% endfor %}
{{ " " * (qty|length + 1) }}{{ ("je " ~ item.unit_amount|currency(currency.ascii))|wordwrap(cols - qty|length - 1, true, "\\n") }}
{% endfor %}
{{ sep }}
{% if tax_lines is defined and tax_lines %}
{% for tl in tax_lines %}
{{ row("enth. " ~ tax_word ~ " " ~ (tl.rate|int if tl.rate == tl.rate|int else tl.rate) ~ "%:", tl.tax|currency(currency.ascii)) }}
{% endfor %}
{% endif %}
{% if vat_exempt_notice is defined and vat_exempt_notice %}
{{ vat_exempt_notice|replace("§", "Par.")|wordwrap(cols, true, "\\n") }}
{% endif %}
<<BOLD>>{{ row("AUSGEZAHLT:", total|default(0)|currency(currency.ascii)) }}<</BOLD>>
{{ line }}
{{ ("Zahlungsart: " ~ payment_label|default("Bar"))|wordwrap(cols, true, "\\n") }}
{% if actor_name is defined and actor_name %}
{{ ("Bediener: " ~ actor_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if device_name is defined and device_name %}
{{ ("Kasse: " ~ device_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if event_name is defined and event_name %}
{{ ("Veranstaltung: " ~ event_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
` +
  TSE_PRINT_BLOCK +
  `{{ line }}
<<CENTER>>Danke fuers Zurueckbringen!<</CENTER>>
<<CENTER>>{{ created_at|strftime("%d.%m.%Y %H:%M") }}<</CENTER>>
<<FEED:3>>
<<CUT>>
`;

/**
 * Beleg eines Verkaufs bzw. Ruecktauschs von Wertmarken: Marken je Typ mit
 * Art (Mehrzweck-Gutschein nicht steuerbar, Einzweck-Gutschein mit Satz),
 * MwSt nur fuer Einzweckgutscheine, Zahlart, Rueckgeld, Kasse/Bediener,
 * TSE-Block; Ruecktausch mit Grund und Unterschriftszeile. Nur vom Server
 * ausgeliefert (der Agent kennt die Vorlage nicht selbst).
 */
const TOKEN_RECEIPT_SOURCE =
  `{# Zeichen pro Zeile: \`columns\` des Druckers, sonst 42 (80 mm) bzw. 32 (58 mm).
   Keine Zeile darf breiter sein, BIG zaehlt doppelt. #}
{% set cols = columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}
${CURRENCY_DEFAULT}
{% set sep = "=" * cols %}
{% set line = "-" * cols %}
{% macro row(label, value) %}{{ label }}{{ value|rjust(cols - label|length) }}{% endmacro %}
{# Steuerwort der Steuerzeilen: in der Schweiz „MWST“ (tax_label), sonst „MwSt“. #}
{% set tax_word = tax_label|default("MwSt", true) %}
{% set buyback = token_kind|default("sale") == "buyback" %}
{% if is_test %}
<<CENTER>><<BOLD>><<BIG>>** TESTMODUS **<</BIG>><</BOLD>><</CENTER>>

{% endif %}
<<CENTER>><<BIG>>{{ organization.name|default("OpenEOS")|wordwrap(cols // 2, true, "\\n") }}<</BIG>><</CENTER>>
{% if organization.address is defined and organization.address %}
<<CENTER>>{{ organization.address|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
{% if organization.phone is defined and organization.phone %}
<<CENTER>>{{ ("Tel: " ~ organization.phone)|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
{# MWST-Nummer eingetragener Schweizer Organisationen (Art. 26 MWSTG). #}
{% if organization.vat_number is defined and organization.vat_number %}
<<CENTER>>{{ organization.vat_number|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
<<CENTER>>{{ sep }}<</CENTER>>
<<CENTER>><<BOLD>><<BIG>>WERTMARKEN<</BIG>><</BOLD>><</CENTER>>
<<CENTER>><<BOLD>>{{ "Ruecktausch / Auszahlung" if buyback else "Verkauf" }}<</BOLD>><</CENTER>>
{% if reprint %}
<<CENTER>><<BOLD>>-- NACHDRUCK --<</BOLD>><</CENTER>>
{% endif %}
{{ line }}
<<BOLD>>{{ ("Beleg " ~ transaction_number|default("---", true))|wordwrap(cols, true, "\\n") }}<</BOLD>>
Datum: {{ created_at|strftime("%d.%m.%Y %H:%M") }}
{{ line }}
{% for item in items|default([]) %}
{% set qty = "%-4s"|format(("-" if buyback else "") ~ item.count ~ "x") %}
{% set amount = item.total|currency(currency.ascii) %}
{% set name_width = cols - qty|length - amount|length - 2 %}
{% set name_lines = (item.name|wordwrap(name_width, true, "\\n")).split("\\n") %}
{{ qty }} {{ name_lines[0].ljust(name_width) }} {{ amount }}
{% for rest in name_lines[1:] %}
{{ " " * (qty|length + 1) }}{{ rest }}
{% endfor %}
{{ " " * (qty|length + 1) }}{{ ("je " ~ item.unit_value|currency(currency.ascii))|wordwrap(cols - qty|length - 1, true, "\\n") }}
{{ " " * (qty|length + 1) }}{{ item.kind_label|replace("§", "Par.")|wordwrap(cols - qty|length - 1, true, "\\n" ~ " " * (qty|length + 1)) }}
{% endfor %}
{{ sep }}
{% if tax_lines is defined and tax_lines %}
${TAX_LINES}{% endif %}
{% if token_note is defined and token_note %}
{{ token_note|replace("§", "Par.")|wordwrap(cols, true, "\\n") }}
{% endif %}
<<BOLD>>{{ row("AUSGEZAHLT:" if buyback else "GESAMT:", total|default(0)|currency(currency.ascii)) }}<</BOLD>>
{{ line }}
{{ ("Zahlungsart: " ~ payment_label|default(payment_method))|wordwrap(cols, true, "\\n") }}
{% if amount_received is defined and amount_received %}
Gegeben: {{ amount_received|currency(currency.ascii) }}
{% endif %}
{% if change is defined and change > 0 %}
Rueckgeld: {{ change|currency(currency.ascii) }}
{% endif %}
{% if reason is defined and reason %}
{{ ("Grund: " ~ reason)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if actor_name is defined and actor_name %}
{{ ("Bediener: " ~ actor_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if device_name is defined and device_name %}
{{ ("Kasse: " ~ device_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if event_name is defined and event_name %}
{{ ("Veranstaltung: " ~ event_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
` +
  TSE_PRINT_BLOCK +
  `{{ line }}
{% if buyback %}
<<CENTER>>Betrag erhalten:<</CENTER>>


<<CENTER>>________________________<</CENTER>>
<<CENTER>>Unterschrift<</CENTER>>
{% else %}
<<CENTER>>Marken sind kein Wechselgeld.<</CENTER>>
<<CENTER>>Viel Spass beim Fest!<</CENTER>>
{% endif %}
<<FEED:3>>
<<CUT>>
`;

/**
 * Kellnerabrechnung („ABRECHNUNG Nr. N“) bzw. Zwischenstand einer Bedienung:
 * Kopf (Verein, Veranstaltung, Bedienung, Zeitraum, Geraet, abgerechnet
 * von), Bloecke mit Zeilen (`blocks[].rows[]`: `label` und `amount` bzw.
 * `text`), Soll bar mit Schublade je Geraet, Gezaehlt/Differenz (falls
 * gezaehlt), offene Tische bzw. erzwungen mit Notiz, Training getrennt,
 * Unterschriftszeilen. Kein TSE-Block: Die Abrechnung ist kein Beleg
 * (die Buchungen haben ihre eigenen). Nur vom Server ausgeliefert; im
 * Bon-Editor erst spaeter bearbeitbar.
 */
const WAITER_SETTLEMENT_SOURCE = `{# Zeichen pro Zeile: \`columns\` des Druckers, sonst 42 (80 mm) bzw. 32 (58 mm).
   Keine Zeile darf breiter sein, BIG zaehlt doppelt. #}
{% set cols = columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}
${CURRENCY_DEFAULT}
{% set sep = "=" * cols %}
{% set line = "-" * cols %}
{% macro row(label, value) %}{{ label }}{{ value|rjust(cols - label|length) }}{% endmacro %}
{% if is_test %}
<<CENTER>><<BOLD>><<BIG>>** TRAINING **<</BIG>><</BOLD>><</CENTER>>

{% endif %}
<<CENTER>><<BIG>>{{ organization.name|default("OpenEOS")|wordwrap(cols // 2, true, "\\n") }}<</BIG>><</CENTER>>
<<CENTER>>{{ sep }}<</CENTER>>
<<CENTER>><<BOLD>><<BIG>>{{ title|default("ABRECHNUNG") }}<</BIG>><</BOLD>><</CENTER>>
{% if number is defined and number %}
<<CENTER>><<BOLD>>{{ "Nr. " ~ number }}<</BOLD>><</CENTER>>
{% endif %}
{% if copy is defined and copy %}
<<CENTER>><<BOLD>>-- KOPIE --<</BOLD>><</CENTER>>
{% elif reprint %}
<<CENTER>><<BOLD>>-- NACHDRUCK --<</BOLD>><</CENTER>>
{% endif %}
{{ line }}
<<BOLD>>{{ ("Bedienung: " ~ waiter_name|default("---", true))|wordwrap(cols, true, "\\n") }}<</BOLD>>
{% if event_name is defined and event_name %}
{{ ("Veranstaltung: " ~ event_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if period_from is defined and period_from %}
{{ ("Von: " ~ period_from)|wordwrap(cols, true, "\\n") }}
{% endif %}
{{ ("Bis: " ~ period_to|default(""))|wordwrap(cols, true, "\\n") }}
{% if device_name is defined and device_name %}
{{ ("Kasse: " ~ device_name)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if settled_by is defined and settled_by %}
{{ ("Abgerechnet von: " ~ settled_by)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% for block in blocks|default([]) %}
{{ line }}
<<BOLD>>{{ block.title|wordwrap(cols, true, "\\n") }}<</BOLD>>
{% for r in block.rows %}
{% set value = (r.amount|currency(currency.ascii)) if r.amount is not none else (r.text|default("", true)|string) %}
{% if r.label|length + value|length + 1 > cols %}
{{ r.label|wordwrap(cols, true, "\\n") }}
{{ value|rjust(cols) }}
{% else %}
{{ row(r.label, value) }}
{% endif %}
{% endfor %}
{% endfor %}
{% if cash_expected is defined and cash_expected is not none %}
{{ sep }}
<<BOLD>>{{ row("SOLL BAR:", cash_expected|currency(currency.ascii)) }}<</BOLD>>
{% for d in cash_by_device|default([]) %}
{{ ("  " ~ d.name ~ ": " ~ d.amount|currency(currency.ascii))|wordwrap(cols, true, "\\n    ") }}
{% endfor %}
{% if cash_hint is defined and cash_hint %}
{{ cash_hint|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if cash_counted is defined and cash_counted is not none %}
{{ row("GEZAEHLT:", cash_counted|currency(currency.ascii)) }}
<<BOLD>>{{ row("DIFFERENZ:", difference|default(0)|currency(currency.ascii)) }}<</BOLD>>
{% endif %}
{% endif %}
{% if open_tables is defined and open_tables %}
{{ line }}
<<BOLD>>{{ ("OFFENE TISCHE (" ~ open_tables|length ~ ")")|wordwrap(cols, true, "\\n") }}<</BOLD>>
{% for t in open_tables %}
{{ ("  " ~ t.label)|wordwrap(cols, true, "\\n    ") }}
{% endfor %}
{% endif %}
{% if forced %}
{{ line }}
<<BOLD>>TROTZ OFFENER TISCHE ABGERECHNET<</BOLD>>
{% if note is defined and note %}
{{ ("Notiz: " ~ note)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% endif %}
{% if training is defined and training %}
{{ line }}
{{ ("Training (nicht im Geld): " ~ training)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if tse is defined and tse %}
{{ line }}
{% if tse.failed %}
<<BOLD>>TSE nicht erreichbar<</BOLD>>
{% endif %}
{% if tse.bon_number %}
{{ ("Beleg-Nr.: " ~ tse.bon_number)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if not tse.failed %}
{{ ("TSE-Transaktion: " ~ tse.transaction_number)|wordwrap(cols, true, "\\n") }}
{{ ("Signaturzaehler: " ~ tse.signature_counter)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% endif %}
{% if tip_payout is defined and tip_payout %}
{{ line }}
<<BOLD>>{{ row("TRINKGELD BAR AUSGEZAHLT:", tip_payout|currency(currency.ascii)) if cols >= 36 else "TRINKGELD AUSGEZAHLT:" }}<</BOLD>>
{% if cols < 36 %}
<<BOLD>>{{ tip_payout|currency(currency.ascii)|rjust(cols) }}<</BOLD>>
{% endif %}
{% endif %}
{% if signatures|default(true) %}
{{ sep }}


{{ "_" * (cols - 4) }}
Bedienung


{{ "_" * (cols - 4) }}
Kasse / Schichtleitung
{% endif %}
{{ line }}
<<CENTER>>{{ printed_at|default("") }}<</CENTER>>
<<FEED:3>>
<<CUT>>
`;

/** Vorlagen, auf denen die TSE-Angaben stehen muessen. */
export const TSE_RECEIPT_TEMPLATES: readonly string[] = [
  RECEIPT_TEMPLATE,
  REFUND_RECEIPT_TEMPLATE,
  PFAND_RETURN_RECEIPT_TEMPLATE,
  TOKEN_RECEIPT_TEMPLATE,
];

/** Leerzeilen, Vorschub und Schnitt am Ende einer Vorlage. */
const TRAILING_CONTROL =
  /^(?:|<<(?:FEED(?::\d+)?|CUT)>>|\{\{(?:FEED(?::\d+)?|CUT)\}\})$/;

/**
 * Eigene Bon-Vorlage der Organisation (Designer) um den TSE-Block
 * ergaenzen, falls sie ihn nicht selbst enthaelt: Die TSE-Angaben sind bei
 * aktiver TSE Pflicht und nicht abwaehlbar. Eingefuegt wird vor Vorschub
 * und Schnitt am Ende, sonst ganz am Ende.
 */
export function withTseBlock(source: string): string {
  if (source.includes('tse.client_id')) return source;
  const lines = source.split('\n');
  let insertAt = lines.length;
  while (insertAt > 0 && TRAILING_CONTROL.test(lines[insertAt - 1].trim())) {
    insertAt--;
  }
  const head = lines.slice(0, insertAt).join('\n');
  const tail = lines.slice(insertAt).join('\n');
  return `${head}${head ? '\n' : ''}${TSE_PRINT_BLOCK}${tail}`;
}

/** `{{ payment_method }}` als reine Ausgabe (nicht in Bedingungen). */
const RAW_PAYMENT_METHOD = /\{\{\s*payment_method\s*\}\}/g;

/**
 * Eigene Vorlagen (Designer) druckten die Zahlart als Rohwert („cash“).
 * Die API schickt dazu `payment_label` („Bar“, „Karte (SumUp)“ …); die
 * Ausgabe nimmt ihn, wo vorhanden. Bedingungen auf `payment_method`
 * bleiben unberuehrt.
 */
export function withPaymentLabel(source: string): string {
  return source.replace(
    RAW_PAYMENT_METHOD,
    '{{ payment_label|default(payment_method) }}',
  );
}

/**
 * Ein Stueck Vorlage: freier Text, Ausdruck (`{{ … }}`), Anweisung
 * (`{% … %}`), Kommentar (`{# … #}`) oder `{% raw %}…{% endraw %}`.
 * `closed` ist falsch, wenn das Ende fehlt (die Vorlage ist kaputt).
 */
interface JinjaSegment {
  kind: 'text' | 'expr' | 'stmt' | 'comment' | 'raw';
  start: number;
  end: number;
  closed: boolean;
}

const RAW_OPEN = /^\{%-?\s*raw\s*-?%\}$/;
const RAW_CLOSE = /\{%-?\s*endraw\s*-?%\}/g;

/** Ende eines Tags (Index hinter `closer`); Zeichenketten zaehlen nicht. */
function tagEnd(source: string, from: number, closer: string): number {
  let quote: string | null = null;
  for (let i = from; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (source.startsWith(closer, i)) return i + closer.length;
  }
  return -1;
}

/** Vorlage in Text und Jinja-Tags zerlegen (ohne zu werfen). */
function jinjaSegments(source: string): JinjaSegment[] {
  const out: JinjaSegment[] = [];
  let textStart = 0;
  let i = 0;
  const push = (
    kind: JinjaSegment['kind'],
    start: number,
    end: number,
    closed = true,
  ) => {
    if (end > start) out.push({ kind, start, end, closed });
  };
  while (i < source.length) {
    const open = source.slice(i, i + 2);
    if (open !== '{{' && open !== '{%' && open !== '{#') {
      i++;
      continue;
    }
    push('text', textStart, i);
    const closer = open === '{{' ? '}}' : open === '{%' ? '%}' : '#}';
    const end =
      open === '{#'
        ? ((at) => (at < 0 ? -1 : at + 2))(source.indexOf('#}', i + 2))
        : tagEnd(source, i + 2, closer);
    if (end < 0) {
      // Offener Tag bis zum Ende: nichts dahinter ist sicher zu aendern.
      push(open === '{#' ? 'comment' : 'expr', i, source.length, false);
      return out;
    }
    if (open === '{%' && RAW_OPEN.test(source.slice(i, end))) {
      RAW_CLOSE.lastIndex = end;
      const close = RAW_CLOSE.exec(source);
      const rawEnd = close ? close.index + close[0].length : source.length;
      push('raw', i, rawEnd, close !== null);
      i = textStart = rawEnd;
      continue;
    }
    push(open === '{{' ? 'expr' : open === '{%' ? 'stmt' : 'comment', i, end);
    i = textStart = end;
  }
  push('text', textStart, source.length);
  return out;
}

/**
 * Steht `offset` auf oberster Ebene, also nicht mitten in einem Tag,
 * Kommentar oder `raw`-Block (der Text davor hat ausgeglichene `{{ }}`,
 * `{% %}`, `{# #}`)? Nur dort darf eine Zeile eingefuegt werden.
 */
function atTopLevel(segments: JinjaSegment[], offset: number): boolean {
  return !segments.some(
    (s) =>
      s.kind !== 'text' && s.start < offset && (offset < s.end || !s.closed),
  );
}

/** Ist `offset` in einem geschlossenen Ausdruck bzw. einer Anweisung? */
function inJinjaTag(segments: JinjaSegment[], offset: number): boolean {
  return segments.some(
    (s) =>
      (s.kind === 'expr' || s.kind === 'stmt') &&
      s.closed &&
      s.start <= offset &&
      offset < s.end,
  );
}

/**
 * `replacer` nur in geschlossenen Ausdruecken und Anweisungen anwenden;
 * freier Text, Kommentare und `{% raw %}` bleiben, wie sie sind.
 */
function replaceInJinjaTags(
  source: string,
  replacer: (tag: string) => string,
): string {
  return jinjaSegments(source)
    .map((s) => {
      const part = source.slice(s.start, s.end);
      return (s.kind === 'expr' || s.kind === 'stmt') && s.closed
        ? replacer(part)
        : part;
    })
    .join('');
}

/** Anfang jeder Zeile (Index im Quelltext). */
function lineStarts(lines: string[]): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  return starts;
}

/**
 * `|currency` ohne Argument: nicht `currency_x`, nicht `currency(…)` und
 * nicht `currency (…)` (Argument nach Leerzeichen).
 */
const BARE_CURRENCY = /\|(\s*)currency(?!\w|\s*\()/g;

/** Fruehere Fassung von `CURRENCY_DEFAULT` (schon gespeicherte Vorlagen). */
const LEGACY_CURRENCY_DEFAULT =
  "{% set currency = currency|default({'ascii':'EUR','short':'EUR','format':{'decimalSeparator':',','groupSeparator':'.','symbolFirst':False}}) %}";

/** Die Vorlage setzt `currency` selbst (`set`, Schleifen- oder Makro-Variable). */
const OWN_CURRENCY =
  /\{%-?\s*(?:set\s+(?:\w+\s*,\s*)*currency\s*(?:=|,|-?%\})|with\s+(?:[^%]*?,\s*)?currency\s*=|for\s+(?:\w+\s*,\s*)*currency\b(?:\s*,\s*\w+)*\s+in\b|macro\s+\w+\s*\([^)]*\bcurrency\b)/;

function setsOwnCurrency(source: string): boolean {
  return OWN_CURRENCY.test(
    source
      .split(CURRENCY_DEFAULT)
      .join('')
      .split(LEGACY_CURRENCY_DEFAULT)
      .join(''),
  );
}

/**
 * Eigene Vorlagen (Designer) rufen `|currency` ohne Argument und druckten
 * so auch in der Schweiz „EUR“. Jeder Aufruf in einem Jinja-Tag bekommt
 * `currency.ascii` (wie die mitgelieferten Vorlagen), oben steht der
 * EUR-Rueckfall fuer Auftraege ohne `currency`. Schon mitgegebene
 * Argumente, freier Text und `{% raw %}` bleiben; ein zweiter Durchlauf
 * aendert nichts. Setzt die Vorlage `currency` selbst, bleibt sie ganz.
 */
export function withCurrency(source: string): string {
  if (setsOwnCurrency(source)) return source;
  const patched = replaceInJinjaTags(source, (tag) =>
    tag.replace(BARE_CURRENCY, '|$1currency(currency.ascii)'),
  );
  if (!patched.includes('currency.ascii') || patched.includes(CURRENCY_DEFAULT))
    return patched;
  return `${CURRENCY_DEFAULT}\n${patched}`;
}

/** Summenzeile: `total` (nicht `subtotal`/`item.total`) mit `|currency`. */
const TOTAL_LINE =
  /(?<![\w.])total\s*(?:\|\s*default\([^)]*\)\s*)?\|\s*currency(?!_)/g;

/**
 * Rundungszeile fuer eigene Vorlagen: eigenstaendig (braucht weder `row`
 * noch `cols`), rechtsbuendig auf die Zeilenbreite wie die Summe.
 */
const ROUNDING_LINE = [
  '{% if rounding_amount is defined and rounding_amount|float != 0 %}',
  '{% set rounding_cols = cols if cols is defined else columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}',
  'Rundung:{{ (rounding_amount|float|currency(currency.ascii))|rjust(rounding_cols - 8) }}',
  '{% endif %}',
].join('\n');

/**
 * Eigene Vorlagen kennen die Rundungszeile (CHF, Design §3) nicht: Sie
 * kommt direkt vor die erste Summenzeile (`total|currency` in einem
 * Jinja-Tag). Vorlagen, die `rounding_amount` schon verwenden, keine Summe
 * drucken oder deren Summenzeile mitten in einem mehrzeiligen Tag oder
 * Kommentar beginnt, bleiben.
 */
export function withRoundingRow(source: string): string {
  if (source.includes('rounding_amount')) return source;
  const segments = jinjaSegments(source);
  const lines = source.split('\n');
  const starts = lineStarts(lines);
  const at = lines.findIndex((line, index) =>
    [...line.matchAll(TOTAL_LINE)].some((m) =>
      inJinjaTag(segments, starts[index] + m.index),
    ),
  );
  if (at < 0 || !atTopLevel(segments, starts[at])) return source;
  lines.splice(at, 0, ROUNDING_LINE);
  return lines.join('\n');
}

/** Festes „MwSt “ bzw. „enth. MwSt “ als Zeichenkette in einem Ausdruck. */
const FIXED_TAX_WORD = /(["'])(enth\. )?MwSt \1/g;

/**
 * Eigene Vorlagen schreiben „MwSt“ fest in die Steuerzeilen; in der
 * Schweiz heisst es „MWST“ (`tax_label`). Ersetzt wird nur die
 * Zeichenkette in Jinja-Ausdruecken (`"enth. MwSt " ~ …`), freier Text,
 * Kommentare und `{% raw %}` bleiben. Ohne `tax_label` (Deutschland,
 * aeltere Auftraege): „MwSt“.
 */
export function withTaxLabel(source: string): string {
  return replaceInJinjaTags(source, (tag) =>
    tag.replace(FIXED_TAX_WORD, (_m, _q, prefix?: string) =>
      prefix
        ? `("${prefix}" ~ tax_label|default("MwSt", true) ~ " ")`
        : '(tax_label|default("MwSt", true) ~ " ")',
    ),
  );
}

/**
 * MWST-Nummer eingetragener Schweizer Organisationen (Art. 26 MWSTG) fuer
 * eigene Kassenbons: dieselbe Zeile wie im Kopf der mitgelieferten
 * Vorlage, aber eigenstaendig (braucht kein `cols`; ohne `organization`
 * oder ohne Nummer druckt sie nichts).
 */
export const VAT_NUMBER_LINE = [
  '{% if organization is defined and organization.vat_number is defined and organization.vat_number %}',
  '{% set vat_cols = cols if cols is defined else columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}',
  '<<CENTER>>{{ organization.vat_number|wordwrap(vat_cols, true, "\\n") }}<</CENTER>>',
  '{% endif %}',
].join('\n');

const IF_TAG = /\{%-?\s*if\s/;
const ENDIF_TAG = /^\{%-?\s*endif\s*-?%\}$/;

/**
 * Eigene Kassenbons kennen die MWST-Nummer nicht: Sie kommt direkt hinter
 * den Kopf der Organisation — die ersten zusammenhaengenden Zeilen mit
 * `organization.…` samt ihren `{% if organization.… %}`-Klammern —, ohne
 * erkennbaren Kopf ganz nach oben. Vorlagen, die `vat_number` schon
 * verwenden, bleiben, ebenso solche, deren Einfuegestelle mitten in einem
 * mehrzeiligen Tag oder Kommentar laege. Gedruckt wird nur, wenn die API
 * die Nummer schickt.
 */
export function withVatNumber(source: string): string {
  if (source.includes('vat_number')) return source;
  const lines = source.split('\n');
  const first = lines.findIndex((l) => l.includes('organization.'));
  if (first < 0) return `${VAT_NUMBER_LINE}\n${source}`;
  // Zeilen der im Kopf geoeffneten `{% if organization.… %}`.
  const open: number[] = [];
  let at = first;
  for (; at < lines.length; at++) {
    const line = lines[at];
    if (ENDIF_TAG.test(line.trim())) {
      // Schliesst eine Bedingung von vor dem Kopf: Kopf zu Ende.
      if (!open.length) break;
      open.pop();
      continue;
    }
    if (!line.includes('organization.')) break;
    if (IF_TAG.test(line) && !line.includes('endif')) open.push(at);
  }
  // Kopf endet in einer noch offenen Bedingung: vor ihr einfuegen.
  if (open.length) at = open[0];
  const segments = jinjaSegments(source);
  const offset = at < lines.length ? lineStarts(lines)[at] : source.length;
  if (!atTopLevel(segments, offset)) return source;
  lines.splice(at, 0, VAT_NUMBER_LINE);
  return lines.join('\n');
}

/** Fester Rueckfall auf 19 % aus frueheren Designer-Vorlagen. */
const LEGACY_TAX_RATE =
  /tax_rate\s*\|\s*default\(\s*(["']?)19(?:[.,]0+)?\1\s*(?:,\s*(?:true|True|false|False)\s*)?\)/g;

/**
 * Fruehere Designer-Vorlagen drucken `tax_rate|default("19")`: ohne Satz
 * im Auftrag (mehrere Saetze, nur `tax_lines`) stuende auf einem
 * Schweizer Bon ein geratener Satz von 19 %. In der Schweiz druckt eine
 * solche Zeile deshalb nur noch, wenn die API den Satz schickt; ist die
 * Zeile Teil eines mehrzeiligen Tags, faellt nur der Rueckfall weg.
 * Andere Laender bleiben unveraendert.
 */
export function withoutGuessedTaxRate(
  source: string,
  country: string | null | undefined,
): string {
  if ((country ?? '').trim().toUpperCase() !== 'CH') return source;
  // `search` beachtet `lastIndex` der globalen Regex nicht (anders als `test`).
  if (source.search(LEGACY_TAX_RATE) < 0) return source;
  const segments = jinjaSegments(source);
  const lines = source.split('\n');
  const starts = lineStarts(lines);
  const out: string[] = [];
  lines.forEach((line, index) => {
    const matches = [...line.matchAll(LEGACY_TAX_RATE)].filter((m) =>
      inJinjaTag(segments, starts[index] + m.index),
    );
    // Nur eine Ausgabezeile fuer sich (keine Anweisung, die einen Block
    // oeffnet oder schliesst) bekommt die Bedingung drumherum.
    const lineEnd = starts[index] + line.length;
    const selfContained =
      atTopLevel(segments, starts[index]) &&
      atTopLevel(segments, lineEnd) &&
      !segments.some(
        (s) => s.kind === 'stmt' && s.start < lineEnd && s.end > starts[index],
      );
    if (matches.length && selfContained) {
      out.push(
        '{% if tax_rate is defined and tax_rate %}',
        line.replace(LEGACY_TAX_RATE, 'tax_rate'),
        '{% endif %}',
      );
    } else {
      out.push(line);
    }
  });
  // Rest (Zeilen in mehrzeiligen Tags): Rueckfall nur entfernen.
  return replaceInJinjaTags(out.join('\n'), (tag) =>
    tag.replace(LEGACY_TAX_RATE, 'tax_rate|default("")'),
  );
}

/** Organisation, fuer die `agentTemplateMap` die Vorlagen ausliefert. */
export interface TemplateOrganization {
  /** Land der Organisation (Schweiz: kein geratener Satz von 19 %). */
  country?: string | null;
  /** Waehrungscode der Organisation (`orgCurrency(org).code`). */
  currency: string;
}

/** Waehrung, in der eigene Vorlagen genau wie bisher hinausgehen. */
const UNPATCHED_CURRENCY = 'EUR';

/**
 * Eigene Vorlage beim Versand an den Agenten. EUR-Organisationen bekommen
 * sie genau wie bisher (nur Zahlart als Anzeigename): Rundung ist dort
 * immer 0, „MwSt“ bleibt, eine MWST-Nummer gibt es nicht, und eine
 * umgeschriebene Vorlage, die im Agenten nicht mehr rendert, darf einen
 * deutschen Verein nicht ohne Beleg lassen (§ 146a Abs. 2 AO).
 *
 * Andere Waehrungen (CHF): alle Korrekturen — Waehrung des Auftrags,
 * Rundungszeile, „MWST“, die MWST-Nummer (Art. 26 MWSTG) nur auf dem
 * Kassenbon, kein geratener Satz von 19 %. Eine Vorlage, die sich nicht
 * sicher anpassen laesst, geht unveraendert raus.
 */
function patchOwnTemplate(
  type: string,
  source: string,
  organization: TemplateOrganization,
): string {
  if (organization.currency.toUpperCase() === UNPATCHED_CURRENCY) {
    return withPaymentLabel(source);
  }
  const country = organization.country;
  try {
    let patched = withRoundingRow(withTaxLabel(withPaymentLabel(source)));
    if (type === RECEIPT_TEMPLATE) patched = withVatNumber(patched);
    patched = withoutGuessedTaxRate(patched, country);
    return withCurrency(patched);
  } catch {
    return source;
  }
}

export const BUILTIN_PRINT_TEMPLATES: Record<string, string> = {
  [ORDER_TICKET_TEMPLATE]: ORDER_TICKET_SOURCE,
  [REFUND_RECEIPT_TEMPLATE]: REFUND_RECEIPT_SOURCE,
  [RECEIPT_TEMPLATE]: RECEIPT_SOURCE,
  [PFAND_RETURN_RECEIPT_TEMPLATE]: PFAND_RETURN_RECEIPT_SOURCE,
  [WAITER_SETTLEMENT_TEMPLATE]: WAITER_SETTLEMENT_SOURCE,
  [HOSPITALITY_RECEIPT_TEMPLATE]: HOSPITALITY_RECEIPT_SOURCE,
  [TOKEN_RECEIPT_TEMPLATE]: TOKEN_RECEIPT_SOURCE,
  [CANCELLATION_TICKET_TEMPLATE]: `{# Zeichen pro Zeile: \`columns\` des Druckers, sonst 42 (80 mm) bzw. 32 (58 mm).
   Keine Zeile darf breiter sein, BIG zaehlt doppelt. #}
{% set cols = columns|default(42 if paper_width|default(80) == 80 else 32, true)|int %}
${CURRENCY_DEFAULT}
{% set sep = "=" * cols %}
{% set box = "#" * cols %}
{% if is_test %}
<<CENTER>><<BOLD>><<BIG>>** TESTMODUS **<</BIG>><</BOLD>><</CENTER>>

{% endif %}
{{ box }}
<<CENTER>><<BOLD>><<BIG>>STORNO<</BIG>><</BOLD>><</CENTER>>
<<CENTER>>Nicht zubereiten<</CENTER>>
{{ box }}

<<CENTER>><<BIG>>#{{ daily_number|default(order_number|default("---")) }}<</BIG>><</CENTER>>
{% if table_number is defined and table_number %}
<<CENTER>><<BOLD>>{{ ("TISCH " ~ table_number)|wordwrap(cols, true, "\\n") }}<</BOLD>><</CENTER>>
{% endif %}
{% if station_name is defined and station_name %}
<<CENTER>>{{ ("Station: " ~ station_name)|wordwrap(cols, true, "\\n") }}<</CENTER>>
{% endif %}
{{ sep }}
<<LEFT>>
{% for item in items|default([]) %}
<<BOLD>><<BIG>>{{ ("-" ~ item.quantity ~ "x " ~ item.name)|wordwrap(cols // 2, true, "\\n") }}<</BIG>><</BOLD>>
{% if item.options is defined and item.options %}
{% for opt in item.options %}
    {{ opt|wordwrap(cols - 4, true, "\\n    ") }}
{% endfor %}
{% endif %}

{% endfor %}
{{ sep }}
{% if reason is defined and reason %}
{{ ("Grund: " ~ reason)|wordwrap(cols, true, "\\n") }}
{% endif %}
{% if created_at is defined and created_at %}
Storniert: {{ created_at|strftime("%d.%m.%Y %H:%M") }}
{% endif %}
<<FEED:3>>
<<CUT>>
`,
};

/**
 * Vorlagen fuer den Drucker-Agenten (`GET /device-api/templates`, Push beim
 * Verbinden und nach dem Speichern): eigene Vorlagen der Organisation als
 * Jinja2-Quelltext (Designer: `generatedTemplate`), Zahlart als
 * Anzeigename, Bons mit TSE-Block; mitgelieferte Vorlagen, wo die
 * Organisation keine eigene hat (aeltere Agenten kennen sie bzw. den
 * TSE-Block noch nicht, z. B. `pfand_return_receipt`). Eigene Vorlagen
 * einer EUR-Organisation gehen genau wie bisher hinaus (`patchOwnTemplate`).
 */
export function agentTemplateMap(
  templates: { type: string; template: unknown }[],
  organization: TemplateOrganization,
): Record<string, string> {
  const templateMap: Record<string, string> = {};
  for (const t of templates) {
    const tpl = t.template as { generatedTemplate?: string } | string | null;
    // Zahlart als Anzeigename („Bar“) statt Rohwert („cash“), auch in
    // Vorlagen aus der Zeit vor `payment_label`; ausser bei EUR Waehrung
    // des Auftrags, Rundungszeile und „MWST“ wie in den mitgelieferten.
    if (typeof tpl === 'string') {
      templateMap[t.type] = patchOwnTemplate(t.type, tpl, organization);
    } else if (tpl && typeof tpl.generatedTemplate === 'string') {
      templateMap[t.type] = patchOwnTemplate(
        t.type,
        tpl.generatedTemplate,
        organization,
      );
    }
    // sonst: Agent nimmt seine eigene Vorlage dieses Typs.
  }
  // Eigene Bons bekommen die TSE-Angaben angehaengt: bei aktiver TSE
  // Pflicht und nicht abwaehlbar (ohne `tse` im Auftrag druckt der Block
  // nichts).
  for (const name of TSE_RECEIPT_TEMPLATES) {
    if (templateMap[name]) templateMap[name] = withTseBlock(templateMap[name]);
  }
  for (const [name, source] of Object.entries(BUILTIN_PRINT_TEMPLATES)) {
    if (!templateMap[name]) templateMap[name] = source;
  }
  return templateMap;
}
