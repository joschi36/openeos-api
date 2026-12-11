import { buildVatReport, roundingCentsByRate, tipsForVat } from './vat-report';

describe('buildVatReport (Umsatzsteuer je Satz)', () => {
  const sales = {
    // Cent: Ware 19 % 100,00 / 7 % 53,50; Pfand 19 % 20,00, Bestand 0 % 4,00
    goodsByRate: new Map([
      [19, 10000],
      [7, 5350],
    ]),
    depositsByRate: new Map([
      [19, 2000],
      [0, 400],
    ]),
  };

  it('shows goods, deposits and deposit returns per rate with contained VAT', () => {
    const report = buildVatReport({
      vatExempt: false,
      sales,
      goodwillRefunds: [
        // Kulanz: 10,00 Ware 19 % und 2,00 Pfand 19 %
        { goods: { '19': 1000 }, pfand: 200, pfandByRate: { '19': 200 } },
        // alte Erstattung ohne Satz fuer Pfand
        { goods: {}, pfand: 200 },
      ],
      pfandReturnLines: [
        { unitAmount: 2, quantity: 4, vatRate: 19 },
        { unitAmount: 2, quantity: 1 },
      ],
    });
    expect(report.rows).toEqual([
      {
        rate: 19,
        goods: 90,
        deposits: 18,
        depositReturns: -8,
        tips: 0,
        singlePurposeTokens: 0,
        gross: 100,
        tax: 15.97,
        net: 84.03,
      },
      {
        rate: 7,
        goods: 53.5,
        deposits: 0,
        depositReturns: 0,
        tips: 0,
        singlePurposeTokens: 0,
        gross: 53.5,
        tax: 3.5,
        net: 50,
      },
      {
        rate: 0,
        goods: 0,
        deposits: 2,
        depositReturns: -2,
        tips: 0,
        singlePurposeTokens: 0,
        gross: 0,
        tax: 0,
        net: 0,
      },
    ]);
    expect(report.total).toEqual({
      goods: 143.5,
      deposits: 20,
      depositReturns: -10,
      tips: 0,
      singlePurposeTokens: 0,
      gross: 153.5,
      tax: 19.47,
      net: 134.03,
    });
  });

  it('Kleinunternehmer: everything at 0 % without VAT', () => {
    const report = buildVatReport({
      vatExempt: true,
      sales,
      goodwillRefunds: [],
      pfandReturnLines: [{ unitAmount: 2, quantity: 1, vatRate: 19 }],
    });
    expect(report.vatExempt).toBe(true);
    expect(report.rows).toEqual([
      {
        rate: 0,
        goods: 153.5,
        deposits: 24,
        depositReturns: -2,
        tips: 0,
        singlePurposeTokens: 0,
        gross: 175.5,
        tax: 0,
        net: 175.5,
      },
    ]);
  });

  it('club tips (TrinkgeldAG) count as consideration at the goods rates; employee tips are informational', () => {
    const report = buildVatReport({
      vatExempt: false,
      sales: {
        goodsByRate: new Map([
          [19, 900],
          [7, 290],
        ]),
        depositsByRate: new Map(),
      },
      goodwillRefunds: [],
      pfandReturnLines: [],
      tips: {
        clubByRate: new Map([
          [19, 74],
          [7, 26],
        ]),
        employeeCents: 150,
      },
    });
    expect(report.rows.map((r) => [r.rate, r.tips, r.gross, r.tax])).toEqual([
      [19, 0.74, 9.74, 1.56],
      [7, 0.26, 3.16, 0.21],
    ]);
    expect(report.total.tips).toBe(1);
    expect(report.employeeTips).toBe(1.5);
  });

  it('Kleinunternehmer: club tips count to the 0 % turnover (Gesamtumsatz), no VAT', () => {
    const report = buildVatReport({
      vatExempt: true,
      sales: { goodsByRate: new Map([[19, 900]]), depositsByRate: new Map() },
      goodwillRefunds: [],
      pfandReturnLines: [],
      tips: { clubByRate: new Map([[19, 100]]), employeeCents: 0 },
    });
    expect(report.rows).toEqual([
      expect.objectContaining({ rate: 0, tips: 1, gross: 10, tax: 0 }),
    ]);
  });

  it('Switzerland: Pfand is not consideration — no deposits, returns or Pfand refunds in the VAT figures', () => {
    const report = buildVatReport({
      vatExempt: false,
      pfandTaxable: false,
      sales: {
        goodsByRate: new Map([[8.1, 2000]]),
        depositsByRate: new Map([[0, 400]]),
      },
      goodwillRefunds: [
        { goods: { '8.1': 500 }, pfand: 200, pfandByRate: { '0': 200 } },
      ],
      pfandReturnLines: [{ unitAmount: 2, quantity: 3, vatRate: 0 }],
    });
    expect(report.rows).toEqual([
      {
        rate: 8.1,
        goods: 15,
        deposits: 0,
        depositReturns: 0,
        tips: 0,
        singlePurposeTokens: 0,
        gross: 15,
        tax: 1.12,
        net: 13.88,
      },
    ]);
    expect(report.total.deposits).toBe(0);
    expect(report.total.depositReturns).toBe(0);
  });
});

describe('tipsForVat', () => {
  const orders = [
    {
      goods: new Map([
        [19, 900],
        [7, 290],
      ]),
      tip: 250,
      employee: 150,
    },
  ];

  it('Germany: club tips at the goods rates, employee tips informational (unchanged)', () => {
    const { clubByRate, employeeCents } = tipsForVat(orders, true);
    expect([...clubByRate]).toEqual([
      // Verhaeltnis der Nettoentgelte (wie `tipByRate`)
      [19, 74],
      [7, 26],
    ]);
    expect(employeeCents).toBe(150);
  });

  it('Switzerland: no tip is consideration (BI 08 Ziff. 8.3) — all informational', () => {
    const { clubByRate, employeeCents } = tipsForVat(orders, false);
    expect(clubByRate.size).toBe(0);
    expect(employeeCents).toBe(250);
  });
});

describe('roundingCentsByRate', () => {
  it('puts each order rounding at its largest goods share (like the receipt)', () => {
    const at = new Date('2026-12-01T12:00:00Z');
    const map = roundingCentsByRate([
      // 7,11 @ 8,1 % > 5,22 @ 2,6 % → +0,02 bei 8,1 %
      {
        orderId: 'a',
        rounding: '0.02',
        discount: '0',
        rate: '8.1',
        totalPrice: '7.11',
        createdAt: at,
        itemId: '1',
      },
      {
        orderId: 'a',
        rounding: '0.02',
        discount: '0',
        rate: '2.6',
        totalPrice: '5.22',
        createdAt: at,
        itemId: '2',
      },
      // Gleichstand: erste Position (2,6 %) traegt −0,02
      {
        orderId: 'b',
        rounding: '-0.02',
        discount: null,
        rate: '2.6',
        totalPrice: '4.00',
        createdAt: at,
        itemId: '3',
      },
      {
        orderId: 'b',
        rounding: '-0.02',
        discount: null,
        rate: '8.1',
        totalPrice: '4.00',
        createdAt: at,
        itemId: '4',
      },
      {
        orderId: 'c',
        rounding: '0.01',
        discount: '0',
        rate: '8.1',
        totalPrice: '1.00',
        createdAt: at,
        itemId: '5',
      },
    ]);
    expect([...map].sort((x, y) => y[0] - x[0])).toEqual([
      [8.1, 3],
      [2.6, -2],
    ]);
  });
});
