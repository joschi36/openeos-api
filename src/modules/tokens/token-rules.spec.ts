import { resetTseStatus, tseStatus } from '../../common/utils/tse.util';
import { CURRENCIES } from '../../common/currency';
import { operatingModeView } from '../../common/utils/operating-mode.util';
import {
  receiptTokenBlock,
  withoutSinglePurposeTax,
} from '../print-jobs/receipt-tax.util';
import { tokenTransactionPrintData } from '../print-jobs/order-print.service';
import { buildSettlementTotals } from '../waiters/waiter-settlement-math';
import {
  allocateTokens,
  assertTokensAllowed,
  effectiveKind,
  isItemEligible,
  isTokensAllowed,
  mayCoverRounding,
  paymentTokenLines,
  singlePurposeProblem,
  tokenTaxLines,
  type TokenOrderInput,
  type TokenTypeLike,
} from './token-rules';

const EUR = CURRENCIES.EUR;

const multi: TokenTypeLike = {
  id: 'multi',
  name: '2-€-Marke',
  value: 2,
  kind: 'multi_purpose',
  vatRate: null,
};
const drinks: TokenTypeLike = {
  id: 'drinks',
  name: 'Getränkemarke',
  value: 3,
  kind: 'single_purpose',
  vatRate: 19,
};
const beerOnly: TokenTypeLike = {
  id: 'beer',
  name: 'Biermarke',
  value: 4,
  kind: 'multi_purpose',
  vatRate: null,
  eventId: 'event',
  allowedProductIds: ['bier'],
};

function order(
  id: string,
  items: {
    id: string;
    rate: number;
    cents: number;
    deposit?: number;
    product?: string;
  }[],
  extraCents = 0,
): TokenOrderInput {
  return {
    id,
    dueCents:
      items.reduce((s, i) => s + i.cents + (i.deposit ?? 0), 0) + extraCents,
    items: items.map((i) => ({
      id: i.id,
      productId: i.product ?? i.id,
      categoryId: null,
      taxRate: i.rate,
      status: 'delivered',
      openCents: i.cents,
      depositCents: i.deposit ?? 0,
    })),
  };
}

describe('Wertmarken: operating mode (Steuerberater Frage 13, AEAO 1.2)', () => {
  afterEach(() => resetTseStatus());

  it('only „Alle Funktionen“; Germany needs an active Cloud-TSE, also for legacy orgs', () => {
    const de = { country: 'DE', operatingMode: 'full' };
    expect(isTokensAllowed(de)).toBe(false);
    expect(isTokensAllowed({ ...de, operatingModeLegacy: true })).toBe(false);
    expect(isTokensAllowed({ country: 'AT', operatingMode: 'full' })).toBe(
      true,
    );
    expect(isTokensAllowed({ country: 'AT', operatingMode: 'cashless' })).toBe(
      false,
    );
    expect(
      isTokensAllowed({ country: 'CH', operatingMode: 'orders_only' }),
    ).toBe(false);
    tseStatus.isActive = () => true;
    expect(isTokensAllowed(de)).toBe(true);
    expect(operatingModeView(de).tokensAllowed).toBe(true);
    expect(isTokensAllowed({ ...de, operatingMode: 'cashless' })).toBe(false);
  });

  it('answers with the same codes as cash', () => {
    const code = (org: object) => {
      try {
        assertTokensAllowed(org);
        return null;
      } catch (e) {
        return (e as { response: { code: string; reason?: string } }).response;
      }
    };
    expect(code({ country: 'DE', operatingMode: 'orders_only' })).toMatchObject(
      {
        code: 'ORDER_ONLY_MODE',
      },
    );
    expect(code({ country: 'DE', operatingMode: 'cashless' })).toMatchObject({
      code: 'CASH_PAYMENTS_DISABLED',
      reason: 'PAYMENT_METHOD_NOT_ALLOWED_CASHLESS',
    });
    expect(code({ country: 'DE', operatingMode: 'full' })).toMatchObject({
      code: 'TSE_REQUIRED_FOR_TOKENS',
    });
    expect(code({ country: 'AT', operatingMode: 'full' })).toBeNull();
  });
});

describe('Wertmarken: Einzweck rules', () => {
  it('needs exactly one rate for all assigned articles; never for small businesses', () => {
    expect(
      singlePurposeProblem({
        vatRate: 19,
        vatExempt: false,
        restrictedRates: null,
      }),
    ).toBeNull();
    expect(
      singlePurposeProblem({
        vatRate: 19,
        vatExempt: false,
        restrictedRates: [19, 19],
      }),
    ).toBeNull();
    expect(
      singlePurposeProblem({
        vatRate: 19,
        vatExempt: false,
        restrictedRates: [19, 7],
      }),
    ).toMatchObject({
      reason: 'TOKEN_SINGLE_PURPOSE_MIXED_RATES',
      params: { rates: [19, 7] },
    });
    expect(
      singlePurposeProblem({
        vatRate: 7,
        vatExempt: false,
        restrictedRates: [19],
      }),
    ).toMatchObject({ reason: 'TOKEN_SINGLE_PURPOSE_MIXED_RATES' });
    expect(
      singlePurposeProblem({
        vatRate: 19,
        vatExempt: false,
        restrictedRates: [],
      }),
    ).toMatchObject({ reason: 'TOKEN_SINGLE_PURPOSE_NO_PRODUCTS' });
    expect(
      singlePurposeProblem({
        vatRate: null,
        vatExempt: false,
        restrictedRates: null,
      }),
    ).toMatchObject({ reason: 'TOKEN_SINGLE_PURPOSE_RATE_REQUIRED' });
    expect(
      singlePurposeProblem({
        vatRate: 19,
        vatExempt: true,
        restrictedRates: null,
      }),
    ).toMatchObject({ reason: 'TOKEN_SINGLE_PURPOSE_SMALL_BUSINESS' });
    // Unbekannt (Organisation ohne Angabe) gilt als steuerbefreit.
    expect(effectiveKind('single_purpose', undefined)).toBe('multi_purpose');
    expect(effectiveKind('single_purpose', false)).toBe('single_purpose');
  });

  it('eligibility: Einzweck only at its rate, article selection by product or category', () => {
    const item = (
      rate: number,
      product = 'p',
      category: string | null = null,
    ) => ({
      id: 'i',
      productId: product,
      categoryId: category,
      taxRate: rate,
      status: 'delivered',
    });
    expect(isItemEligible(drinks, item(19))).toBe(true);
    expect(isItemEligible(drinks, item(7))).toBe(false);
    expect(isItemEligible(multi, item(7))).toBe(true);
    expect(isItemEligible(beerOnly, item(19, 'bier'))).toBe(true);
    expect(isItemEligible(beerOnly, item(19, 'cola'))).toBe(false);
    expect(
      isItemEligible(
        { ...multi, eventId: 'e', allowedCategoryIds: ['cat'] },
        item(7, 'x', 'cat'),
      ),
    ).toBe(true);
    expect(isItemEligible(multi, { ...item(19), status: 'cancelled' })).toBe(
      false,
    );
  });
});

describe('Wertmarken: allocation over the orders of a checkout', () => {
  it('Mehrzweck covers goods, deposit and tip; the rest is money', () => {
    const a = order(
      'a',
      [{ id: 'bier', rate: 19, cents: 400, deposit: 200 }],
      100,
    );
    const result = allocateTokens([a], [{ type: multi, count: 3 }]);
    expect(result.totalByOrder.get('a')).toBe(600);
    expect(result.moneyDueCents).toBe(100);
    expect(result.excessCents).toBe(0);
  });

  it('restricted tokens first and only for their items; Mehrzweck takes the rest', () => {
    const a = order('a', [{ id: 'wurst', rate: 7, cents: 600 }]);
    const b = order('b', [{ id: 'bier', rate: 19, cents: 400, deposit: 200 }]);
    const result = allocateTokens(
      [a, b],
      [
        { type: multi, count: 2 },
        { type: drinks, count: 1 },
      ],
    );
    // Getraenkemarke (3 €) auf das Bier (nicht aufs Pfand), 2-€-Marken
    // zuerst auf die Wurst.
    expect(result.perOrder.get('b')?.get('drinks')).toBe(300);
    expect(result.perOrder.get('a')?.get('multi')).toBe(400);
    expect(result.moneyDueCents).toBe(200 + 300);
    expect(result.excessCents).toBe(0);
  });

  it('reports excess: overpayment vs. tokens that do not fit the articles', () => {
    const food = order('f', [{ id: 'wurst', rate: 7, cents: 300 }]);
    const notEligible = allocateTokens([food], [{ type: drinks, count: 1 }]);
    expect(notEligible.excessByType.get('drinks')).toBe(300);
    expect(notEligible.moneyDueCents).toBe(300);

    const beer = order('b', [{ id: 'bier', rate: 19, cents: 500 }]);
    const over = allocateTokens([beer], [{ type: multi, count: 3 }]);
    expect(over.excessCents).toBe(100);
    expect(over.moneyDueCents).toBe(0);

    const beerToken = allocateTokens(
      [order('c', [{ id: 'bier', rate: 19, cents: 450, product: 'bier' }])],
      [{ type: beerOnly, count: 1 }],
    );
    expect(beerToken.totalByOrder.get('c')).toBe(400);
  });

  it('snapshots per payment: fractional counts when a token spans two orders', () => {
    const types = new Map([[multi.id, multi]]);
    expect(paymentTokenLines(new Map([['multi', 300]]), types, false)).toEqual([
      {
        tokenTypeId: 'multi',
        name: '2-€-Marke',
        kind: 'multi_purpose',
        unitValue: 2,
        count: 1.5,
        amount: 3,
        vatRate: null,
      },
    ]);
    const single = new Map([[drinks.id, drinks]]);
    expect(
      paymentTokenLines(new Map([['drinks', 300]]), single, false)[0],
    ).toMatchObject({
      kind: 'single_purpose',
      vatRate: 19,
    });
    // Kleinunternehmer: immer Mehrzweck.
    expect(
      paymentTokenLines(new Map([['drinks', 300]]), single, true)[0],
    ).toMatchObject({
      kind: 'multi_purpose',
      vatRate: null,
    });
  });
});

/*
 * CHF-Rundung (Design §3): die positive Rundung gehoert zur Bestellung —
 * jede fuer die Bestellung gueltige Marke darf sie decken; Einzweckmarken
 * nur, wenn die Rundung zu ihrem Satz zaehlt.
 */
describe('Wertmarken: positive rounding of a CHF order', () => {
  const lg81: TokenTypeLike = {
    id: 'lg81',
    name: 'Leistungsgutschein 8,1',
    value: 1,
    kind: 'single_purpose',
    vatRate: 8.1,
  };
  const lg26: TokenTypeLike = { ...lg81, id: 'lg26', vatRate: 2.6 };
  const chBeer: TokenTypeLike = { ...beerOnly, value: 1 };

  function rounded(
    items: Parameters<typeof order>[1],
    roundingCents: number,
    roundingRate: number,
  ): TokenOrderInput {
    return {
      ...order('o', items, roundingCents),
      roundingCents,
      roundingRate,
    };
  }

  it('single-purpose tokens of the rounding rate pay goods 12.98 + rounding 0.02', () => {
    const o = rounded(
      [{ id: 'bier', rate: 8.1, cents: 1298, product: 'bier' }],
      2,
      8.1,
    );
    const result = allocateTokens([o], [{ type: lg81, count: 13 }]);
    expect(result.totalByOrder.get('o')).toBe(1300);
    expect(result.excessCents).toBe(0);
    expect(result.moneyDueCents).toBe(0);
  });

  it('article-restricted token whose articles are all on the order covers the rounding', () => {
    const o = rounded(
      [{ id: 'bier', rate: 8.1, cents: 1298, product: 'bier' }],
      2,
      8.1,
    );
    const result = allocateTokens([o], [{ type: chBeer, count: 13 }]);
    expect(result.totalByOrder.get('o')).toBe(1300);
    expect(result.moneyDueCents).toBe(0);
  });

  it('a token valid for none of the order goods does not pay the rounding', () => {
    const o = rounded(
      [{ id: 'wurst', rate: 8.1, cents: 1298, product: 'wurst' }],
      2,
      8.1,
    );
    expect(mayCoverRounding(chBeer, o)).toBe(false);
    const result = allocateTokens([o], [{ type: chBeer, count: 13 }]);
    expect(result.totalByOrder.get('o')).toBe(0);
    expect(result.excessCents).toBe(1300);
    expect(result.moneyDueCents).toBe(1300);
  });

  it('single-purpose tokens of another rate cover their goods but not the rounding', () => {
    // 2,6 %: 3,00; 8,1 %: 9,98 (groesster Anteil, traegt die Rundung).
    const o = rounded(
      [
        { id: 'wasser', rate: 2.6, cents: 300 },
        { id: 'bier', rate: 8.1, cents: 998 },
      ],
      2,
      8.1,
    );
    expect(mayCoverRounding(lg26, o)).toBe(false);
    expect(mayCoverRounding(lg81, o)).toBe(true);
    const result = allocateTokens(
      [o],
      [
        { type: lg26, count: 4 },
        { type: lg81, count: 10 },
      ],
    );
    expect(result.perOrder.get('o')?.get('lg26')).toBe(300);
    expect(result.perOrder.get('o')?.get('lg81')).toBe(1000);
    expect(result.excessByType.get('lg26')).toBe(100);
    expect(result.moneyDueCents).toBe(0);
  });

  it('without rounding (EUR) nothing changes: restricted tokens never cover the rest', () => {
    const o = order('o', [{ id: 'bier', rate: 19, cents: 400 }], 2);
    const result = allocateTokens([o], [{ type: drinks, count: 2 }]);
    expect(result.totalByOrder.get('o')).toBe(400);
    expect(result.moneyDueCents).toBe(2);
  });
});

describe('Wertmarken: VAT lines and receipts', () => {
  it('VAT lines only for Einzweck sales (and negative for Rücktausch)', () => {
    expect(
      tokenTaxLines(
        [
          { kind: 'multi_purpose', amount: 20, vatRate: null },
          { kind: 'single_purpose', amount: 30, vatRate: 19 },
        ],
        false,
      ),
    ).toEqual([{ rate: 19, gross: 30, tax: 4.79, net: 25.21 }]);
    expect(
      tokenTaxLines(
        [{ kind: 'single_purpose', amount: -6, vatRate: 19 }],
        false,
      ),
    ).toEqual([{ rate: 19, gross: -6, tax: -0.96, net: -5.04 }]);
    expect(
      tokenTaxLines(
        [{ kind: 'single_purpose', amount: 30, vatRate: 19 }],
        true,
      ),
    ).toEqual([]);
  });

  it('redemption receipt: „bezahlt mit Wertmarken“ and no second VAT on Einzweck goods', () => {
    const block = receiptTokenBlock(
      [
        {
          name: '2-€-Marke',
          kind: 'multi_purpose',
          unitValue: 2,
          count: 3,
          amount: 6,
        },
        {
          name: 'Getränkemarke',
          kind: 'single_purpose',
          unitValue: 3,
          count: 1,
          amount: 3,
          vatRate: 19,
        },
      ],
      false,
      EUR,
      'DE',
    );
    expect(block.tokens?.map((t) => t.label)).toEqual([
      '3 x 2,00 EUR 2-€-Marke',
      '1 x 3,00 EUR Getränkemarke',
    ]);
    expect(block.token_amount).toBe(9);
    expect(block.token_note).toContain('Mehrzweck');
    expect(block.token_note).toContain('Einzweck');
    const tax = withoutSinglePurposeTax(
      {
        tax_amount: 1.71,
        tax_lines: [
          { rate: 19, gross: 7, tax: 1.12, net: 5.88 },
          { rate: 7, gross: 9, tax: 0.59, net: 8.41 },
        ],
      },
      [
        {
          name: 'G',
          kind: 'single_purpose',
          unitValue: 3,
          count: 1,
          amount: 3,
          vatRate: 19,
        },
      ],
    );
    expect(tax.tax_lines?.[0]).toEqual({
      rate: 19,
      gross: 4,
      tax: 0.64,
      net: 3.36,
    });
    expect(tax.tax_amount).toBe(1.23);
    expect(receiptTokenBlock([], false, EUR, 'DE')).toEqual({});
  });

  it('token receipt data: „Wertmarken (Mehrzweck-Gutschein, nicht steuerbar)“, change, negative Rücktausch', () => {
    const sale = tokenTransactionPrintData(
      {
        id: 't',
        kind: 'sale',
        transactionNumber: 'W-20261111-0001',
        createdAt: new Date(),
        lines: [
          {
            tokenTypeId: 'a',
            name: '2-€-Marke',
            kind: 'multi_purpose',
            unitValue: 2,
            count: 10,
            amount: 20,
            vatRate: null,
          },
        ],
        totalAmount: 20,
        taxLines: [],
        paymentMethod: 'cash',
        amountReceived: 50,
        reason: null,
      },
      false,
      'DE',
    );
    expect(sale).toMatchObject({
      token_kind: 'sale',
      total: 20,
      change: 30,
      payment_label: 'Bar',
      items: [
        expect.objectContaining({
          count: 10,
          kind_label: 'Wertmarken (Mehrzweck-Gutschein, nicht steuerbar)',
        }),
      ],
    });
    const buyback = tokenTransactionPrintData(
      {
        id: 'b',
        kind: 'buyback',
        transactionNumber: 'W-20261111-0002',
        createdAt: new Date(),
        lines: [
          {
            tokenTypeId: 'g',
            name: 'Getränkemarke',
            kind: 'single_purpose',
            unitValue: 3,
            count: -2,
            amount: -6,
            vatRate: 19,
          },
        ],
        totalAmount: -6,
        taxLines: [{ rate: 19, gross: -6, tax: -0.96, net: -5.04 }],
        paymentMethod: 'cash',
        amountReceived: null,
        reason: 'Ende',
      },
      false,
      'DE',
    );
    expect(buyback).toMatchObject({
      total: -6,
      tax_amount: -0.96,
      reason: 'Ende',
      items: [
        expect.objectContaining({
          count: 2,
          total: -6,
          kind_label: 'Wertmarken (Einzweck-Gutschein, 19 % USt)',
        }),
      ],
    });
    expect(buyback.change).toBeUndefined();
  });
});

describe('Wertmarken: waiter settlement', () => {
  it('counts received tokens per type (not cash), token sales and Rücktausch move the drawer', () => {
    const totals = buildSettlementTotals({
      operatingMode: 'full',
      payments: [
        {
          method: 'cash',
          isTest: false,
          deviceId: 'd1',
          deviceName: 'Theke',
          count: 2,
          amount: 4,
          tip: 0,
        },
        {
          method: 'tokens',
          isTest: false,
          deviceId: 'd1',
          deviceName: 'Theke',
          count: 3,
          amount: 0,
          tip: 2,
        },
      ],
      refunds: [],
      pfandReturns: [],
      taken: [],
      items: [],
      tokenRedemptions: [
        {
          isTest: false,
          tokenTypeId: 'a',
          name: '2-€-Marke',
          unitValue: 2,
          count: 9,
          amount: 18,
        },
        {
          isTest: false,
          tokenTypeId: 'g',
          name: 'Getränkemarke',
          unitValue: 4,
          count: 1,
          amount: 4,
        },
        {
          isTest: true,
          tokenTypeId: 'a',
          name: '2-€-Marke',
          unitValue: 2,
          count: 5,
          amount: 10,
        },
      ],
      tokenTransactions: [
        {
          kind: 'sale',
          method: 'cash',
          isTest: false,
          deviceId: 'd2',
          deviceName: 'Zentralkasse',
          count: 50,
          amount: 100,
        },
        {
          kind: 'sale',
          method: 'card',
          isTest: false,
          deviceId: 'd2',
          deviceName: 'Zentralkasse',
          count: 10,
          amount: 20,
        },
        {
          kind: 'buyback',
          method: 'cash',
          isTest: false,
          deviceId: 'd2',
          deviceName: 'Zentralkasse',
          count: 3,
          amount: -6,
        },
      ],
    });
    expect(totals.payments?.total).toEqual({ count: 2, amount: 4 });
    expect(totals.tips).toBe(2);
    expect(totals.tokens).toEqual({
      received: { count: 10, amount: 22 },
      receivedByType: [
        {
          tokenTypeId: 'a',
          name: '2-€-Marke',
          unitValue: 2,
          count: 9,
          amount: 18,
        },
        {
          tokenTypeId: 'g',
          name: 'Getränkemarke',
          unitValue: 4,
          count: 1,
          amount: 4,
        },
      ],
      sold: { count: 60, amount: 120 },
      soldCash: 100,
      boughtBack: { count: 3, amount: 6 },
    });
    // Soll bar: 4 bar kassiert + 100 Marken bar verkauft − 6 Ruecktausch.
    expect(totals.cashExpected).toBe(98);
    expect(totals.cashByDevice).toEqual([
      { deviceId: 'd2', deviceName: 'Zentralkasse', amount: 94 },
      { deviceId: 'd1', deviceName: 'Theke', amount: 4 },
    ]);
  });
});

/*
 * Schweiz (Design §4a, MWST-Info 04 Ziff. 2.7.6): beide Arten wie in
 * Deutschland — Mehrzweck = Wertgutschein, Einzweck = Leistungsgutschein.
 */
describe('Wertmarken: Swiss terms (Wertgutschein / Leistungsgutschein)', () => {
  it('CH: single_purpose with a single rate is allowed; messages use the Swiss terms', () => {
    expect(
      singlePurposeProblem({
        vatRate: 8.1,
        vatExempt: false,
        restrictedRates: [8.1, 8.1],
        country: 'CH',
      }),
    ).toBeNull();
    const mixed = singlePurposeProblem({
      vatRate: 8.1,
      vatExempt: false,
      restrictedRates: [8.1, 2.6],
      country: 'CH',
    });
    expect(mixed).toMatchObject({
      reason: 'TOKEN_SINGLE_PURPOSE_MIXED_RATES',
      params: { rates: [8.1, 2.6], rate: 8.1 },
    });
    expect(mixed?.message).toContain('Leistungsgutschein');
    expect(mixed?.message).toContain('Wertgutschein');
    expect(mixed?.message).toContain('Beispiel 4');
    const exempt = singlePurposeProblem({
      vatRate: 8.1,
      vatExempt: true,
      restrictedRates: null,
      country: 'CH',
    });
    expect(exempt).toMatchObject({
      reason: 'TOKEN_SINGLE_PURPOSE_SMALL_BUSINESS',
    });
    expect(exempt?.message).toContain('Wertgutschein');
    expect(exempt?.message).not.toContain('Kleinunternehmer');
    const missing = singlePurposeProblem({
      vatRate: null,
      vatExempt: false,
      restrictedRates: null,
      country: 'CH',
    });
    expect(missing?.message).toContain('Leistungsgutschein');
    expect(missing?.message).not.toContain('19 %');
  });

  it('DE messages stay as today', () => {
    const de = singlePurposeProblem({
      vatRate: null,
      vatExempt: false,
      restrictedRates: null,
    });
    expect(de?.message).toBe(
      'Ein Einzweckgutschein braucht den einen Steuersatz, für den er gilt (z. B. 19 % für Getränke).',
    );
  });
});

/*
 * Schweizer Belege (Design §4a/§4b): Wertgutschein/Leistungsgutschein mit
 * „MWST“, keine deutschen Paragraphen; nicht eingetragene Organisationen
 * ohne jeden Steuerhinweis. Deutschland unveraendert.
 */
describe('Wertmarken: Swiss receipt wording', () => {
  const FORBIDDEN = /USt|UStG|Par\.|§|steuerbar|Mehrzweck|Einzweck/;

  const tx = (kind: 'sale' | 'buyback') => {
    const sign = kind === 'buyback' ? -1 : 1;
    return {
      id: 't',
      kind,
      transactionNumber: 'W-1',
      createdAt: new Date(),
      lines: [
        {
          tokenTypeId: 'a',
          name: 'Marke',
          kind: 'multi_purpose' as const,
          unitValue: 2,
          count: sign,
          amount: 2 * sign,
          vatRate: null,
        },
        {
          tokenTypeId: 'b',
          name: 'Menue',
          kind: 'single_purpose' as const,
          unitValue: 10,
          count: sign,
          amount: 10 * sign,
          vatRate: 8.1,
        },
      ],
      totalAmount: 12 * sign,
      taxLines: [],
      paymentMethod: 'cash',
      amountReceived: null,
      reason: null,
    };
  };

  const redeemed = [
    {
      name: 'Marke',
      kind: 'multi_purpose' as const,
      unitValue: 2,
      count: 1,
      amount: 2,
    },
    {
      name: 'Menue',
      kind: 'single_purpose' as const,
      unitValue: 10,
      count: 1,
      amount: 10,
      vatRate: 8.1,
    },
  ];

  const labels = (data: Record<string, unknown>) =>
    (data.items as { kind_label: string }[]).map((i) => i.kind_label);

  it('CH registered: Wertgutschein / Leistungsgutschein with MWST, no statute', () => {
    const sale = tokenTransactionPrintData(tx('sale'), false, 'CH');
    expect(labels(sale)).toEqual([
      'Wertmarken (Wertgutschein)',
      'Wertmarken (Leistungsgutschein, 8.1 % MWST)',
    ]);
    expect(sale.token_note).toBe(
      'Wertgutschein: Die MWST wird bei der Einloesung mit dem Satz der Ware abgerechnet.',
    );
    const buyback = tokenTransactionPrintData(tx('buyback'), false, 'CH');
    expect(buyback.token_note).toBe('Ruecktausch Wertgutschein: kein Umsatz.');
    expect(JSON.stringify([sale, buyback])).not.toMatch(FORBIDDEN);
  });

  it('CH not registered: no tax clause, no footnote', () => {
    for (const kind of ['sale', 'buyback'] as const) {
      const data = tokenTransactionPrintData(tx(kind), true, 'CH');
      expect(labels(data)).toEqual([
        'Wertmarken (Wertgutschein)',
        'Wertmarken (Leistungsgutschein)',
      ]);
      expect('token_note' in data).toBe(false);
      expect('vat_exempt_notice' in data).toBe(false);
      expect(JSON.stringify(data)).not.toMatch(FORBIDDEN);
    }
  });

  it('DE unchanged', () => {
    const sale = tokenTransactionPrintData(tx('sale'), false, 'DE');
    expect(labels(sale)).toEqual([
      'Wertmarken (Mehrzweck-Gutschein, nicht steuerbar)',
      'Wertmarken (Einzweck-Gutschein, 8.1 % USt)',
    ]);
    expect(sale.token_note).toBe(
      'Mehrzweck-Gutschein (§ 3 Abs. 15 UStG): Die USt entsteht bei der Einloesung mit dem Satz der Ware.',
    );
    const buyback = tokenTransactionPrintData(tx('buyback'), false, 'DE');
    expect(buyback.token_note).toBe(
      'Ruecktausch Mehrzweck-Gutschein: kein Umsatz.',
    );
    expect(labels(tokenTransactionPrintData(tx('sale'), true, null))).toEqual([
      'Wertmarken (Mehrzweck-Gutschein, nicht steuerbar)',
      'Wertmarken (Mehrzweck-Gutschein, nicht steuerbar)',
    ]);
  });

  it('order receipt paid with tokens: Swiss note for registered CH orgs', () => {
    expect(receiptTokenBlock(redeemed, false, EUR, 'CH').token_note).toBe(
      'Wertmarken (Wertgutschein): MWST mit dieser Einloesung. Leistungsgutscheine: MWST bereits beim Kauf ausgewiesen.',
    );
    const notRegistered = receiptTokenBlock(redeemed, true, EUR, 'CH');
    expect('token_note' in notRegistered).toBe(false);
    expect(JSON.stringify(notRegistered)).not.toMatch(FORBIDDEN);
    // Deutschland unveraendert (auch ohne Land).
    const de =
      'Wertmarken (Mehrzweck-Gutschein): USt mit dieser Einloesung. Einzweck-Wertmarken: USt bereits beim Kauf der Marken ausgewiesen.';
    expect(receiptTokenBlock(redeemed, false, EUR, 'DE').token_note).toBe(de);
    expect(receiptTokenBlock(redeemed, false, EUR, null).token_note).toBe(de);
  });
});
