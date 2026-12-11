# CHF support (Swiss organizations) — design

Status: proposal · pending maintainer review
Repos: `openeos-api`, `openeos-web`, `openeos-shop`, `openeos-printer-agent`
Reviews: conceptual review — findings folded in; the choices below are the
author's proposals, not yet reviewed or approved by the maintainers

## Intent

Swiss clubs and organizers should be able to run OpenEOS entirely in Swiss
francs: prices, POS, customer display, receipts, online shop, emails,
reports. Swiss cash practice (amounts in 5 Rappen) and Swiss VAT rates must
work. The currency handling is built generically so that a third currency
(e.g. USD) could be added later by adding one definition, not by another
sweep through the code.

Today `settings.currency` can already be set to CHF, and the SumUp online
shop checkout already charges in it — but every display path (web
`formatCurrency`, API receipts and messages, the printer agent's
`|currency` filter) hardcodes EUR/€. A CHF org today gets charged in CHF
while seeing €. That inconsistency is fixed as part of this work.

## Goals

1. All money shown to users, customers and on paper uses the org currency,
   formatted the way that currency is written (`CHF 1'234.50`; EUR stays
   exactly as today).
2. Every CHF total is a multiple of 0.05, for every payment method.
3. VAT rates come from the database per country with validity dates;
   Swiss rates (8.1 / 2.6 / 0) available for VAT-registered CH orgs.
4. A currency is one definition in the API; web and printer agent need no
   code change to support a new one.

## Non-goals

- Hiding or adapting German-only features for CH orgs (Kleinunternehmer
  § 19 UStG warnings and revenue limits, Bewirtungsbeleg, DSFinV-K/TSE
  wording). Explicitly deferred — **except** the receipt items in §4b.
- OpenEOS platform event billing in CHF: it stays EUR for every org.
- Shipping USD (or any third currency) now.
- Several currencies within one org, currency conversion, per-order
  currency history.

## Anti-goals (failure even if it "works")

- Anything changes for existing EUR orgs beyond the € fixes (no rounding
  lines, no different numbers, no DSFinV-K/TSE output change).
- A receipt, charge and order total that disagree.
- A VAT rate on a receipt that nobody at OpenEOS checked.

## Constraints

- Four repos with independent releases. Printer agents in the field
  update late; the API must not break old agents.
- EUR keeps a rounding step of 0.01, so all rounding code is a no-op for
  German orgs and the fiscal exports stay byte-identical.
- Amounts are stored as `decimal(10,2)`; CHF and EUR both have 2 minor
  units, so no schema change for amounts.

## Approaches considered

**Where currency definitions live** (proposed: A)

- **A. One registry in the API, sent to clients.** Web and printer agent
  format with the descriptor they receive, EUR as fallback. *Picked:* single
  source, a new currency needs no web/agent release, removes the existing
  hand-synced duplication pattern (as today with tax rates).
- B. The same constant table copied into each repo. Self-contained, but
  three coordinated releases per change and drift risk.
- C. Currencies in a DB table. Editable without release, but currency
  properties practically never change — migrations and admin UI for nothing.

**VAT rates** (proposed: per-country DB table with validity dates, maintained
by OpenEOS). Rejected: per-org free entry (wrong rates end up on receipts),
and country defaults + per-org overrides (most work, same risk).

**Where the 5-Rappen difference is booked** (proposed: rounding line on the
order). Rejected: rounding only cash payments with the difference on the
payment — the proposal is that *all* CHF totals are rounded regardless of
payment method, so the order total itself must be rounded.

## Design

### 1. Currency registry (API)

`src/common/currency/currencies.ts`:

```ts
interface CurrencyDefinition {
  code: string;          // ISO 4217
  minorUnits: number;    // 2
  symbol: string;        // display symbol: '€', 'CHF'
  short: string;         // tight spaces (POS buttons, narrow receipts): '€', 'Fr.'
  ascii: string;         // printers (cp437 has no €): 'EUR', 'CHF'
  roundingStep: number;  // smallest payable unit: EUR 0.01, CHF 0.05
  format: {              // customer-facing number format (paper, customer display, emails)
    decimalSeparator: string;
    groupSeparator: string;
    symbolFirst: boolean;
  };
}
```

Shipped entries: `EUR` (€ / € / EUR / 0.01, format `1.234,50 €` — exactly
today's output), `CHF` (CHF / Fr. / CHF / 0.05, format `CHF 1'234.50`).

**Which number format where** (my call): the customer-facing format is part
of the *currency definition*, not derived from the org locale. Org locales
are loosely set today (`de`, `de-AT`, `en-US`, …); deriving from them would
change EUR output for some orgs (anti-goal), and a CHF org with the default
`de` locale would get German separators. The dashboard keeps today's rule —
the user's interface language via `Intl` — only with the org's currency
code instead of hardcoded EUR, so EUR dashboards are unchanged.

- `settings.currency` validation (`organization-settings-update.ts`) accepts
  only registry codes. The web currency selector lists what the API
  returns (USD disappears from the selector until it has an entry).
- **Descriptor** sent to clients: the full definition above. Included in: the organization payload (dashboard), the device org/settings
  endpoint (POS, customer display), and every print job's data.
- One API helper `formatMoney(amount, currencyCtx, {form:'symbol'|'short'|'ascii'})`
  used by receipts, PDFs, emails and every user-facing message that
  currently does `toFixed(2).replace('.', ',') + ' €'` (~30 places in
  tokens, payments, refunds, waiters, products, catalog tools, email
  service). Log lines may use the ISO code.
- **Currency follows the country** (proposed): allowed currencies per
  country live next to the registry — `DE`, `AT` → `EUR`; `CH` → `CHF`;
  no country → `EUR`. Org admins can only pick an allowed currency (the
  web selector shows only those; with one option it is preselected and
  read-only). Org creation with country CH defaults to CHF; setting the
  country once (`setCountryOnce`) also sets the matching currency while the
  org has no completed payment. Outside Germany this is a *rule, not a
  hard block*: an OpenEOS super-admin can set another registry currency
  as an exception (super-admin endpoint, audit-logged, e.g. CHF for a
  club in Liechtenstein); setting the country's default again clears the
  exception. German organizations (and orgs without a country) always
  stay on EUR — TSE and DSFinV-K know no other currency (400
  `CURRENCY_NOT_ALLOWED`). After money movement the super-admin must
  confirm the change explicitly (`confirmMoneyMoved: true`, else 409
  `CURRENCY_LOCKED`); the confirmation is in the audit log.
- **Currency lock** (my call): `settings.currency` cannot be changed once
  the org has any non-test money movement (payment, token sale, Pfand
  return, cashbook entry); test payments don't count. When support changes
  an org's country later, it must set the matching currency in the same
  step (super-admin path), otherwise the change is refused; OpenEOS support can override. Orders do
  not store a currency, so this keeps history readable.

### 2. Platform billing vs. org sales

Rule: what OpenEOS charges the org is **EUR**; what the org charges its
customers is the **org currency**.

- Pin to `'EUR'`: `event-billing.service.ts` (~825, 840, 960),
  `stripe-invoice.service.ts:219`, `event-unlock-cancellation.service.ts`
  (442, 652), `legal/booking-confirmation.service.ts:86`.
- Org currency (already or to be): shop checkout (`events-shop-checkout`,
  `events-shop-public`, `online-orders` 670/876), SumUp, receipts, event
  notification stats, webhook payloads (`webhook-payloads.ts:59` currently
  hardcodes EUR).

### 3. 5-Rappen rounding

- New column `orders.rounding_amount decimal(10,2) default 0`.
  Rounding applies to the payable amount *before tip*; `orders.total` keeps
  its current meaning in code (it includes the tip and is adjusted in
  `payments-batch.service.ts`), the builder adds `rounding_amount` wherever
  that total is built or adjusted. Rounding = round-half-up of the pre-rounding total to the
  currency `roundingStep` (12.32 → 12.30, 12.33 → 12.35, 12.325 → 12.35).
  The builder should route all order-total computation (device orders,
  dashboard orders, online/shop orders, adjustments after discounts) through
  one function that applies this.
- **Applies to every payment method**: cash, SumUp card, Stripe shop, token
  sales. Charged amount = rounded total.
- **VAT of the rounding line**: allocated to the order's largest VAT share,
  the same rule `refund-calc.ts` already uses for discount rounding
  differences. ESTV has no rule on this (research Q10); VAT is due on the
  amount actually received (Art. 24 Abs. 1), and VAT is computed once per
  rate per receipt with the rounding stored as its own component, so the
  allocation can be changed later if a Treuhänder prefers another split. Receipt tax lines (`receipt-tax.util.ts`), VAT report and
  reports include it accordingly.
- **Receipts** print a line `Rundung  0.02` when non-zero (API templates,
  agent built-ins, PDF receipt, web order detail).
- **Price validation** (CHF, i.e. step > 0.01): product prices, variant
  prices, Pfand amounts, token unit values, flat service fees, fixed
  discount vouchers must be multiples of the step. Validated in the API
  (authoritative) and in the web forms. There are no percentage discounts or fees
  in sales today; the only free input is the cashier-typed discount at the
  till, which is also validated to the step. Rounding is therefore mostly a
  safety net (legacy prices, partial refunds, future features), not a
  common receipt line.
- **Payments**: amount received, quick-pick amounts, tips and free-amount
  split parts must be multiples of the step for CHF (POS input steps by
  0.05). Multi-order batches: each order is rounded on its own, so the sum
  is too (including the batch discount that is spread back over orders).
  **Proposed (2026-12-07): rounding stays per order.** A table paying several
  open orders together pays the sum of the rounded orders (20.92 + 3.42 →
  20.90 + 3.40 = 24.30, not 24.34 → 24.35). Each order is its own receipt,
  so the figures a guest sees always match; the till, quote and receipts
  agree. Swiss retail usually rounds once per payment instead; doing that
  would need the rounding stored per payment (partial payments, refunds of
  one order out of a batch, quote) and is left as a possible follow-up.
- **Split by items** (`payments/split-payment.ts`, changed during
  implementation): cumulative floor — a part that doesn't settle the order
  is floor(P_after) − floor(P_before), where P is the value of all paid
  items so far; the part that settles takes the remainder. This keeps the
  paid amount ≤ the re-rounded total after a cancellation; parts can
  differ from their item sum by a few Rappen. Contract vectors:
  `cumulativeSplit` in `src/common/currency/rounding-vectors.json`. The
  parts always add up to the rounded total. Payments only partition the order total; VAT stays computed at
  order level (rounding to the largest share), so VAT reports are
  unaffected by how a bill was split.
- **The till computes totals itself** (`device/pos/hooks/use-pos-checkout.ts`,
  `checkoutTotals`) and charges SumUp *before* creating the order. It must
  not compute the payable amount on its own: the API quotes the payable
  total (new endpoint or field on the existing batch preview) and the till
  charges exactly that. The batch payment DTO carries `expectedTotal`. If
  the server total differs *after* a card was charged, the payment is
  booked as charged and flagged for review (audit log + dashboard hint),
  never rejected — a paid guest must never end up with an unsavable order.
  Cash may still be rejected before money changes hands. Identical rounding
  test vectors in API and web.
  Built as `POST /device-api/orders/quote` (the same computation as the
  batch payment; books nothing) and `expectedTotal` on the batch payment
  and on a device order with payment. Without a charge yet, a stale
  `expectedTotal` is refused with 409 `PAYABLE_TOTAL_MISMATCH` and the
  till quotes again. A till without `expectedTotal` books the server amount
  as before. Clients use all of this only when the organization payload
  lists the capability `payment-quote`.
- **Retries are booked once — if they carry an id.** A request carries
  `requestId` (batch payment) or `clientRequestId` (device order); a card
  or SumUp payment also carries its `providerTransactionId`. A retry with
  the same `requestId`/`clientRequestId` or the same transaction id books
  nothing and answers with the booked state (`replayed: true`,
  `paymentReplayed: true`). Idempotency requires one of these ids: a
  request with neither is always a new charge, also when its amount
  equals an earlier booking (the server never guesses a replay from the
  amount, since that could swallow a real second charge such as the rest
  after a shortfall). The keys the replay detection reads
  (`requestId`, `batchId`, `batchOrderIds`, `batchOrderCount`, `offStep`)
  and the review keys (`totalMismatch`, `reviewRequired`) are server-owned:
  client `metadata` with these keys is stripped on every payment path.
- **One transaction id, one charge.** A card/SumUp transaction id is
  booked once per organization, on every path that accepts one: batch
  payment, device order with payment, single payment (device and
  dashboard), dashboard split payment, token sale. A second booking with
  the same id gets 409 `PAYMENT_TRANSACTION_ALREADY_BOOKED` and nothing is
  booked (a retry of the same charge for the same orders is a replay, see
  above). Enforced by an advisory lock per organization and id, a lookup in
  `payments` (captured or refunded) and `token_transactions`, comparing
  the id without surrounding spaces (also finds rows booked before the
  table below), and the table `payment_transactions` with primary key
  (organization, provider, transaction id): one row per charge, inserted in
  the booking transaction. A unique index on `payments` is not possible:
  `payments` has no organization column, and one batch charge writes the
  same id on the payment of every order. Non-unique partial indexes on
  `TRIM(provider_transaction_id)` of `payments` and (with the organization)
  `token_transactions` serve the lookup.

#### Review process for flagged orders

When the till has already charged a card or SumUp and the amount does
not match what the server computes now (or the tip/discount is off the
CHF 0.05 step), the server books what was charged instead of rejecting it:

- **Booking.** Money goes to the orders in order. A shortfall stays open on
  the last orders, which are partially paid; the rest is collected like
  any open amount. An excess is booked as tip of the last order (like a
  token overpayment); that tip is part of that order's payment and so
  counts toward the waiter's card-tip payout. This is the current
  behaviour; whether German organizations should keep it is open for the
  maintainers (review of #224, finding 4).
- **Flag.** Every order of that charge gets `metadata.reviewRequired: true`
  and `metadata.totalMismatch` (`expected`, `due`, `charged`, `offStep`,
  batch, payment method, orders), in the booking transaction. Each payment
  of the charge with money carries `totalMismatch` too; a payment of the
  same batch that only records tokens (method `tokens`, amount 0) does not.
  After the commit, best effort (a failure is logged, the booking stays),
  the organization's audit log gets `payment_total_mismatch` and each
  order's history a `payment_total_mismatch` event. The retention job keeps
  both audit actions (pseudonymized, not deleted).
- **Finding them.** `GET /organizations/:id/orders?reviewRequired=true`
  lists flagged orders (`false`: unflagged), and
  `GET /organizations/:id/orders/stats` returns their count as
  `reviewRequired`.
- **Resolving.** `POST /organizations/:id/orders/:orderId/review/resolve`
  with an optional `note` (up to 500 characters), for members with the
  orders permission or admins (else 403). It clears `reviewRequired`,
  keeps `totalMismatch`, stores `reviewResolvedAt`, `reviewResolvedBy` and
  `reviewNote`, writes the order event `review_resolved` (with
  `totalMismatch` and the note) and the audit entry
  `payment_review_resolved` (note as reason), and notifies connected
  clients. An order that is not flagged is returned unchanged.
- **Money.** Resolving changes no amount. A shortfall is collected like
  any open amount (cash, card, split); an excess stays booked as tip. A
  correction beyond that goes through the existing refund and
  cancellation paths.
- **Refunds**: amounts refunded are rounded to the step; the last refund of
  an order absorbs the remainder so the order nets out exactly (extend the
  existing "last part takes the rounding" logic in `refund-calc.ts` /
  `refunds.service.ts:919`).
- **Existing data** (my call): validation applies on create/update only;
  existing non-conforming CHF prices keep working because totals are
  rounded anyway.
- **Reports/cashbook** show the summed rounding as its own figure.

### 4. VAT rates from the database

Table `tax_rates`:

| column | type | note |
|---|---|---|
| id | uuid | |
| country | char(2) | ISO 3166-1 |
| rate | decimal(5,2) | percent |
| label_key | varchar | `standard`, `reduced`, `special`, `zero`, `zeroNotTaxable`, `exempt` |
| valid_from | date | inclusive |
| valid_to | date null | exclusive; null = open |
| replaces_id | uuid null | the row this one explicitly succeeds (`replacesId` on create); only these links move articles at the switch |

Seed migration: every country of the former hardcoded list (DE, AT, BE,
BG, CH, CZ, DK, EE, ES, FI, FR, HU, IT, LT, LU, NL, PL, SE, SI, SK; sources
per country in the migration). DE 19 / 7 / 0 (`zeroNotTaxable`) from
2007-01-01; the others from 2024-01-01 unless the source names a later
start (EE 24 from 2025-07-01, FI 25.5 from 2024-09-01, FI 13.5 from
2026-01-01, SK 23/19/5 from 2025-01-01, SE 6 from 2026-04-01 until
2027-12-31); 2024-01-01 is a placeholder start for rates already valid
then. Predecessor rows (FI 24, SK 20/10/5, BG 9 % catering until
2024-12-31) are not seeded. A country may have several `reduced` rows (BE, FR, HU,
SE, SK); the unique key is (country, label, rate, valid_from) and the
higher reduced rate is listed first. 0 % of VAT-liable orgs is
`zeroNotTaxable`; CH 0 is `exempt` (§4a). Exotic rates (accommodation,
culture, books) are not seeded — this includes CH 3.8 `special`; the label
stays defined for a later reviewed row.

- `taxRatesFor(country, vatExempt)` becomes a service reading rows valid
  *today in the org time zone*. VAT-exempt orgs and orgs without a country
  still get only 0 (`zero`) — unchanged rule.
- Exposed via `GET /organizations/:id/tax-rates` (and in the device
  payload); `openeos-web/src/lib/tax-rates.ts` is deleted and the product
  form, token admin and menu import read from the API.
- Hardcoded 19 % fallbacks become "standard rate of the org's country
  (today)": the service-fee rate stored on new shop orders
  (`SERVICE_FEE_TAX_RATE` 19 in `refund-calc.ts` stays for legacy orders
  without a stored rate, all German — receipt, taxTotal, refunds, TSE and
  reports alike). The built-in receipt keeps its template default
  `tax_rate|default("19")` (jobs with `tax_amount` but no `tax_lines`)
  outside Switzerland, so German receipts print as before; Swiss jobs
  (MWST/CHF) print only a rate the API sends. The
  tip-without-goods rate (`tipByRate` in `refund-calc.ts`) stays 19 % as
  on the sale side (only reached where tips are taxable, i.e. not in CH). The
  fallback rules are one shared contract
  (`TaxRatesService.countryStandardRate` / `pfandVatRates`): **no country
  → standard rate 19** (legacy from when only Germany existed); **a
  country without seeded rates → 0** (an unchecked 19 % is worse than
  none); Pfand VAT rates are `[0]` for both. A Pfand type without a stored
  rate stays at 19 % (`DEFAULT_PFAND_VAT_RATE`). The menu import sends the
  model the same schema (`0 | 7 | 19`) and prompt as before, except for
  Swiss organizations (CH rates in the schema, CH prompt); the suggestion
  is then mapped to the rates the org may use.
  `invoices.service.ts:172` is OpenEOS's own invoicing (EUR, German VAT)
  and stays at 19 %.
- **Maintenance**: super-admin API endpoints (list/create/close a rate) and
  a page in the existing web admin area (`(dashboard)/admin/`). Rates are
  never deleted or edited once valid, only closed with `valid_to` and
  succeeded.
- **Create never closes a row implicitly.** If the country+label has any
  row (open or ended), the create call must give exactly one of
  `replacesId` (the row being replaced; an open one gets
  `valid_to = validFrom`, an ended one must end before `validFrom`) or
  `replacesNone: true` (a parallel rate, e.g. Sweden extending its
  temporary 6 % past 2027: nothing is closed). Neither is needed for the
  first row; a missing or double choice is 400 `TAX_RATE_INVALID`. The
  `replacesId` link is stored in `replaces_id`, and the hourly succession
  job only moves articles, Pfand and tokens along these declared links
  (chains followed to the row valid today); parallel rows and seeds never
  move anything.
- **Self-hosted installs** never see rates entered in the hosted admin
  page, so every reviewed rate change also ships as a migration; the admin
  page is for the hosted instance and for corrections.
- **Rate changes** (my call): when a rate is succeeded (same country and
  label key, new row's `valid_from`), an hourly job switches each org once
  its *local* date reaches `valid_from` (Swiss changes fall on 1 January,
  mid New Year's events) and moves
  products/pfand types/token types holding the old rate to the new one and
  writes an audit log entry. Order items keep their stored rate (history is
  untouched).

### 4a. Country VAT rules (proposed)

VAT is not only rates: the computation encodes German rules. Next to the
rate table, a per-country rule set (code constant in the API, next to the
currency/country mapping):

| rule | DE (today, unchanged) | CH |
|---|---|---|
| Pfand part of the taxable amount | yes, at the Pfand type's rate (`pfand-policy.ts`) | **no** — not consideration (Art. 18 Abs. 2 lit. h MWSTG) *if shown as its own line and refunded on return* (MI 04 Ziff. 3.7). Pfand is always its own line, no VAT, no rate printed, excluded from VAT figures. Reports show deposits collected / refunded / net balance per event; forfeited balance is **not** auto-booked as revenue (open Treuhänder point) |
| Token kinds | multi-purpose (taxed at redemption) and single-purpose (taxed at sale, § 3 Abs. 14 UStG) | **both, same mechanics** — `multi_purpose` = *Wertgutschein* (no VAT at sale, VAT at redemption, sale receipt shows no VAT), `single_purpose` = *Leistungsgutschein* (prepayment, VAT at sale; Art. 40 Abs. 1 lit. c), MI 04 Ziff. 2.7.6. CH-specific help text: a drink token valid for alcoholic and non-alcoholic drinks is a Wertgutschein (ESTV Example 4); single-purpose only for one determinable product/rate. Default for CH: multi-purpose. Cashless top-ups = Wertgutschein (BI 06 Ziff. 1.13.2) |
| Tip | 19 % fallback without goods (`refund-calc.ts:366`) | outside VAT when staff are entitled to it (BI 08 Ziff. 8.3) — OpenEOS waiter tips; own line, no VAT shown. Tips kept by the club: open Treuhänder point; v1 treats all tips as staff tips |
| "0 %" | `zero` / `zeroNotTaxable` labels with rate 0 | **there is no 0 % rate.** Exempt supplies (Art. 21) are category `exempt` and must **never print a rate** — printing one counts as opting to tax (Art. 22), and the tax shown is owed (Art. 27). Receipts list exempt lines without a VAT figure |

- Pfand type DTO/entity rate literals `[19, 7, 0]` and default 19 become
  "allowed by the country rules"; for CH the Pfand rate field is hidden.
- Sources and verdicts: `ch-vat-research.md` (ESTV MWST-Infos,
  MWSTG/MWSTV, read 2026-12-05). Its "Open points for a human Treuhänder"
  are edge cases (forfeited deposits, expired tokens, club-kept tips,
  fundraising events under Art. 21 Abs. 2 Ziff. 17, rounding split across
  rates); the design takes the conservative option for each and doesn't
  block on them.
- Seed: CH 8.1 `standard`, 2.6 `reduced` from 2024-01-01; `exempt` (0)
  category. 3.8 `special` (accommodation, limited by law to 31.12.2027) is
  not seeded: exotic rates stay out of the list (maintainer rule for all
  countries); if ever added, as a reviewed row with `valid_to` 2028-01-01.
- Receipts of VAT-exempt orgs: § 19 UStG notice for DE and orgs without a
  country, no tax notice at all for CH, a neutral notice without German law
  for other countries.
- Proposed: CH rates and rules are **active with the release** (no enable
  gate), pending maintainer review.

### 4b. Swiss receipt content (proposed exception to the deferral)

- The § 19 UStG notice (`receipt-tax.util.ts` `VAT_EXEMPT_NOTICE`, the
  built-in templates, `receipt-blocks.ts`) prints only for country DE.
  Non-registered CH orgs print no tax notice.
- Non-registered CH orgs must not refer to VAT anywhere on receipts or
  invoices (Art. 27 Abs. 2: tax shown is owed) — no tax lines, no "inkl.
  MWST". VAT-registered CH orgs print the rate per line or group (the rate
  is mandatory; "inkl. MWST" alone is not enough; the amount is optional
  for gross prices, keep printing it) using the Swiss term `MWST`.
- Accept the Swiss UID/MWST number format `CHE-123.456.789 MWST`
  (`TVA`/`IVA` suffixes too; `VAT` is not valid)
  (`purchase-master-data.ts` `isValidVatId` by country) in org settings.
- VAT-registered CH orgs print their MWST number in the receipt header
  (Art. 26 MWSTG): API templates, agent built-ins, PDF receipt, and the
  org-template send-time patch (§6).
- The VAT-switch dialog text (`messages/de.json` ~779–790: "7 % bzw. 19 %",
  € 25,000 / 100,000 limits) becomes country-neutral or country-specific.

### 5. Web

- `formatCurrency(amount, locale)` → `formatMoney(amount, currency, {form})`
  taking the descriptor from an org currency context (dashboard: current
  org; device apps: device org payload). Dashboard: `Intl.NumberFormat` in
  the user's interface language with the org's currency code (unchanged
  for EUR). Customer-facing device screens (POS, customer display): the
  descriptor's `format` and `symbol`/`short`. All ~83 files move over;
  default EUR when no org is loaded.
- `short` form (`Fr.`) on POS quick buttons, customer display and other
  tight spots; `symbol` elsewhere. Builder's choice per component.
- Dashboard locale (my call): interface language `de` maps to `de-CH`
  (and `en` to `en-CH`) when the org's country is CH, so dashboard,
  reports and price inputs show `1'234.50` like the till and receipts.
  EUR orgs unchanged.
- **Platform billing screens stay EUR**: purchase summary, event checkout
  dialog, invoices, and the price column of the super-admin events table
  format with the currency of the billing payload, not the org currency;
  cross-org admin rows carry their own currency.
- `price-input.tsx`: currency from context; for CHF, step 0.05 and
  validation.
- `messages/de.json`, `en.json`: the 23 strings with a literal € take a
  pre-formatted `{amount}`.
- Currency selector reads the registry from the API.

### 6. Printer agent

- `|currency` becomes a Jinja `pass_context` filter reading `currency` from
  the job data (`ascii`, separators, symbol position). Without it in the job
  → today's output (`1.234,50 EUR`), so older APIs keep working.
- Keeps accepting the positional `symbol` argument. The API's templates call
  `|currency(currency.ascii)` so **old agents** already print `CHF` (with
  German separators) instead of `EUR`; new agents ignore the argument in
  favour of the context and print `CHF 12.50`.
- No short form on paper (changed during implementation):
  `Fr. 1'234.50` and `CHF 1'234.50` are the same width, so receipts use
  the `ascii` form at every width; `short` stays in the registry for web
  and shop. API templates default the descriptor
  (`currency|default({...EUR})`) for jobs queued before deploy. Server
  templates override the agent's own, and old agents fail on unknown
  filters — any future agent-only filter in an API template must be
  guarded with `{% if '<name>' is filter %}` directly around the call.
- Built-in templates mirror the API's (incl. the `Rundung` line).
- **Org-designed templates** (my call): layouts built in the web template
  editor are stored as `generatedTemplate` and sent via
  `agentTemplateMap`; they call `|currency` without argument and have no
  `Rundung` line. Fix at send time in the API, the same way
  `withPaymentLabel`/`withTseBlock` already patch templates: inject the
  `currency.ascii` argument and the `Rundung` row before the total (plus
  `MWST`, the MWST number on the receipt and no guessed 19 % rate).
  **Only for non-EUR organizations** (review of #224, finding 3):
  `agentTemplateMap(templates, { country, currency })` sends the
  templates of an EUR organization exactly as before (`withPaymentLabel`,
  `withTseBlock` on receipts), so a German club never gets a rewritten
  template that might fail to render (receipt obligation, § 146a Abs. 2
  AO). For EUR the patches would change nothing printed anyway (rounding
  0, `MwSt`, no MWST number). Specs pin the organization's own templates
  byte for byte against what dev serves (designer templates generated
  with `template-generator.ts`, old and new layout, and dev's former
  built-ins stored as own templates;
  `print-jobs/testing/designer-templates.fixture.json`). The built-in
  templates themselves are new text in this release (`currency.ascii`,
  hidden `Rundung` row at 0, `tax_word`); for EUR they render the same
  output as dev's (checked with the printer agent's renderer at 32/42/48
  columns for receipt, refund receipt and order ticket); rendering those
  fixtures (EUR before/after, CHF at 32/42/48 columns) belongs in the
  printer agent's golden tests, the API has no Jinja2 renderer. Also
  update `template-generator.ts` so newly saved layouts include both. No
  data migration.

### 6a. Online shop (`openeos-shop`)

- The public shop endpoint (`events-shop-public.controller.ts`) sends the
  descriptor, not only the code. `lib/format.ts` (hardcoded `de-DE`) uses
  it. Product prices are already step-valid; the shop shows the
  server-quoted total, and `events-shop-checkout.controller.ts` (SumUp
  Online Checkout) charges the rounded server total.
- No TWINT badge in the shop (dropped 2026-12-07): SumUp Online Checkout
  does not offer TWINT yet. The public shop endpoint's `organizationCountry`
  field stays (generic, unused by the shop for now).

### 6b. SumUp currency

- POS reader checkouts take the currency server-side from the org, not
  from `body.currency` (`device-api.controller.ts:1571`).
- On connecting/testing SumUp, read the merchant profile and refuse (clear
  error) when its currency differs from the org currency; show it in the
  event readiness checklist. `sumup-api.service.ts` uses the registry's
  `minorUnits` instead of hardcoded 2.

### 6c. Machine-facing contracts

- MCP instructions ("Money is EUR", `mcp-server.factory.ts:23`), agent tool
  schemas (`multipleOf(0.01)`, rate literals 19/7/0, pfand `describe('EUR')`
  in `catalog.tools.ts`), product CSV import (strips only `€`), orders CSV
  export, webhooks: use the org currency/step/allowed rates and expose
  `rounding_amount`.

### 6d. "External" payment method (OPTIONAL — not in initial scope)

Parked: a direct TWINT integration may be built
instead. Not part of the implementation plan for this design; kept here
as the agreed fallback if TWINT integration doesn't happen. (It replaced
the earlier idea of booking TWINT as cash, which would corrupt the
cashbook's expected cash — booking TWINT as cash is not an option.)

- New `PaymentMethod.EXTERNAL = 'external'` (provider `EXTERNAL`): a
  non-cash payment confirmed by hand at the till, with no integration —
  for TWINT QR codes, bank QR codes and similar.
- **Opt-in per org**, off by default: org setting `payments.external =
  { enabled, label }`. `label` is free text (max ~20 chars, default
  "Extern" / "External"); a Swiss club sets "TWINT". The label is used on
  the till button, the done screen, receipts (payment line), the order
  detail, reports and the CSV export. The method value stays `external`
  in data and APIs.
- **Only for non-DE orgs** for now: the setting is refused and the method
  rejected by the API (`payments-batch`, split payments, device orders)
  for country DE, so TSE, DSFinV-K and the cashless positive list
  (`CASHLESS_PAYMENT_METHODS`) stay untouched. For non-DE orgs it counts
  as non-cash in every operating mode.
- **Behaves like manual card**: no change/amount received, rounded like
  every CHF total, never in the cash drawer, the cashbook's expected cash
  or the waiter's cash to hand over; reports and waiter settlements show
  it as its own non-cash line. Refunds of an external payment are booked
  back as external (confirmed by hand). Not offered in the online shop.
- Test mode keeps its own simulated methods; no "External (test)".

### 7. Rollout order

No org uses CHF productively today (confirmed: without this feature it is
not usable), so the API may ship rounding before the web app; no per-org
rounding switch.

0. Data migration before step 1: every existing org gets
   `currency := allowed(country)` (orgs set to CHF/USD by accident in DE
   would otherwise flip to CHF display and rounding). List past non-EUR
   Stripe platform charges for manual review.
1. API: registry, descriptors in payloads, EUR pinning for billing,
   formatting helper, VAT table + seed (DE identical to today), rounding
   (no-op for EUR). Backwards compatible for EUR orgs.
2. Printer agent release.
3. Web and shop: formatting, server-quoted totals, VAT from API, price
   steps, admin page.
4. CHF orgs get rounding as soon as the API ships; CH VAT rates and rules
   are active with the release.

**Before-deploy checklist (from the final review, 2026-12-06):**

- Run the currency-alignment migration's dry list first: orgs whose
  effective currency would change, and which of them already have money
  movement (the migration skips and logs those — decide each by hand).
- Sweep the stored org-designed templates (`generatedTemplate`) of
  **non-EUR organizations** through the send-time patch and *render*
  them (not just compile — some failures only show at render time) with
  the printer agent's Jinja engine; fix any that fail before deploy. EUR
  organizations get their templates unchanged (§6), nothing to sweep.
- The partial indexes on `TRIM(provider_transaction_id)` of `payments`
  (`1845050000000`) and `token_transactions` (`1845060000000`) are built
  with `CREATE INDEX CONCURRENTLY` outside the migration transaction
  (tills keep booking during the deploy; it takes longer on a large
  `payments` table). If a build is aborted, the next run drops the INVALID
  leftover and builds it again. `payment_transactions` (`1845060000000`)
  is a new empty table and locks nothing; it is not backfilled (the lookup
  covers older rows). A database that already ran an earlier version of
  these two migrations from this branch keeps its old index definitions
  (`IF NOT EXISTS`); reset it like the staging databases below.
- Staging/scratch databases that ran the earlier migration names must be
  reset before migrating, or all five re-run under their new names and
  `1845010000000` fails (ON CONFLICT target mismatch on the old
  `tax_rates`): `DROP TABLE tax_rates;` and delete the old rows from
  `migrations`: `AlignOrganizationCurrency1844500000000`,
  `CreateTaxRates1844510000000`, `AddTaxRateAdminActions1844530000000`,
  `AddOrderRoundingAmount1844540000000`,
  `AddPaymentTotalMismatchReview1844550000000` (leave
  `AddTaxNotificationData1844500000000`, it is dev's). The enum values
  and columns they added are guarded (`IF NOT EXISTS`) and stay.
- Before deploy, check production for organization currency codes other
  than EUR/CHF (`SELECT id, country, settings->>'currency' FROM
  organizations WHERE settings->>'currency' NOT IN ('EUR','CHF')`); the
  alignment migration leaves them untouched and only logs them.
- Confirm whether any CH-country org exists today, and that no CH org
  template predates the per-rate tax loop.
- Treuhänder: confirm the mixed-rate receipt form (gross per rate on CH
  receipts).
- Maintainer decision (review of #224, finding 4): an already charged
  card whose amount differs from the amount now due is booked as charged
  and flagged — a shortfall stays open, an excess is booked as tip of the
  last order and counts toward waiter card-tip payouts (see "Review
  process for flagged orders", §3). With a client that sends
  `expectedTotal`, this applies to German organizations too.

## Known limits (stated, not built)

- Organizations in DK/SE/PL/CZ/HU run in EUR until their currency is
  added to the registry (the registry knows only EUR and CHF; VAT rates
  for these countries are seeded, but the currency is not). BG uses EUR
  since 2026-01-01, which is correct. The alignment migration never
  rewrites a currency code outside the registry, it only logs it.

- "A third currency by one definition" holds for display and step; it
  assumes 2 minor units in arithmetic (`cents()` helpers), tax-inclusive
  prices (USD markets are usually tax-exclusive) and rounding on all
  payment methods (most countries round cash only). A third currency may
  need these generalized.
- Liechtenstein (CHF, Swiss VAT) would be the natural next country
  mapping; not included.
- Swiss food VAT depends on take-away (2.6 %) vs on-site (8.1 %; any
  table, standing table or counter nearby counts, regardless of who owns
  it); alcohol is always 8.1 %. A product has one rate. v1: default 8.1 %,
  guidance text in the product form, menu-import prompt gets CH rules;
  orgs running a pure take-away stand set 2.6 % on those products.
  `special` (3.8 %, accommodation) is hidden from products. A per-stand /
  take-away flag is a possible follow-up.
- Fundraising events (Art. 21 Abs. 2 Ziff. 17: all sales exempt, max 6 per
  year) would need an event-level flag; not included.
- Interface and receipts in German and English only (no French/Italian).
- TWINT is not covered by this design. Options for later: a direct TWINT
  integration (to be evaluated) or the optional
  "External" method (§6d, non-DE only). Until then, CH orgs have no clean
  way to book TWINT sales; booking them as cash corrupts the cashbook.

## Left to the builder

- Exact module/file layout, naming, DTO shapes.
- Which components use `short` vs `symbol`.
- How the device payload carries the descriptor (field on the existing org
  object is fine).
- Check production data for orgs with currency other than EUR/CHF before
  tightening validation; map them or add a registry entry.
- Test strategy; at minimum: EUR golden outputs unchanged (receipts,
  DSFinV-K exports), CHF rounding cases (all payment methods, splits,
  batches, partial refunds), VAT validity boundaries.
