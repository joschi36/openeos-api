import {
  amountBlocks,
  blocksToText,
  receiptBlocks,
} from '../receipts/receipt-blocks';
import { receiptDocumentFromPayload } from '../receipts/receipt-document';
import { OrderItemStatus } from '../../database/entities/order-item.entity';
import { orderComposition, tipByRate } from '../refunds/refund-calc';
import type { OrderItem } from '../../database/entities/order-item.entity';
import { DE_VAT_RULES, vatRulesFor } from '../../common/vat/country-vat-rules';
import {
  VAT_EXEMPT_NOTICE,
  buildReceiptTax,
  orderTaxTotal,
  printableItemRate,
  receiptTaxLabel,
  vatExemptNotice,
  VAT_EXEMPT_NOTICE_NEUTRAL,
} from './receipt-tax.util';

/**
 * Trinkgeld und Kleinunternehmer auf dem Bon (Steuerberater 2026-11-10,
 * Fragen 3–5 und 9).
 */
describe('tipByRate (Trinkgeld je Satz nach Nettoentgelten)', () => {
  it('splits 1,00 € onto 19 %/7 % by net amounts, rounding rest on the largest share', () => {
    const shares = tipByRate(
      new Map([
        [19, 900],
        [7, 290],
      ]),
      100,
    );
    expect(Object.fromEntries(shares)).toEqual({ 19: 74, 7: 26 });
  });

  it('keeps the sign for refunds and sums up exactly', () => {
    const shares = tipByRate(
      new Map([
        [19, 333],
        [7, 333],
        [0, 334],
      ]),
      -101,
    );
    expect([...shares.values()].reduce((a, b) => a + b, 0)).toBe(-101);
    expect([...shares.values()].every((v) => v <= 0)).toBe(true);
  });

  it('single rate takes everything; no goods → fallback shares, else 19 %', () => {
    expect(Object.fromEntries(tipByRate(new Map([[7, 500]]), 50))).toEqual({
      7: 50,
    });
    expect(
      Object.fromEntries(tipByRate(new Map(), 50, new Map([[7, 1]]))),
    ).toEqual({ 7: 50 });
    expect(Object.fromEntries(tipByRate(new Map(), 50))).toEqual({ 19: 50 });
  });
});

describe('buildReceiptTax with tips', () => {
  const items = [
    { totalPrice: 9, taxRate: 19, status: OrderItemStatus.PENDING },
    { totalPrice: 2.9, taxRate: 7, status: OrderItemStatus.PENDING },
  ];

  it('club tip raises VAT at the goods rates', () => {
    const tax = buildReceiptTax(items as never, 0, false, DE_VAT_RULES, {
      amount: 1,
      toClub: true,
    });
    expect(tax.tax_lines).toEqual([
      { rate: 19, gross: 9.74, tax: 1.56, net: 8.18 },
      { rate: 7, gross: 3.16, tax: 0.21, net: 2.95 },
    ]);
  });

  it('employee tip (TrinkgeldAN) does not', () => {
    const tax = buildReceiptTax(items as never, 0, false, DE_VAT_RULES, {
      amount: 1,
      toClub: false,
    });
    expect(tax.tax_lines?.map((l) => l.gross)).toEqual([9, 2.9]);
  });

  it('Kleinunternehmer: no VAT lines, but the § 19 notice', () => {
    expect(
      buildReceiptTax(items as never, 0, undefined, DE_VAT_RULES, {
        amount: 1,
        toClub: true,
      }),
    ).toEqual({});
    expect(vatExemptNotice(undefined, 'DE')).toEqual({
      vat_exempt_notice: VAT_EXEMPT_NOTICE,
    });
    expect(vatExemptNotice(true, 'DE').vat_exempt_notice).toContain('§ 19');
    expect(vatExemptNotice(false, 'DE')).toEqual({});
  });

  it('outside Germany (except CH): neutral notice without German law', () => {
    expect(vatExemptNotice(true, 'DE').vat_exempt_notice).toContain('§ 19');
    expect(vatExemptNotice(true, null).vat_exempt_notice).toContain('§ 19');
    expect(vatExemptNotice(true, 'NL')).toEqual({
      vat_exempt_notice: VAT_EXEMPT_NOTICE_NEUTRAL,
    });
    expect(VAT_EXEMPT_NOTICE_NEUTRAL).not.toMatch(/§|UStG/);
    expect(vatExemptNotice(false, 'NL')).toEqual({});
  });

  it('decimal rates (CH 8.1 %) get their own line', () => {
    const result = buildReceiptTax(
      [
        {
          totalPrice: 10.81,
          taxRate: '8.10',
          status: OrderItemStatus.PENDING,
          quantity: 1,
        },
        {
          totalPrice: 5.13,
          taxRate: 2.6,
          status: OrderItemStatus.PENDING,
          quantity: 1,
        },
      ] as never,
      0,
      false,
      vatRulesFor('CH'),
    );
    expect(result.tax_lines).toEqual([
      { rate: 8.1, net: 10, tax: 0.81, gross: 10.81 },
      { rate: 2.6, net: 5, tax: 0.13, gross: 5.13 },
    ]);
  });
});

describe('digital receipt (same payload as the printed one)', () => {
  it('shows the tip and the § 19 notice', () => {
    const doc = receiptDocumentFromPayload(
      {
        order_number: '7',
        items: [],
        total: 10,
        tip_amount: 1,
        vat_exempt_notice: VAT_EXEMPT_NOTICE,
      },
      { showWaiter: false },
    );
    const blocks = amountBlocks(doc);
    expect(blocks).toContainEqual({
      type: 'row',
      label: 'Trinkgeld',
      value: expect.stringContaining('1,00') as unknown,
    });
    expect(blocks).toContainEqual({ type: 'center', text: VAT_EXEMPT_NOTICE });
  });
});

/*
 * Laenderregeln (Design §4a): Schweizer Organisationen rechnen Pfand und
 * Trinkgeld nicht in die MWST, steuerbefreite Positionen tragen keinen
 * Satz. Ohne `rules` gilt Deutschland (alle bestehenden Aufrufer).
 */
describe('buildReceiptTax with country VAT rules', () => {
  const CH = vatRulesFor('CH');
  const DE = vatRulesFor('DE');
  // Bier 5,00 zu 8,1 % plus Pfand 2,00 (Pfandart mit Satz 8,1).
  const beerWithPfand = [
    {
      totalPrice: 5,
      taxRate: 8.1,
      quantity: 1,
      depositAmount: 2,
      depositTaxRate: 8.1,
      status: OrderItemStatus.PENDING,
    },
  ];

  it('CH: Pfand is not consideration — one 8.1 line over the beer only', () => {
    const tax = buildReceiptTax(
      beerWithPfand as never,
      0,
      false,
      CH,
      null,
      null,
    );
    expect(tax).toEqual({
      // 5,00 * 8,1 / 108,1 = 0,37
      tax_amount: 0.37,
      tax_rate: 8.1,
      tax_lines: [{ rate: 8.1, gross: 5, tax: 0.37, net: 4.63 }],
    });
    expect(orderTaxTotal(beerWithPfand as never, 0, false, CH, null)).toBe(
      0.37,
    );
  });

  it('DE (explicit or default): Pfand at its type rate as today', () => {
    const de = buildReceiptTax(
      beerWithPfand as never,
      0,
      false,
      DE,
      null,
      null,
    );
    expect(de.tax_lines).toEqual([
      // 7,00 * 8,1 / 108,1 = 0,52
      { rate: 8.1, gross: 7, tax: 0.52, net: 6.48 },
    ]);
    expect(
      buildReceiptTax(beerWithPfand as never, 0, false, DE_VAT_RULES),
    ).toEqual(de);
    expect(orderTaxTotal(beerWithPfand as never, 0, false, DE_VAT_RULES)).toBe(
      0.52,
    );
  });

  it('CH: a tip (even to the club) stays outside VAT; DE unchanged', () => {
    const items = [
      { totalPrice: 9, taxRate: 19, status: OrderItemStatus.PENDING },
      { totalPrice: 2.9, taxRate: 7, status: OrderItemStatus.PENDING },
    ];
    const tip = { amount: 1, toClub: true };
    const ch = buildReceiptTax(items as never, 0, false, CH, tip, null);
    expect(ch.tax_lines?.map((l) => l.gross)).toEqual([9, 2.9]);
    const de = buildReceiptTax(items as never, 0, false, DE, tip, null);
    expect(de.tax_lines?.map((l) => l.gross)).toEqual([9.74, 3.16]);
  });

  it('CH: an exempt item (rate 0) gets no tax line and no tax_rate 0', () => {
    const items = [
      { totalPrice: 5, taxRate: 8.1, status: OrderItemStatus.PENDING },
      { totalPrice: 10, taxRate: 0, status: OrderItemStatus.PENDING },
    ];
    const tax = buildReceiptTax(items as never, 0, false, CH, null, null);
    expect(tax.tax_lines?.map((l) => l.rate)).toEqual([8.1]);
    expect(tax.tax_rate).toBe(8.1);

    const onlyExempt = buildReceiptTax(
      [items[1]] as never,
      0,
      false,
      CH,
      null,
      null,
    );
    expect(onlyExempt).toEqual({});
    expect('tax_rate' in onlyExempt).toBe(false);
  });

  it('a service fee keeps its own line under CH rules', () => {
    const tax = buildReceiptTax(beerWithPfand as never, 0, false, CH, null, {
      amount: 1,
      rate: 8.1,
    });
    expect(tax.tax_lines).toEqual([
      // 5,00 + 1,00 = 6,00 * 8,1 / 108,1 = 0,45
      { rate: 8.1, gross: 6, tax: 0.45, net: 5.55 },
    ]);
  });
});

describe('printableItemRate', () => {
  it('CH: an exempt line (rate 0) prints no rate; taxed lines print theirs', () => {
    const CH = vatRulesFor('CH');
    expect(printableItemRate(0, CH)).toBeUndefined();
    expect(printableItemRate('0.00', CH)).toBeUndefined();
    expect(printableItemRate(8.1, CH)).toBe(8.1);
    expect(printableItemRate('2.60', CH)).toBe(2.6);
  });

  it('DE prints every rate including 0 as today', () => {
    expect(printableItemRate(0, vatRulesFor('DE'))).toBe(0);
    expect(printableItemRate(19, vatRulesFor('DE'))).toBe(19);
  });
});

/*
 * Schweizer Belege (Design §4b): der § 19-Hinweis ist deutsches Recht, eine
 * nicht eingetragene Schweizer Organisation darf gar nicht auf die MWST
 * hinweisen (Art. 27 MWSTG). Eingetragene drucken „MWST“ und ihre Nummer.
 */
describe('Swiss receipt content', () => {
  it('prints the § 19 notice only for German organizations, none in CH', () => {
    expect(vatExemptNotice(true, 'CH')).toEqual({});
    expect(vatExemptNotice(undefined, 'ch')).toEqual({});
    // Andere Laender: neutraler Hinweis ohne deutsches Recht.
    expect(vatExemptNotice(true, 'AT')).toEqual({
      vat_exempt_notice: VAT_EXEMPT_NOTICE_NEUTRAL,
    });
    expect(vatExemptNotice(true, 'DE')).toEqual({
      vat_exempt_notice: VAT_EXEMPT_NOTICE,
    });
    // Ohne Land (Bestand): deutsch wie bisher.
    expect(vatExemptNotice(true, null)).toEqual({
      vat_exempt_notice: VAT_EXEMPT_NOTICE,
    });
    expect(vatExemptNotice(false, 'CH')).toEqual({});
  });

  it('labels the tax MWST in Switzerland, MwSt elsewhere', () => {
    expect(receiptTaxLabel('CH')).toBe('MWST');
    expect(receiptTaxLabel('ch')).toBe('MWST');
    expect(receiptTaxLabel('DE')).toBe('MwSt');
    expect(receiptTaxLabel(null)).toBe('MwSt');
    expect(receiptTaxLabel(undefined)).toBe('MwSt');
  });

  it('digital receipt of a VAT-registered CH org: MWST number in the header, MWST rows', () => {
    const doc = receiptDocumentFromPayload(
      {
        order_number: '7',
        currency_code: 'CHF',
        organization: {
          name: 'FC Muster',
          vat_number: 'CHE-123.456.789 MWST',
        },
        items: [{ quantity: 1, name: 'Bier', total: 5 }],
        tax_lines: [{ rate: 8.1, net: 4.63, tax: 0.37, gross: 5 }],
        tax_label: 'MWST',
        total: 5,
      },
      { showWaiter: false },
    );
    const text = blocksToText(receiptBlocks(doc)).replace(/\u00a0/g, ' ');
    const lines = text.split('\n');
    expect(lines.indexOf('CHE-123.456.789 MWST')).toBeGreaterThan(-1);
    expect(lines.indexOf('CHE-123.456.789 MWST')).toBeLessThan(
      lines.findIndex((l) => l.startsWith('Bestellung #')),
    );
    // Satz mit dem Betrag, auf den er sich bezieht (Design §4b).
    expect(text).toContain('enth. MWST 8,1 % auf CHF 5.00:');
    expect(text).not.toContain('MwSt');
  });

  it('digital receipt in Germany: tax rows without the base amount, as before', () => {
    const doc = receiptDocumentFromPayload(
      {
        order_number: '7',
        items: [{ quantity: 1, name: 'Bier', total: 11.9 }],
        tax_lines: [
          { rate: 19, net: 10, tax: 1.9, gross: 11.9 },
          { rate: 7, net: 5, tax: 0.35, gross: 5.35 },
        ],
        tax_label: 'MwSt',
        total: 17.25,
      },
      { showWaiter: false },
    );
    const text = blocksToText(receiptBlocks(doc)).replace(/\u00a0/g, ' ');
    expect(text).toContain('enth. MwSt 19 %:');
    expect(text).toContain('enth. MwSt 7 %:');
    expect(text).not.toContain(' auf ');
  });

  it('digital receipt of a non-registered CH org mentions no VAT at all', () => {
    const doc = receiptDocumentFromPayload(
      {
        order_number: '7',
        currency_code: 'CHF',
        organization: { name: 'FC Muster' },
        items: [{ quantity: 1, name: 'Bier', total: 5 }],
        tax_label: 'MWST',
        ...vatExemptNotice(true, 'CH'),
        total: 5,
      },
      { showWaiter: false },
    );
    const text = blocksToText(receiptBlocks(doc));
    expect(text).not.toMatch(/MWST|MwSt|UStG/);
  });

  it('digital receipt without tax_label (DE, stored payloads) keeps „MwSt“', () => {
    const doc = receiptDocumentFromPayload(
      {
        order_number: '7',
        items: [],
        tax_lines: [{ rate: 19, net: 10, tax: 1.9, gross: 11.9 }],
        total: 11.9,
      },
      { showWaiter: false },
    );
    expect(amountBlocks(doc)).toContainEqual({
      type: 'row',
      label: 'enth. MwSt 19 %',
      value: expect.stringContaining('1,90') as unknown,
    });
  });
});

/*
 * Rundungszeile (CHF 0.05): Bon/`taxTotal` und Erstattung
 * (`orderComposition`) ordnen sie demselben Satz zu — dem groessten
 * Warenanteil (Pfand und Gebuehr zaehlen nicht, Gleichstand: erste
 * Position).
 */
describe('rounding allocation: receipt tax = orderComposition', () => {
  const ch = vatRulesFor('CH');

  function goods(totalPrice: number, taxRate: number) {
    return {
      quantity: 1,
      unitPrice: totalPrice,
      optionsPrice: 0,
      totalPrice,
      taxRate,
      status: OrderItemStatus.PENDING,
      depositAmount: 0,
    } as unknown as OrderItem;
  }

  /** Satz, dem die Rundung jeweils zugeordnet wurde. */
  function roundedRates(
    items: OrderItem[],
    fee: { amount: number; rate: number } | null,
    rounding: number,
  ) {
    const plain = buildReceiptTax(items, 0, false, ch, null, fee);
    const withRounding = buildReceiptTax(
      items,
      0,
      false,
      ch,
      null,
      fee,
      rounding,
    );
    const receiptRate = withRounding.tax_lines?.find((line) => {
      const before = plain.tax_lines?.find((l) => l.rate === line.rate);
      return Math.round((line.gross - (before?.gross ?? 0)) * 100) !== 0;
    })?.rate;

    const goodsTotal = items.reduce((s, i) => s + Number(i.totalPrice), 0);
    const total = goodsTotal + (fee?.amount ?? 0) + rounding;
    const composition = orderComposition(items, {
      discountAmount: 0,
      tipAmount: 0,
      total,
      serviceFee: fee?.amount ?? 0,
      serviceFeeTaxRate: fee?.rate ?? null,
    });
    const refundRate = [...composition.goods.entries()].find(
      ([rate, value]) => {
        const itemsCents = items
          .filter((i) => Number(i.taxRate) === rate)
          .reduce((s, i) => s + Math.round(Number(i.totalPrice) * 100), 0);
        const feeCents =
          fee && fee.rate === rate ? Math.round(fee.amount * 100) : 0;
        return value - itemsCents - feeCents !== 0;
      },
    )?.[0];
    return { receiptRate, refundRate };
  }

  it('fee is the largest share: rounding still goes to the largest goods rate', () => {
    // Ware 3,00 @ 2,6; Gebuehr 5,00 @ 8,1.
    const rates = roundedRates([goods(3, 2.6)], { amount: 5, rate: 8.1 }, 0.02);
    expect(rates).toEqual({ receiptRate: 2.6, refundRate: 2.6 });
  });

  it('fee tips the balance: goods alone decide', () => {
    // 8,1: Ware 4,00 + Gebuehr 2,00 = 6,00; 2,6: Ware 5,00.
    const rates = roundedRates(
      [goods(4, 8.1), goods(5, 2.6)],
      { amount: 2, rate: 8.1 },
      -0.02,
    );
    expect(rates).toEqual({ receiptRate: 2.6, refundRate: 2.6 });
  });

  it('exact tie: the rate of the first item wins (not the higher rate)', () => {
    const rates = roundedRates([goods(5, 2.6), goods(5, 8.1)], null, 0.02);
    expect(rates).toEqual({ receiptRate: 2.6, refundRate: 2.6 });
  });
});
