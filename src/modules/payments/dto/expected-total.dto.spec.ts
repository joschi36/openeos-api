import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { DeviceOrderPaymentDto } from '../../devices/dto/create-device-order.dto';
import { BatchPaymentDto, BatchQuoteDto } from './batch-payment.dto';

/*
 * Der vom Server genannte Zahlbetrag (Design §3) geht als `expectedTotal`
 * mit — die globale Validierung verbietet unbekannte Felder, ohne das Feld
 * im DTO kaeme jede neue Kasse mit 400 zurueck.
 */
const ORDER_ID = '550e8400-e29b-41d4-a716-446655440000';
const STRICT = { whitelist: true, forbidNonWhitelisted: true };

async function properties(cls: new () => object, body: object) {
  const errors = await validate(plainToInstance(cls, body), STRICT);
  return errors.map((e) => e.property);
}

describe('expectedTotal and the quote input', () => {
  it('batch payment and order payment accept expectedTotal (2 decimals, ≥ 0)', async () => {
    for (const [cls, base] of [
      [BatchPaymentDto, { orderIds: [ORDER_ID], paymentMethod: 'card' }],
      [DeviceOrderPaymentDto, { paymentMethod: 'sumup_terminal' }],
    ] as const) {
      expect(await properties(cls, { ...base, expectedTotal: 12.35 })).toEqual(
        [],
      );
      expect(await properties(cls, { ...base })).toEqual([]);
      expect(await properties(cls, { ...base, expectedTotal: -1 })).toEqual([
        'expectedTotal',
      ]);
      expect(await properties(cls, { ...base, expectedTotal: 12.345 })).toEqual(
        ['expectedTotal'],
      );
    }
  });

  it('the quote takes orders, tip, discount and tokens, nothing payment-specific', async () => {
    expect(
      await properties(BatchQuoteDto, {
        orderIds: [ORDER_ID],
        tipAmount: 1,
        discountAmount: 0.5,
        tokens: [{ tokenTypeId: ORDER_ID, count: 2 }],
        tokenExcessAsTip: true,
      }),
    ).toEqual([]);
    expect(await properties(BatchQuoteDto, { orderIds: [] })).toEqual([
      'orderIds',
    ]);
    expect(
      await properties(BatchQuoteDto, {
        orderIds: [ORDER_ID],
        paymentMethod: 'cash',
      }),
    ).toEqual(['paymentMethod']);
  });
});
