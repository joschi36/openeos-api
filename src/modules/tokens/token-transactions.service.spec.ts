import type { Repository } from 'typeorm';

import { Organization } from '../../database/entities/organization.entity';
import type { TokenTransaction } from '../../database/entities/token-transaction.entity';
import type { TokenType } from '../../database/entities/token-type.entity';
import type { GatewayService } from '../gateway/gateway.service';
import { TokenTransactionsService } from './token-transactions.service';

/*
 * CHF: erhaltenes Bargeld beim Markenverkauf in 0.05-Schritten (Design §3).
 * Der Markenverkauf ist keine Bestellung und wird nicht gerundet; der
 * Nennwert liegt schon auf dem Schritt (TokenTypesService).
 */
describe('TokenTransactionsService.sell: CHF cash received in 0.05 steps', () => {
  function setup(currency: 'CHF' | 'EUR') {
    const org = {
      id: 'org-1',
      country: currency === 'CHF' ? 'CH' : 'AT',
      operatingMode: 'full',
      operatingModeLegacy: false,
      settings: { currency },
    };
    const manager = {
      findOne: jest.fn((entity: unknown) =>
        Promise.resolve(entity === Organization ? org : null),
      ),
      getRepository: jest.fn(() => ({
        findOne: jest.fn(() => Promise.resolve(org)),
      })),
    };
    const service = new TokenTransactionsService(
      {
        manager,
        findOne: jest.fn(),
      } as unknown as Repository<TokenTransaction>,
      {
        find: jest.fn(() => Promise.resolve([])),
      } as unknown as Repository<TokenType>,
      {} as never,
      {} as GatewayService,
    );
    // Ohne Marken scheitert der Verkauf erst nach der Schrittpruefung.
    const sell = (amountReceived: number) =>
      service.sell('org-1', {
        paymentMethod: 'cash',
        lines: [],
        amountReceived,
      } as never);
    return { sell };
  }

  it('CHF: 20.02 is rejected with 400 AMOUNT_NOT_ON_STEP', async () => {
    await expect(setup('CHF').sell(20.02)).rejects.toMatchObject({
      status: 400,
      response: {
        code: 'AMOUNT_NOT_ON_STEP',
        params: { field: 'amountReceived', step: 0.05 },
      },
    });
  });

  it.each([
    ['CHF', 20],
    ['EUR', 20.02],
  ] as const)('%s: %s passes the step check', async (currency, amount) => {
    await expect(setup(currency).sell(amount)).rejects.toMatchObject({
      response: { reason: 'TOKEN_LINES_INVALID' },
    });
  });
});
