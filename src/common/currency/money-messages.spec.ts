import type { Order, OrderItem } from '../../database/entities';
import { printableText } from '../../modules/receipts/hospitality';
import {
  blocksToText,
  receiptBlocks,
} from '../../modules/receipts/receipt-blocks';
import {
  euro,
  receiptDocumentFromPayload,
} from '../../modules/receipts/receipt-document';
import { shopMailAmount } from '../../modules/events/events-shop-checkout.controller';
import { formatMoney as notificationAmount } from '../../modules/event-notifications/event-notification-mails';
import { receiptTokenBlock } from '../../modules/print-jobs/receipt-tax.util';
import { RefundsService } from '../../modules/refunds/refunds.service';
import {
  tokenNotEligibleError,
  tokenOverpaymentError,
} from '../../modules/tokens/token-rules';
import { orderData } from '../../modules/webhooks/webhook-payloads';
import { currencyOf, formatAmount, orgCurrency } from './index';

const CHF = orgCurrency({ settings: { currency: 'CHF' } });
const EUR = orgCurrency({ settings: { currency: 'EUR' } });

const messageOf = (error: { getResponse(): unknown }): string =>
  (error.getResponse() as { message: string }).message;

describe('Geld in Meldungen nach Organisationswaehrung', () => {
  it('Marken: Ueberzahlung und nicht anrechenbarer Rest', () => {
    expect(messageOf(tokenOverpaymentError(200, CHF))).toContain('CHF 2.00');
    expect(messageOf(tokenOverpaymentError(200, EUR))).toContain('2,00 €');
    expect(messageOf(tokenNotEligibleError(['A'], 200, CHF))).toContain(
      'CHF 2.00',
    );
    expect(messageOf(tokenNotEligibleError(['A'], 200, EUR))).toContain(
      '2,00 €',
    );
  });

  it('Erstattung: Hoechstbetrag', () => {
    const exceeds = (
      RefundsService.prototype as unknown as {
        exceeds: (held: number, c: typeof CHF) => { getResponse(): unknown };
      }
    ).exceeds;
    expect(messageOf(exceeds(500, CHF))).toContain('CHF 5.00');
    expect(messageOf(exceeds(500, EUR))).toContain('5,00 €');
  });

  it('Webhook: currency der Organisation', () => {
    const order = {
      id: 'o1',
      subtotal: '1',
      taxTotal: '0',
      total: '1',
      paidAmount: '1',
      tipAmount: '0',
      discountAmount: '0',
      refundedAmount: '0',
      pfandTotal: '0',
    } as unknown as Order;
    const opts = { ordersOnly: false, includeGuestData: false };
    expect(
      orderData(order, [] as OrderItem[], { ...opts, currency: 'CHF' }),
    ).toMatchObject({ currency: 'CHF' });
    expect(orderData(order, [] as OrderItem[], opts)).toMatchObject({
      currency: 'EUR',
    });
  });

  it('Beleg: Summe mit Waehrung der Organisation', () => {
    const payload = (currency?: string) => ({
      order_id: 'o-1',
      order_number: '1',
      items: [{ quantity: 1, name: 'Wurst', total: 12.5 }],
      subtotal: 12.5,
      total: 12.5,
      payment_method: 'cash',
      payment_label: 'Bar',
      currency_code: currency,
    });
    const text = (currency?: string) =>
      blocksToText(
        receiptBlocks(
          receiptDocumentFromPayload(payload(currency), { showWaiter: false }),
        ),
      );
    // Zahl und Zeichen mit U+00A0 (wie bisher Intl de-DE).
    expect(text('CHF')).toContain('CHF\u00a012.50');
    expect(text()).toContain('12,50\u00a0€');
  });

  it('Beleg: Waehrungscode und Definition im Druckauftrag kollidieren nicht', () => {
    const doc = (payload: Record<string, unknown>) =>
      receiptDocumentFromPayload(
        { order_number: '1', items: [], total: 1, ...payload },
        { showWaiter: false },
      ).currency;
    expect(doc({ currency_code: 'CHF', currency: CHF })).toBe('CHF');
    // Nur die Definition (z. B. nach dem Zusammenfuehren im Auftrag).
    expect(doc({ currency: CHF })).toBe('CHF');
    expect(doc({})).toBe('EUR');
  });

  it('Wertmarken-Zeile und Bondruck in ASCII', () => {
    const lines = [
      {
        name: 'Marke',
        kind: 'multi_purpose' as const,
        unitValue: 2,
        count: 3,
        amount: 6,
      },
    ];
    expect(receiptTokenBlock(lines, false, CHF, 'CH').tokens?.[0].label).toBe(
      '3 x CHF 2.00 Marke',
    );
    expect(
      receiptTokenBlock(lines, false, currencyOf('EUR'), 'DE').tokens?.[0]
        .label,
    ).toBe('3 x 2,00 EUR Marke');
    expect(printableText('Summe: 12,50 €')).toBe('Summe: 12,50 EUR');
    expect(printableText('Summe: CHF 12.50', 'CHF')).toBe('Summe: CHF 12.50');
    expect(currencyOf('CHF').ascii).toBe('CHF');
  });

  it('Betrag ohne Zeichen nutzt die Trennzeichen der Waehrung', () => {
    expect(formatAmount(12.5, EUR)).toBe('12,50');
    expect(formatAmount(12.5, CHF)).toBe('12.50');
    expect(formatAmount(-1234.5, CHF)).toBe("-1'234.50");
  });

  it('EUR wie bisher Intl de-DE (U+00A0): digitaler Beleg, Shop-Bestaetigung, Veranstaltungs-Mails', () => {
    const intl = (value: number) =>
      new Intl.NumberFormat('de-DE', {
        style: 'currency',
        currency: 'EUR',
      }).format(value);
    for (const value of [0, 0.5, 12.5, -2, 1234.5, 1000000]) {
      expect(euro(value, 'EUR')).toBe(intl(value));
      expect(euro(value, null)).toBe(intl(value));
      expect(shopMailAmount(value, 'EUR')).toBe(intl(value));
      expect(notificationAmount(value, 'EUR')).toBe(intl(value));
    }
    expect(euro(12.5, 'CHF')).toBe('CHF\u00a012.50');
    expect(shopMailAmount(1234.5, 'CHF')).toBe("CHF\u00a01'234.50");
    // Gedruckt wird ein normales Leerzeichen.
    expect(printableText(euro(12.5, 'EUR'))).toBe('12,50 EUR');
    expect(printableText(euro(12.5, 'CHF'), 'CHF')).toBe('CHF 12.50');
  });
});
