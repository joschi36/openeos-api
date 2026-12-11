# Swiss VAT (MWST) rules for the OpenEOS POS: research report

- **Date of research:** 5 December 2026
- **Scope:** Swiss VAT rules that affect a point-of-sale system used by Swiss clubs (Vereine) and event organisers at festivals, sports events and club events.
- **Status:** This is a research draft. A human Treuhänder or VAT adviser must review it before any VAT logic goes live. It is not legal advice.

## Method and source versions

- **Law:** MWSTG (SR 641.20), consolidated version "Stand am 31. März 2025". The 2025 changes are marked in the text as "in Kraft seit 1. Jan. 2025 (AS 2024 438)". A Fedlex SPARQL query on 5 Dec 2026 found no later consolidation. The March 2025 corrections only change the Italian text.
- **Ordinance:** MWSTV (SR 641.201), versions "Stand am 1. Januar 2025" and "Stand am 1. Januar 2027". The 2027 version is already published. Compared with 2025, its only material change is the e-portal obligation for the SSS/PSS methods, group taxation and deregistration (Art. 123 MWSTV). No rule discussed in this report changes in 2027.
- **Federal Constitution:** BV (SR 101) Art. 130 and Art. 196 Ziff. 14 were used for the rate questions.
- **ESTV practice:** MWST-Infos (MI) and MWST-Branchen-Infos (BI) were read in German from the ESTV MWST-Webpublikationen (`www.gate.estv.admin.ch/mwst-webpublikationen`). The "Publiziert am" date of each section is given where it matters. Several relevant sections were republished in 2025 and 2026.
- **Secondary sources:** These were used only to find primary text, plus the political status of future rate changes (SRF, parliament press releases). Each such point is flagged.
- **Labels:** **[inference]** marks a conclusion I drew rather than read in a source. **[secondary]** marks a point that rests only on a secondary source.

## Summary table

| # | Rule checked | Verdict | POS impact (short) |
|---|---|---|---|
| 1 | Rates 8.1 / 2.6 / 3.8 % since 1.1.2024; 7.7 / 2.5 / 3.7 % in 2018–2023 | **Confirmed** | Rates must be date-dependent (history table). No increase has been enacted. Two proposals are pending and both failed or are unresolved (see §1). The 3.8 % special rate is limited by law to 31.12.2027 at the latest; an extension to 2031 is in final parliamentary stage. |
| 2 | Deposits (Pfand) are outside the consideration (Art. 18 Abs. 2 lit. h) | **Partly** | Not taxable only if shown as a **separate line** and **refunded on return** (MI 04 Ziff. 3.7). Model deposits as a separate non-consideration line with no VAT. **Forfeited deposits: unclear.** The ESTV publishes no rule (open point). |
| 3 | Vouchers and tokens: taxed at sale or at redemption? | **Partly** (the terms differ) | ESTV practice since 17.03.2025 distinguishes two kinds. A **Wertgutschein** (value voucher) is a means of payment: no VAT at sale, VAT at redemption, and no VAT may be shown on the sale. A **Leistungsgutschein** (service voucher for a determinable supply) is a prepayment: VAT at sale, with a correction if not redeemed. Top-ups of cashless cards or wristbands are treated like value vouchers. A drink token valid for drinks at different rates is a **value voucher** (ESTV example). Unredeemed value vouchers: no explicit rule. This came from case law and ESTV practice, not from the 2025 revision of the law. |
| 4 | Tips (Trinkgeld) outside the consideration if voluntary and passed to staff | **Partly** | Tips are taxable if they belong to the business; they are not taxable if the staff are entitled to them. If a tip is put on the bill, five cumulative conditions apply (BI 08 Ziff. 8.3). The ESTV has no specific rule for **card tips**; I apply the same conditions [inference]. A tip must be its own line, with no VAT shown and a payout trail. |
| 5 | On-site 8.1 % vs take-away 2.6 %; Konsumvorrichtungen; alcohol | **Confirmed** (with details) | One fixed rate per product is **not sufficient** for food and non-alcoholic drinks. The rate depends on the sales context (stand or till with or without Konsumvorrichtungen, or a take-away flag). Alcoholic drinks (>0.5 % vol.) are always 8.1 %. Take-away at 2.6 % requires receipts that show it. A shared till must print the article or product group and the rate per line. The ESTV flat-rate split (20/80) is **not available for festivals or tournaments**. |
| 6 | Receipts: Art. 26 content, CHF 400 rule, number format, how tax is shown, non-registered sellers | **Partly** | The CHF 400 rule (Art. 57 MWSTV) only drops the **recipient** details. Everything else still applies. The **rate** must be printed: "inkl. MWST" without a rate is not enough. The tax amount is optional if prices include VAT. Number format is `CHE-123.456.789 MWST` (TVA/IVA allowed, "VAT" not). A **non-registered** organisation must not refer to VAT at all; if it does, it owes the VAT shown (Art. 27). |
| 7 | Thresholds: CHF 100k general; CHF 250k for non-profit, volunteer-run sports or cultural clubs and charitable organisations | **Confirmed** | Turnover counts only non-exempt supplies, excluding VAT. The CHF 250k limit applies since 1.1.2023 (CHF 150k before); the 2025 change was wording only ("gemeinnützige Organisation"). The cumulative ESTV conditions are in §7. Useful: a turnover monitor per legal entity, and per event organising committee. |
| 8 | Exemptions (Art. 21 Abs. 2) and "0 %" | **Confirmed** (with details) | **There is no 0 % rate.** Use separate tax categories: taxable (8.1/2.6/3.8), "von der Steuer ausgenommen" (Art. 21, no input tax), "von der Steuer befreit" (Art. 23, mainly exports) and "Nicht-Entgelt" (Art. 18 Abs. 2). **Never print a VAT rate on exempt lines.** Doing so counts as opting to tax the supply, and for clubs using PSS the tax shown is then owed. |
| 9 | SSS/PSS: receipts still show statutory rates | **Confirmed**, with a correction | Receipts show 8.1/2.6/3.8, never the SSS or PSS rate. **Correction:** Vereine and organisers of non-recurring cultural or sports events are eligible for **PSS**, and for that reason are **excluded from SSS** (Art. 77 Abs. 2 lit. a MWSTV). Reports need gross turnover incl. VAT per approved SSS/PSS activity rate. |
| 10 | 5-Rappen rounding of the total; rounding of the tax amount | **Unclear** | No ESTV rule was found. VAT is due on the consideration actually received (Art. 24 Abs. 1), so rounding changes the consideration [inference]. Allocation across rates is not regulated (open point). An ESTV invoice example computes VAT per rate on the rate subtotal (not per line) and rounds it, apparently to 0.05. |

---

## 1. Current rates, history and future changes

**Verdict: Confirmed.** No future change is enacted as of 5 Dec 2026. Two items are pending (details below).

**The rule:**
- Art. 25 Abs. 1 MWSTG: "Die Steuer beträgt 8,1 Prozent (Normalsatz)".
- Art. 25 Abs. 2: "Der reduzierte Steuersatz von 2,6 Prozent".
- Art. 25 Abs. 4: "Die Steuer auf Beherbergungsleistungen beträgt 3,8 Prozent (Sondersatz)".
- All three were set by the "V vom 9. Dez. 2022 über die Anhebung der Mehrwertsteuersätze zur Zusatzfinanzierung der AHV", in force since 1.1.2024 (AS 2022 863).
- From 1.1.2018 to 31.12.2023 the rates were 7.7 % / 2.5 % / 3.7 % (MWSTG consolidated versions Stand 1.1.2022 and 1.1.2023; rail-infrastructure ordinance of 8 Nov 2017, AS 2017 6305).

**Validity limits written into current law:**
- **Special rate 3.8 %:** under Art. 25 Abs. 4 it applies "bis längstens zum 31. Dezember 2027".
  - The Federal Assembly has handled an extension. The National Council's version runs to **31.12.2031**. The Council of States accepted it on 29.09.2026, and the bill was then "bereit für die Schlussabstimmungen". **[secondary: parlament.ch news]** I did not verify the final vote or publication in the AS.
  - This matters to the POS only if an organiser sells accommodation.
- **0.1 percentage-point rail component (FABI):** BV Art. 196 Ziff. 14 Abs. 4 says the increase applies "ab 1. Januar 2018 ... bis längstens 31. Dezember 2030". BV Art. 130 Abs. 3bis states the same 0.1 pp without a date. How these two interact after 2030 is a constitutional question I did not resolve (open point). It does not affect 2026–2030.
- **The federal power to levy VAT** is limited to the end of 2035 (BV Art. 196 Ziff. 14 Abs. 1). This is routinely renewed and is noted for completeness.

**Announced or pending changes, none enacted:**
- **13th AHV pension:** a VAT increase (standard rate +0.4 pp to 8.5 %, special rate +0.2 pp to 4.0 %, reduced rate unchanged) was **rejected** in the popular vote of 29 Nov 2026 (55.2 % no; 24 of 26 cantons no). **[secondary: SRF]** The admin.ch page did not show the result in text form.
- **Army and security financing:**
  - The Federal Council's message of 12 Aug 2026 proposes a temporary increase: standard rate +0.5 pp and special rate +0.3 pp, from 2028, for 12 years; reduced rate unchanged (admin.ch press release of 24.06.2026).
  - The Council of States' committees prefer +0.2 pp on the standard rate.
  - In Dec 2026 the bill is in the difference procedure between the chambers. It needs a mandatory popular vote, which committee reports place in 2028. **[secondary: parlament.ch, SRF]**

**What the POS must do:**
- Store rates as a **date-effective table** (valid_from / valid_to) keyed by rate type: standard, reduced, accommodation. Never hard-code them.
- Choose the rate by the date of supply or receipt. Supplies spanning a rate change follow Art. 115 MWSTG (transitional rules); this is rarely relevant for POS.
- Plan for a possible change on **1.1.2028** at the earliest. Nothing is certain.

## 2. Deposits (Pfand) on cups, bottles and containers

**Verdict: Partly.** The basic rule is confirmed. Its conditions are ESTV practice. The treatment of forfeited deposits is **unclear**.

**The rule:**
- Art. 18 Abs. 2 lit. h MWSTG lists "Pfandgelder, namentlich auf Umschliessungen und Gebinden" as funds that are not consideration ("mangels Leistung ... nicht als Entgelt").
- MI 04 Ziff. 3.7 (published 24.08.2015) sets two conditions. Deposits on packaging and containers "im Zirkulationsverkehr" are not subject to VAT "sofern
  - das Pfandgeld separat in Rechnung gestellt wird (z.B. separate Position Pfandgeld ...); und
  - das Pfandgeld bei Rückgabe der Umschliessung oder des Gebindes zurückvergütet wird."
- Whether refunds are settled at each return or periodically "ist ... nicht von Belang".
- MI 07 Ziff. 1.2 confirms that both collecting and refunding a deposit are outside the tax base.
- In the VAT return, Art. 18 Abs. 2 lit. d–l items go in **Ziff. 910**, not in Ziff. 200 (MI 15 Ziff. 1.5).

**Forfeited (unreturned) deposits:**
- No ESTV statement was found in MI 04, MI 07, BI 06 Detailhandel or BI 08 Gastgewerbe, and secondary searches found nothing either.
- Two readings are arguable **[inference]**:
  - The deposit stays a non-consideration item, because the condition is that it *is refunded if* the container is returned.
  - When the container is definitively not returned, the kept amount becomes consideration for a supply of the cup or bottle, taxable at the rate of that supply. For a branded reusable festival cup this would probably be 8.1 % [inference].
- Also not settled: whether a reusable festival cup counts as an "Umschliessung/Gebinde im Zirkulationsverkehr". ESTV examples are bottles, crates, pallet boxes and gas bottles. I think a reusable cup is very likely covered [inference].
- If the deposit is **not shown separately**, the first condition fails and the amount is part of the price. It is then taxable at the rate of the drink [inference from the conditions].

**What the POS must do:**
- Model the deposit as its own line type, "Pfand" (tax category: non-consideration, no VAT, no rate printed), and the refund as a negative "Pfand-Rückgabe" line.
- Never fold the deposit into the product price.
- Report deposits collected, deposits refunded and the net balance per event, so the accountant can decide how to treat the forfeited balance.
- Do not auto-book forfeited deposits as taxable revenue until a Treuhänder decides.

## 3. Vouchers and tokens (Wertmarken, Getränkebons, festival tokens, cashless top-ups)

**Verdict: Partly.** The question's split into "multi-purpose" and "single-purpose" corresponds to the Swiss split into **Wertgutschein** and **Leistungsgutschein**. Swiss practice does not use the EU terms.

**The rule.** All quotes are from MI 04 Ziff. 2.7.6.1–2.7.6.4, published 17.03.2025, marked "Erstmalige Praxisfestlegung infolge eines Gerichtsurteils ohne bestehende Praxis der ESTV".

- **Wertgutschein (value voucher):** "Ein Wertgutschein liegt vor, wenn auf dem Gutschein ein Wert (z. B. CHF 100) und keine bestimmte oder bestimmbare Leistung genannt ist."
  - "Wertgutscheine sind steuerlich wie Zahlungsmittel zu behandeln. Bei deren Verkauf wird keine Leistung erbracht und auch kein Entgelt vereinnahmt. Die Steuer ist erst im Zeitpunkt der Einlösung des Wertgutscheines abzurechnen und zu entrichten. **Auf dem Wertgutschein darf keine Steuer ausgewiesen werden.**"
- **Leistungsgutschein (service voucher):** this applies if a "bestimmte oder bestimmbare Leistung" is named and the customer can choose only *when* to redeem, not *for what*.
  - A supply counts as determinable if, at the time of sale, the seller can determine "wo (Leistungsort) und in welcher Höhe die Steuer geschuldet" is.
  - The purchase price is a prepayment under Art. 40 Abs. 1 lit. c MWSTG, so tax is due in the period of sale.
  - "Wird ein Leistungsgutschein nicht eingelöst oder ist die Leistung zivilrechtlich verjährt, besteht eine Korrekturmöglichkeit nach Artikel 41 Absatz 1 MWSTG (Entgeltsminderung)."
  - If the voucher or the applicable terms (AGB) allow other supplies as well, it is a Wertgutschein.
- **ESTV Example 4 (decisive for drink tokens):**
  - A card for 10 take-away lunches without drinks is a Leistungsgutschein, taxed at 2.6 % at sale.
  - "Berechtigt der Gutschein dagegen auch zum Bezug von Getränken und verkauft das Restaurant auch alkoholische Getränke, liegt ein Wertgutschein vor, da der Steuersatz im Zeitpunkt des Verkaufs des Gutscheines noch nicht bestimmbar ist."
  - Example 2 shows that a Leistungsgutschein can cover supplies at several rates, as long as they are all determinable.
- **Cashless cards and wristbands:** BI 06 Ziff. 1.13.2 (17.03.2025) says topping up cards or keys is treated like selling value vouchers: no supply. Tax is due on debiting, at the rate of the item bought. "Dabei ist unerheblich, ob der Leistungserbringer ... zugleich der Herausgeber ... der Karten / Schlüssel ist oder nicht."
- **No VAT on the sale receipt:** BI 06 Ziff. 1.13.3 says receipts for selling value vouchers or for top-ups "dürfen keine Steuer ausweisen", otherwise Art. 27 applies and the tax shown is owed.
- **Where the rule comes from:** this is ESTV practice following a court decision. Secondary sources name BVGer A-2587/2020 [secondary]. It is **not** part of the MWSTG/MWSTV revision of 1.1.2025; neither text mentions vouchers.
- **Temporal effect (MI 20 Ziff. 2.3.2):**
  - If the practice favours the taxpayer, it applies retroactively to periods not yet final.
  - If it disadvantages the taxpayer, it applies from the next half-year after publication, i.e. from **1.7.2025**.

**Applied to festival and club tokens [inference, based on the examples above]:**
- **Value vouchers:**
  - Generic tokens or "Wertmarken" usable for food, drinks or merchandise.
  - Drink tokens valid for any drink where both alcoholic and non-alcoholic drinks are sold. Non-alcoholic drinks can be 2.6 % at take-away stands, so the rate is not determinable.
- **Possibly service vouchers:**
  - A token for exactly one product, e.g. "1 Bier 3 dl", or one valid only for alcoholic drinks, which are always 8.1 %.
  - A token valid only for drinks served in a single on-site area where everything is 8.1 %.
  - In these cases rate and place are determinable at sale. The ESTV has not ruled on this exact case.
- **Multi-operator festivals:** if the organiser sells the token and separate clubs redeem it, the redeeming operator taxes the redemption (by analogy with BI 06 Ziff. 1.13.2). The settlement between organiser and clubs is then a payment flow. The legal set-up should be checked by a Treuhänder.
- **Unredeemed value vouchers:** no ESTV text addresses this. The sale is a non-consideration item and tax arises only on redemption, so a token that is never redeemed would not be taxed [inference]. This should be confirmed (open point).

**What the POS must do:**
- Support two voucher types per voucher product:
  - `value` (default for tokens and top-ups): sale has no VAT and no rate on the receipt; it is a liability movement. Redemption works as a payment method; VAT is computed on the items bought, at their rates.
  - `service`: VAT at sale at the configured rate(s); the redemption line has no VAT; a write-off or correction is supported when expired.
- Make `value` the default, and require an explicit configuration with a warning before `service` is used.
- Report outstanding tokens (sold minus redeemed) per event.

## 4. Tips (Trinkgeld)

**Verdict: Partly.** The rule is confirmed. Card tips are not addressed specifically.

**The rule:**
- MI 07 Ziff. 1.1 lists under the tax base "Trinkgelder, sofern sie dem Leistungserbringer und nicht dem Personal zustehen".
- BI 08 Ziff. 8.3 (23.02.2016): "Freiwillige Trinkgelder gehören zum steuerbaren Entgelt, wenn sie dem Gastwirt als Arbeitgeber abgeliefert werden müssen."
- When a tip is added to the bill (hotel guest-check practice), it is not consideration only if **all** of these hold:
  1. the full amount is paid out to the staff;
  2. the payout can be documented;
  3. the tip is not booked through profit and loss ("nicht erfolgswirksam verbucht");
  4. the tip is shown separately on the bill;
  5. no tax is shown on the tip.

**Card tips:**
- No ESTV text addresses tips added at a card terminal. Such a tip passes through the business's account, which is the same situation as the guest-check case, so the five conditions above should be applied [inference].
- At volunteer-run club events, tips often go to the club treasury rather than to individuals. They then belong to the business and are taxable consideration (MI 07 Ziff. 1.1).
- The rate is presumably the rate of the underlying supply, usually 8.1 % for on-site service [inference; no source].

**What the POS must do:**
- Record tips as a separate line or payment component, never mixed into product lines.
- Never print VAT on the tip line.
- Store who is entitled to tips (staff vs organisation) as a per-event or per-organisation setting:
  - If staff: exclude tips from taxable turnover and produce a tip payout report.
  - If the organisation: include tips in taxable turnover (rate to be confirmed, see open points).

## 5. Food and drink: on-site vs take-away, Konsumvorrichtungen, alcohol

**Verdict: Confirmed**, with details that matter for festivals.

**The rule:**
- **Art. 25 Abs. 3 MWSTG:**
  - Food supplied as part of hospitality services ("gastgewerbliche Leistungen") is taxed at the standard rate. Food counts as hospitality if the seller prepares or serves it at the customer's place, "oder wenn sie für deren Konsum an Ort und Stelle besondere Vorrichtungen bereithält".
  - Take-away or delivered food, "mit Ausnahme alkoholischer Getränke", gets the reduced rate "sofern geeignete organisatorische Massnahmen zur Abgrenzung ... getroffen worden sind; andernfalls gilt der Normalsatz".
- **Art. 54 MWSTV (Konsumvorrichtungen):**
  - These are "namentlich Tische, Stehtische, Theken und andere für den Konsum zur Verfügung stehende Abstellflächen".
  - It is irrelevant who owns them, whether the customer actually uses them, and whether there are enough for everyone.
  - Not Konsumvorrichtungen: "blosse Sitzgelegenheiten ohne dazugehörige Tische, die in erster Linie als Ausruhmöglichkeit dienen".
- **ESTV practice:** BI 08 Ziff. 1.2.1 (republished 10.11.2025), MI 07 Ziff. 4.2.1 (10.11.2025), BI 24 Ziff. 10.1/10.2 and BI 23 Ziff. 10.4.1/10.4.2.
  - A single standing table is enough.
  - Spectator seats in stadiums, concerts, theatres or circuses are **not** Konsumvorrichtungen, nor are counters or shelves used only for handing out goods at stands.
  - "Festhallen, Plätze unter freiem Himmel, Buvetten bei einer Veranstaltung (auch bei Selbstbedienung)" count as restaurants (BI 24 Ziff. 10.1).
  - A stand without its own Konsumvorrichtungen, run by an operator who also runs a restaurant area, may sell food at 2.6 % only if it is organisationally separate, e.g. with **separate tills** (BI 23 Ziff. 10.4.2).
  - Benches with tables next to a food stand count as Konsumvorrichtungen even if the event organiser provides them, because ownership is irrelevant [application of Art. 54 Abs. 1 lit. a].
- **Organisational measures (Art. 56 MWSTV; BI 08 Ziff. 1.3.2):**
  - Receipts must clearly show take-away.
  - A single till used for both kinds of sale "muss ... entsprechend programmiert sein" and must print "Artikel oder mindestens Warengruppe ... sowie deren Preise; und den für jeden Artikel beziehungsweise jede Artikelgruppe massgebenden Steuersatz". Rate codes with a legend are allowed.
  - Without these measures, everything is taxed at the standard rate.
- **ESTV flat-rate split (Pauschalregelung)** (BI 08 Ziff. 1.3.4; BI 24 Ziff. 10.2):
  - This is optional and limited to at most **20 seats or standing places**.
  - For "Anlässe" with a fixed programme and breaks (concerts, theatre, football or ice hockey matches): alcohol, tobacco and non-food are taxed at their own rates, computed from purchase cost with a mark-up. The remaining turnover is split 20 % standard rate and 80 % reduced rate.
  - "Anlässe, bei denen sich die Besucher über eine längere Dauer ... verpflegen können (z.B. **Sportturniere, Film- oder Musikfestivals**), können die Pauschalregelung **nicht** anwenden."
- **Alcohol:**
  - Alcoholic drinks are excluded from the reduced rate in every case (Art. 25 Abs. 2 lit. a Ziff. 2 and Abs. 3), so they are **always 8.1 %**.
  - BI 23 Ziff. 10.4.1 sets the threshold at "mehr als 0,5 Volumenprozenten". Alcohol-free beer at ≤0.5 % vol. is therefore food and can be 2.6 % for take-away.
  - Tobacco and non-food items are also always 8.1 %.
- **Bundles:** mixed bundles can be taxed at the dominant rate only if that supply makes up ≥70 % of the total price (Art. 19 Abs. 2 MWSTG). Otherwise the bundle must be split by rate.

**What the POS must do:**
- A single static rate per product works only for alcohol, tobacco, non-food and similar items. Food and non-alcoholic drinks need a **rate class** ("Lebensmittel") that resolves to 8.1 % or 2.6 % from the context:
  - the stand or till configuration: on-site with Konsumvorrichtungen, or take-away only, i.e. a separate stand or till without facilities;
  - and/or a per-order or per-line take-away flag.
- The default must be **8.1 % (on-site)**. 2.6 % may apply only when the stand is configured as take-away or the receipt shows take-away.
- Receipts must print each article or product group with its price and rate, or a rate code with a legend.
- Product attributes needed: `alcoholic` (>0.5 % vol.), `food`, `tobacco/non-food`.

## 6. Receipt requirements (Art. 26 / Art. 27 MWSTG, Art. 57 MWSTV)

**Verdict: Partly.** The CHF 400 rule is narrower than is often assumed.

**Required content (Art. 26 Abs. 2 MWSTG):**
- The invoice must clearly identify the supplier, the recipient and the type of supply, and "in der Regel" contain:
  - a. the supplier's name and place, a note that it is registered, and its registration number;
  - b. the recipient's name and place;
  - c. the date or period of supply, if different from the invoice date;
  - d. the type, object and extent of the supply;
  - e. the consideration;
  - f. "den anwendbaren Steuersatz und den vom Entgelt geschuldeten Steuerbetrag; **schliesst das Entgelt die Steuer ein, so genügt die Angabe des anwendbaren Steuersatzes**."
- A receipt or Kassenzettel is an invoice in this sense (Art. 3 lit. k MWSTG; MI 16 Ziff. 2.1). A card-payment debit slip is not.
- An invoice is required only "auf Verlangen" (Art. 26 Abs. 1).
- Evidence is assessed freely (Art. 81 Abs. 3 MWSTG). Formal defects are therefore not automatically fatal to the customer's input-tax deduction, but the POS should comply fully.

**Simplified receipt (Art. 26 Abs. 3 MWSTG, Art. 57 MWSTV):**
- "Kassenzettel für Beträge **bis 400 Franken** müssen keine Angaben über den Leistungsempfänger ... enthalten."
- MI 16 Ziff. 2.3 adds that the limit is "inklusive Steuer".
- Such receipts do not support a refund under the foreign-business refund procedure (Vergütungsverfahren).
- The rule removes **only the recipient** details. Supplier, number, date, items, price and rate remain required.
- Above CHF 400, the POS must be able to add the customer's name and place.

**Number format:**
- "Die MWST-Nummer setzt sich zusammen aus der UID mit dem Zusatz «MWST» ... Format **CHE-123.456.789 MWST**."
- "Der Zusatz kann auch in italienischer (IVA) oder französischer Sprache (TVA) erfasst werden. Die englische Abkürzung (VAT) ist hingegen nicht erlaubt." (ESTV page "Unternehmens-Identifikationsnummer (UID)").
- Customers can still deduct input tax if the number is written differently.

**How to show the tax:**
- At minimum, the **rate** per line or rate group (e.g. "inkl. 8,1 % MWST"). ESTV receipt examples in BI 08 Ziff. 12 do exactly this.
- "inkl. MWST" without a rate does **not** meet Art. 26 Abs. 2 lit. f [reading of the text].
- Showing the tax amount is optional for prices that include VAT, but common.
- Where several rates apply, the lines must be shown separately by rate (MI 16 Ziff. 2.3). The ESTV recommends grouping by rate or marking each line with its rate (MI 16 Ziff. 2.4.2).

**Non-registered organisations (Art. 27 Abs. 1):**
- "Wer nicht im Register der steuerpflichtigen Personen eingetragen ist ... **darf in Rechnungen nicht auf die Steuer hinweisen**."
- This covers any reference to VAT: a rate, an amount or "inkl. MWST" [reading of "nicht auf die Steuer hinweisen"].
- **Consequence (Art. 27 Abs. 2):** whoever shows tax without being entitled, or shows too much tax, owes the tax shown, unless:
  - the invoice is corrected under Abs. 4 (a document that refers to the original invoice and cancels it), or
  - they credibly show that the Confederation suffered no tax loss, e.g. because the recipient made no input-tax deduction.
- The same consequence applies to registered sellers who print VAT on non-consideration items (MI 07 Ziff. 1.2, last paragraph) or on value-voucher sales.

**2025 revision:** Art. 26, Art. 27 and Art. 57 MWSTV were not changed. Their latest amendments took effect in 2011 (UID number in Art. 26 Abs. 2 lit. a), 2018 (Art. 27) and 2010 (Art. 57 MWSTV, original text).

**What the POS must do:**
- Treat "VAT-registered" as an organisation flag (with validity dates). If it is false, print **no** rate, amount, "MWST" or number on receipts.
- If it is true, print:
  - name or trade name and place;
  - `CHE-xxx.xxx.xxx MWST` (validate the format; TVA/IVA allowed);
  - date;
  - items or product groups with prices;
  - rate per line or group, or codes with a legend;
  - optionally the VAT amount per rate;
  - recipient name and place when the total is over CHF 400 or on request.

## 7. Registration thresholds

**Verdict: Confirmed.**

**The rule:**
- **General threshold (Art. 10 Abs. 2 lit. a MWSTG):** exemption from tax liability applies if turnover in Switzerland and abroad stays below **CHF 100,000** per year "aus Leistungen ..., die nicht nach Artikel 21 Absatz 2 von der Steuer ausgenommen sind".
- **Clubs and charities (lit. c):** the limit is **CHF 250,000** "als nicht gewinnstrebiger, ehrenamtlich geführter Sport- oder Kulturverein oder als gemeinnützige Organisation".
- **Calculation (Art. 10 Abs. 2bis):** turnover is computed on agreed consideration excluding VAT.
- **History:**
  - The CHF 250k limit applies since **1.1.2023**; it was CHF 150k before (MWSTG consolidated versions 2022 and 2023).
  - The 1.1.2025 revision only changed "gemeinnützige Institution" to "gemeinnützige Organisation", tied to the definition in Art. 3 lit. j: an organisation that meets the conditions of Art. 56 lit. g DBG for exemption from direct federal tax.
- **ESTV conditions for a "non-profit, volunteer-run" club** (cumulative; BI 24 Ziff. 2.1, BI 23 Ziff. 2.2):
  1. The legal form is a Verein under Art. 60 ff. ZGB. A company limited by shares (AG), cooperative and similar forms do not qualify.
  2. The board is neither employed nor paid; reimbursing expenses is allowed.
  3. The club does not systematically seek profit; any profit funds club activities and the statutes do not allow distribution.
- **Organising committees** (e.g. a simple partnership set up for one event) are assessed separately, per event, and the CHF 250k limit also applies to them (BI 23 Ziff. 2.3.1; BI 24 Ziff. 2.2.1).
  - Revenue of member clubs counts for the committee unless each club visibly acts as supplier (documents, price lists) and books the revenue itself (Jodlerfest example).
- **What counts toward the threshold** (BI 24 Ziff. 2.4):
  - Counted: taxable and zero-rated (exported) supplies.
  - Not counted: exempt supplies (Art. 21), subsidies and donations.
- **Start of liability:**
  - Liability starts when the threshold is reached in the past business year, or when it is foreseeable within 12 months of starting or expanding (Art. 14 Abs. 3 MWSTG).
  - Under Art. 9 MWSTV the forecast is re-assessed after 3 months at the latest. Registration then applies either from the start of activity or from the re-assessment.
  - Voluntary registration is possible (Art. 11).

**What the POS must do:**
- Optionally provide a turnover monitor per legal entity: taxable plus zero-rated turnover excluding VAT, excluding exempt sales, donations and deposits. Warn as it approaches CHF 100k or 250k.
- Assign each event to the legal entity that acts as supplier towards customers: club or organising committee.

## 8. Exemptions relevant to club events and "0 %"

**Verdict: Confirmed**, with details.

**Relevant exempt supplies (Art. 21 Abs. 2 MWSTG):**
- **Ziff. 13 – membership fees:**
  - These are supplies by non-profit bodies with an ideal purpose (sporting, cultural and others) to members "gegen einen statutarisch festgesetzten Beitrag".
  - The ESTV changed its practice on 26.05.2026 (MI 04 Ziff. 6.14.1–6.14.3). Active-member fees are exempt if they are fixed in the statutes, the club is non-profit with a listed purpose, and members pay them mainly to receive services.
  - If the fees mainly support the club's general purpose, they are **non-consideration**.
  - Either way, no VAT. Opting to tax them is possible.
  - Passive-member and patron (Gönner) contributions are donations (Art. 3 lit. i Ziff. 2). One-off admission fees fixed in the statutes are treated like membership fees. Day memberships are taxable at 8.1 % (BI 24 Ziff. 12.1).
- **Ziff. 14 / 14bis – culture:**
  - Ziff. 14: cultural services provided directly to the public, e.g. concerts, theatre and film.
  - Ziff. 14bis (new since 1.1.2025): fees for taking part in cultural events, such as registration fees or Festkarten, including the ancillary supplies they cover (BI 23 Ziff. 7.7; MI 04 Ziff. 6.15).
  - Food sold at cultural events is **not** exempt.
- **Ziff. 15 – sport:** "für sportliche Anlässe verlangte Entgelte einschliesslich ... Startgelder samt den darin eingeschlossenen Nebenleistungen".
  - Taxable, for example: ice rinks, ski passes and green fees (MI 04 Ziff. 6.16).
- **Ziff. 17 – bazaars, flea markets, tombolas and similar events:**
  - This applies to events by bodies active in non-profit sport or culture (and the other listed areas) "sofern die Veranstaltungen dazu bestimmt sind, diesen Einrichtungen eine finanzielle Unterstützung zu verschaffen, und ausschliesslich zu ihrem Nutzen durchgeführt werden".
  - ESTV practice (MI 04 Ziff. 6.18; BI 24 Ziff. 12.6):
    - The event must be occasional, at most **6 times a year**.
    - The organisation must clearly appear as organiser in its own name.
    - **All** revenue at such an event is exempt, including incidental drink sales and gala dinners.
    - Grümpelturniere (amateur fun tournaments) do **not** qualify.
- **Effect of exemption:** no input-tax deduction (Art. 29 Abs. 1; MI 04 Ziff. 6.1).
- **Option:** an exempt supply can be taxed voluntarily "durch offenen Ausweis der Steuer oder durch Deklaration" (Art. 22 Abs. 1).
  - Opted cultural and sports supplies (Ziff. 14–16) are then taxed at the **reduced rate of 2.6 %** (Art. 25 Abs. 2 lit. c).
  - Taxpayers using **PSS or SSS** cannot opt for most of these exemptions. If they still show tax, "so ist die ausgewiesene Steuer ... der ESTV abzuliefern" (Art. 97 Abs. 3 and Art. 77 Abs. 3 MWSTV).

**Is there a 0 % rate? No.**
- Art. 25 has only 8.1 %, 2.6 % and 3.8 %.
- Swiss law distinguishes:
  - "von der Steuer **ausgenommen**" (Art. 21): not taxable and no input-tax deduction. This covers most club-event cases.
  - "von der Steuer **befreit**" (Art. 23): no tax, but input tax deductible. This covers mainly exports and international transport, rarely relevant here.
  - "**Nicht-Entgelte**" (Art. 18 Abs. 2): donations, deposits, subsidies; value-voucher sales by ESTV practice.
- In the VAT return:
  - exempt sales go in Ziff. 200 and are deducted again in **Ziff. 230**;
  - opted sales go in Ziff. 205;
  - non-consideration items go in Ziff. 900/910 (MI 15 Ziff. 1.3/1.5).

**What the POS must do:**
- Use tax categories, not "0 %":
  - `standard`, `reduced`, `accommodation` (taxable);
  - `exempt_art21` (with a sub-reason: Ziff. 13 / 14 / 14bis / 15 / 17);
  - `zero_rated_art23` (probably unused);
  - `non_consideration` (Pfand, donation, value-voucher sale, staff tip).
- On receipts, label exempt lines e.g. "von der MWST ausgenommen" or with a code and legend, and **print no rate or VAT amount**.
- Printing "8,1 %" or even "0 % MWST" next to an entry ticket should be avoided:
  - A real rate counts as opting to tax (and is owed by PSS users).
  - "0 %" has no legal basis and may confuse [inference].
- Provide an **event-level flag "Art. 21 Abs. 2 Ziff. 17 event"**, which makes all sales at that event exempt. Count such events per year, to a maximum of 6.

## 9. Net tax rate methods (Saldosteuersatz SSS / Pauschalsteuersatz PSS)

**Verdict: Confirmed** (statutory rates on receipts), with a correction on SSS for clubs.

**The rule:**
- **Receipts use statutory rates:**
  - MI 12 Ziff. 1.2 (SSS, 31.03.2025): "In den Rechnungen an die Kunden sind aber nicht die von der ESTV bewilligten SSS, sondern die geltenden gesetzlichen Steuersätze anzugeben".
  - MI 13 Ziff. 1.2 (PSS, 12.05.2026) has the identical wording.
- **How the tax is computed:** gross turnover including VAT multiplied by the approved rate (Art. 37 Abs. 2 MWSTG; Art. 99 Abs. 1 MWSTV).
- **Showing too high a rate:** an SSS/PSS taxpayer that shows too high a rate owes the difference too (Art. 96 MWSTV; MI 12 Ziff. 12.2). Example: showing 8.1 % instead of 2.6 % on food.
- **Who may use PSS (Art. 37 Abs. 5 MWSTG; Art. 97 Abs. 1 lit. n–p MWSTV):**
  - "Veranstalter ... von nicht wiederkehrenden Anlässen in den Bereichen Kultur und Sport", **Vereine** (Art. 60–79 ZGB) and Stiftungen.
  - There are no amount limits.
- **Correction to the question:** under Art. 77 Abs. 2 lit. a MWSTV, the SSS method "kann nicht gewählt werden von steuerpflichtigen Personen, die nach Artikel 37 Absatz 5 MWSTG nach der Pauschalsteuersatzmethode abrechnen können".
  - So a **Verein uses either the effective method or PSS, not SSS** (MI 12 Ziff. 1.3 confirms this).
  - A GmbH or AG running recurring festivals could use SSS: turnover limit CHF 5.024 million including VAT and tax limit CHF 108,000.
- **2025 changes (MWSTV, AS 2024 485):**
  - PSS lock-in shortened to one tax period (previously 3 periods, and 10 years before returning).
  - Each activity must be taxed at its PSS rate "ungeachtet der Höhe des damit erzielten Umsatzes" (Art. 99 Abs. 3).
  - SSS: approval only for activities above 10 % of turnover (Art. 86).
  - From 1.1.2027 the e-portal is mandatory.
  - None of these changes affects receipts.

**What the POS must do:**
- Receipts look the same under SSS or PSS: statutory rates and the same rate logic as §5.
  - The food on-site/take-away split still matters, because showing too high a rate costs money and the ESTV may approve different SSS/PSS rates per activity.
- Store the organisation's settlement method (effective / SSS / PSS) and the approved rates per activity, with validity dates.
- Reports must give **gross turnover including VAT per approved activity rate** (Art. 84 Abs. 3 MWSTV requires separate booking per rate; Art. 100 applies this to PSS), plus:
  - exempt turnover;
  - non-consideration flows (donations, deposits);
  - optionally the computed tax (gross × SSS/PSS).
- Under effective settlement: turnover and VAT per statutory rate.

## 10. Rounding

**Verdict: Unclear.** No ESTV rule was found.

**Findings:**
- No rounding rule was found in the MWSTG, the MWSTV, MI 07, 12, 13, 15, 16 or 19, or BI 06 and 08. A web search also found no ESTV rounding rule.
- **The tax base is what is actually received:** Art. 24 Abs. 1 MWSTG says "Die Steuer wird vom tatsächlich empfangenen Entgelt berechnet."
  - Rounding a cash total down to 5 Rappen is therefore a reduction of the consideration, and rounding up an increase [inference from Art. 24 Abs. 1; price reductions under Art. 41 Abs. 1].
  - Under SSS/PSS this happens automatically if reports use amounts actually received.
- **Which rate a rounding difference belongs to:** not regulated. Options:
  - allocate in proportion to the gross amount per rate (most defensible) [inference];
  - allocate to the line with the largest amount;
  - a cautious approach (rounding up to the highest rate, rounding down to the lowest).
  - Amounts are at most CHF 0.02 per receipt.
- **Cash differences:** shortfalls from theft, change errors or counting errors may **not** be deducted from taxable turnover. Surpluses are not additional turnover unless they are clearly unrecorded sales (BI 06 Ziff. 3.5).
- **Rounding the tax amount:**
  - Art. 26 Abs. 2 lit. f does not say whether to compute VAT per line or per receipt.
  - The ESTV multi-rate invoice example (MI 16 Ziff. 2.4.2) computes VAT **once per rate on the rate subtotal**: "2,6 % von 323.05 = 8.40; 8,1 % von 997.80 = 80.80". The 80.80 suggests rounding to 0.05 (exact value 80.82). This is an example, not a rule.
  - The ESTV states the multipliers for VAT included in a gross amount as **7.4931 %** (8.1 %) and **2.5341 %** (2.6 %) (MI 12 Ziff. 12.2).

**What the POS must do (recommendation, to be confirmed):**
- Prices include VAT. Compute VAT per receipt per rate from the gross subtotal (gross × rate / (100 + rate)), rounded to 0.01. Print it per rate.
- Store the rounding difference as its own receipt component ("Rundungsdifferenz") with its allocation, so that reports reconcile and the Treuhänder can choose the treatment.

---

## Open points for a human Treuhänder

1. **Forfeited deposits:** are unreturned deposits on reusable festival cups or bottles still non-consideration, or a taxable supply of the container, and at which rate? Does a reusable event cup count as an "Umschliessung/Gebinde im Zirkulationsverkehr"? No ESTV text was found.
2. **Unredeemed value vouchers, tokens and cashless balances:** is there any VAT consequence when they expire? The ESTV only states the correction rule for unredeemed **service** vouchers.
3. **Token classification:** is a drink-only token at an event where all drinks are served on-site at 8.1 % a Leistungsgutschein, with tax at sale? Or should all tokens be treated as Wertgutscheine? For multi-club festivals, check the organiser–club settlement: who taxes at redemption, and which documents are needed.
4. **Card tips:** does the ESTV accept the five hotel guest-check conditions (BI 08 Ziff. 8.3) for tips added at a card terminal? If tips go to the club treasury, which rate applies?
5. **Ziff. 17 events (Art. 21 Abs. 2 Ziff. 17):** does a typical Vereinsfest, Turnfest or club festival with a food and drink area qualify as a bazaar-type fundraising event (all revenue exempt, at most 6 a year)? ESTV examples cover galas, tombolas and bazaars, and exclude Grümpelturniere.
6. **Konsumvorrichtungen on shared festival grounds:** do tables or benches provided by the organiser count against every stand "nearby", and what distance or area test applies? Art. 54 MWSTV makes ownership irrelevant but gives no distance test.
7. **Rounding:** how to allocate 5-Rappen rounding across rates; whether VAT computed per receipt per rate is acceptable to the ESTV (very likely).
8. **Accommodation special rate:** confirm the final vote and entry into force of the extension to 31.12.2031 (only if accommodation is sold).
9. **FABI 0.1 pp after 2030:** how BV Art. 196 Ziff. 14 Abs. 4 ("bis längstens 31. Dezember 2030") interacts with BV Art. 130 Abs. 3bis. This is a long-term rate-table question.
10. **Pending rate changes:** monitor the army and security VAT bill (26.051; possibly from 2028, subject to a mandatory referendum) and any new AHV financing proposal after the 29.11.2026 rejection.
11. **Non-consideration items in reports:** where a registered club should declare value-voucher sales (they are not listed in Art. 18 Abs. 2). Deposits and donations go in Ziff. 910.

---

## Sources

### Law (Fedlex, German, authoritative)

- MWSTG, SR 641.20, Stand 31.03.2025: https://www.fedlex.admin.ch/eli/cc/2009/615/de
  - Text used: https://www.fedlex.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/2009/615/20250331/de/html/fedlex-data-admin-ch-eli-cc-2009-615-20250331-de-html-4.html
  - Articles: 3 (lit. i, j, k), 10, 11, 14, 18, 19, 21, 22, 24, 25, 26, 27, 29, 35, 37, 40, 41, 81, 115
- Historical MWSTG versions Stand 1.1.2022, 1.1.2023 and 1.1.2024 (for the 7.7/2.5/3.7 rates and the 150k → 250k threshold): https://www.fedlex.admin.ch/eli/cc/2009/615/20230101/de
- MWSTV, SR 641.201, Stand 1.1.2025 and Stand 1.1.2027: https://www.fedlex.admin.ch/eli/cc/2009/828/de
  - Articles: 9, 46, 47, 53–57, 77, 84, 86, 88, 90, 96, 97–100
- Bundesverfassung, SR 101 (Art. 130; Art. 196 Ziff. 14): https://www.fedlex.admin.ch/eli/cc/1999/404/de

### ESTV MWST-Webpublikationen

Base URL: `https://www.gate.estv.admin.ch/mwst-webpublikationen/public/pages/taxInfos/cipherDisplay.xhtml?publicationId=<P>&componentId=<C>`

| Publication | Section | publicationId | componentId | Published |
|---|---|---|---|---|
| MI 02 Steuerpflicht | 2.1 Befreiung (Umsatzgrenze) | 1010164 | 1067545 | 25.11.2022 |
| MI 04 Steuerobjekt | 2.7.6.1 Gutscheine allgemein | 1003047 | 1795032 | 17.03.2025 |
| MI 04 | 2.7.6.2 Wertgutscheine | 1003047 | 1795037 | 17.03.2025 |
| MI 04 | 2.7.6.3 Leistungsgutscheine | 1003047 | 1795045 | 17.03.2025 |
| MI 04 | 2.7.6.4 Beispiele | 1003047 | 1795051 | 17.03.2025 |
| MI 04 | 3.7 Pfandgelder | 1003047 | 1003361 | 24.08.2015 |
| MI 04 | 6.1 Grundsatz ausgenommene Leistungen | 1003047 | 1003683 | 04.12.2019 |
| MI 04 | 6.14.1–6.14.3 Aktivmitgliederbeiträge | 1003047 | 1851631 / 1851636 / 1851641 | 26.05.2026 |
| MI 04 | 6.15 Kulturelle Dienstleistungen | 1003047 | 1003776 | 19.12.2024 |
| MI 04 | 6.16 Sportliche Anlässe | 1003047 | 1003781 | 01.07.2014 |
| MI 04 | 6.18 Veranstaltungen für gemeinnützige Zwecke | 1003047 | 1003791 | 04.12.2019 |
| MI 07 Steuerbemessung und Steuersätze | 1.1 Bemessungsgrundlage (Trinkgeld) | 1007607 | 1007686 | 20.10.2020 |
| MI 07 | 1.2 Nicht Bemessungsgrundlage (Pfand, Wertgutscheine) | 1007607 | 1007777 | 31.08.2026 |
| MI 07 | 4.2.1 Konsumvorrichtungen | 1007607 | 1011362 | 10.11.2025 |
| MI 12 Saldosteuersätze | 1.2 Grundsätzliches (Rechnungen: gesetzliche Sätze) | 1004992 | 1005029 | 31.03.2025 |
| MI 12 | 1.3 Wer kann SSS anwenden | 1004992 | 1005071 | 20.01.2026 |
| MI 12 | 12.1 Option / Steuerausweis | 1004992 | 1005091 | 31.03.2025 |
| MI 12 | 12.2 zu hoher Satz (Multiplikatoren) | 1004992 | 1283711 | 31.03.2025 |
| MI 13 Pauschalsteuersätze | Teil A | 1010429 | 1010444 | 11.05.2026 |
| MI 13 | 1.2 Grundsätzliches (Rechnungen: gesetzliche Sätze) | 1010429 | 1010476 | 12.05.2026 |
| MI 13 | 1.3 Wer kann PSS anwenden | 1010429 | 1010481 | 20.01.2026 |
| MI 15 Abrechnung und Steuerentrichtung | 1.3 Ziffern 200–280 | 1013189 | 1028053 | — |
| MI 15 | 1.5 Ziffern 900/910 | 1013189 | 1028765 | 31.08.2026 |
| MI 16 Buchführung und Rechnungsstellung | 1.9.2 SSS/PSS Buchung | 1002536 | 1002606 | 05.01.2024 |
| MI 16 | 2.1 Rechnung (Begriff) | 1002536 | 1002621 | 05.01.2024 |
| MI 16 | 2.2 Form und Inhalt | 1002536 | 1002626 | 05.01.2024 |
| MI 16 | 2.3 Weitere Ausführungen (CHF 400) | 1002536 | 1002631 | 08.04.2024 |
| MI 16 | 2.4.2 Rechnungen mit verschiedenen Steuersätzen | 1002536 | 1002646 | — |
| MI 16 | 2.5 Unrichtiger/unberechtigter Steuerausweis | 1002536 | 1002681 | — |
| MI 20 Zeitliche Wirkung | 2.3.2 | 1023907 | 1606057 | 01.10.2020 |
| BI 06 Detailhandel | 1.3 Pfandgelder | 1004106 | 1004134 | 13.06.2013 |
| BI 06 | 1.13.1 Gutscheine | 1004106 | 1004243 | 10.11.2025 |
| BI 06 | 1.13.2 Aufladbare Karten und Schlüssel | 1004106 | 1004248 | 17.03.2025 |
| BI 06 | 1.13.3 Steuerausweis | 1004106 | 1004253 | 17.03.2025 |
| BI 06 | 3.5 Kassendifferenzen | 1004106 | 1004422 | 14.06.2013 |
| BI 06 | 6.2 Barverkäufe | 1004106 | 1004457 | 14.01.2026 |
| BI 08 Hotel- und Gastgewerbe | 1.2.1 Konsumvorrichtungen | 1014334 | 1015804 | 10.11.2025 |
| BI 08 | 1.3.2 Take-away / organisatorische Massnahmen | 1014334 | 1015824 | 10.04.2018 |
| BI 08 | 1.3.4 Vereinfachte Abrechnung (Pauschalregelung) | 1014334 | 1015834 | 10.04.2018 |
| BI 08 | 8.2 Gutscheine | 1014334 | 1016150 | 17.03.2025 |
| BI 08 | 8.3 Trinkgeld | 1014334 | 1016155 | 23.02.2016 |
| BI 08 | 12 Quittungsbeispiele | 1014334 | 1034855 | 03.01.2024 |
| BI 23 Kultur | 2.2 Steuerpflicht Kulturvereine | 1012066 | 1012091 | 07.11.2025 |
| BI 23 | 2.3.1 Organisationskomitee | 1012066 | 1012101 | 25.11.2022 |
| BI 23 | 3.3 Steuersätze | 1012066 | 1012156 | 15.11.2023 |
| BI 23 | 5 Saldo- und Pauschalsteuersätze | 1012066 | 1012186 | 28.12.2023 |
| BI 23 | 7.7 Teilnahmegebühren und Festkarten | 1012066 | 1012321 | 19.12.2024 |
| BI 23 | 10.3 Mitglieder- und Gönnerbeiträge | 1012066 | 1012456 | 26.05.2026 |
| BI 23 | 10.4.1 / 10.4.2 Gastgewerbe, Verkaufsstände | 1012066 | 1012466 / 1012471 | 14.11.2017 |
| BI 24 Sport | 2.1 Befreiung Sportvereine | 1018602 | 1018625 | 25.11.2022 |
| BI 24 | 2.2 / 2.2.1 Veranstalter, OK | 1018602 | 1018630 / 1018635 | 14.01.2025 / 15.07.2025 |
| BI 24 | 2.4 Massgebender Umsatz | 1018602 | 1018660 | 25.11.2022 |
| BI 24 | 3.2 Pauschalsteuersätze | 1018602 | 1018704 | 26.05.2026 |
| BI 24 | 10.1 / 10.2 Restaurants, Verkaufsstände | 1018602 | 1018900 / 1018905 | 13.06.2018 / 10.04.2018 |
| BI 24 | 12.1 Mitgliederbeiträge | 1018602 | 1019039 | 26.05.2026 |
| BI 24 | 12.6 Basare, Flohmärkte, Galadiners, Tombolas | 1018602 | 1019078 | 04.12.2019 |

Example link (MI 04 Ziff. 2.7.6.2): https://www.gate.estv.admin.ch/mwst-webpublikationen/public/pages/taxInfos/cipherDisplay.xhtml?publicationId=1003047&componentId=1795037

### Other ESTV / federal pages

- ESTV, Unternehmens-Identifikationsnummer (UID), MWST number format: https://www.estv.admin.ch/de/unternehmens-identifikationsnummer-uid
- ESTV, Teilrevision MWSTG/MWSTV (overview of the 2025 and 2027 changes): https://www.estv.admin.ch/de/teilrevision-mwstg-mwstv
- Federal Council press release of 24.06.2026 on the army and security VAT increase: https://www.admin.ch/de/newnsb/ZLlBMFaCCyov

### Secondary sources (political status only; flagged in the text)

- SRF, result of the vote of 29.11.2026 on AHV financing through VAT: https://www.srf.ch/news/abstimmungssonntag-volk-und-staende-gegen-die-vorlage-zur-finanzierung-der-13-ahv
- Parliament, SiK-S press release of 10.09.2026 (26.051, VAT +0.2 pp concept): https://www.parlament.ch/press-releases/Pages/mm-sik-s-2026-09-10.aspx
- Parliament news of 29.09.2026 (accommodation special rate extended to 2031, ready for final votes): https://www.parlament.ch/de/services/news/Seiten/2026/20260929131147875194158159026_bsd110.aspx
- Used only to locate primary text: KPMG and PwC notes on BVGer A-2587/2020 (vouchers); WEKA article on vouchers.
