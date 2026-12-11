import { BadRequestException } from '@nestjs/common';

import { ErrorCodes } from '../constants/error-codes';
import {
  assertFieldsOnStep,
  assertOnStep,
  notOnStepMessage,
} from './assert-on-step';
import { CURRENCIES } from './currencies';

const CHF = CURRENCIES.CHF;
const EUR = CURRENCIES.EUR;

function responseOf(run: () => void): Record<string, unknown> {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    return (error as BadRequestException).getResponse() as Record<
      string,
      unknown
    >;
  }
  throw new Error('expected assertOnStep to throw');
}

describe('assertOnStep', () => {
  it('rejects CHF amounts off the 0.05 step with 400 AMOUNT_NOT_ON_STEP', () => {
    expect(responseOf(() => assertOnStep(4.32, CHF, 'price'))).toEqual({
      code: ErrorCodes.AMOUNT_NOT_ON_STEP,
      message: '«price» muss ein Vielfaches von CHF 0.05 sein.',
      params: { field: 'price', step: 0.05 },
    });
  });

  it('accepts CHF multiples of 0.05, also with float noise', () => {
    for (const amount of [0, 4.35, 0.5, 20, 0.1 + 0.2 + 0.05, 1234.95]) {
      expect(() => assertOnStep(amount, CHF, 'price')).not.toThrow();
    }
  });

  it('never triggers for EUR (step 0.01)', () => {
    for (const amount of [4.32, 0.01, 20.02, 3.03]) {
      expect(() => assertOnStep(amount, EUR, 'price')).not.toThrow();
    }
  });

  it('formats the step with the currency (EUR would read 0,01 €)', () => {
    expect(notOnStepMessage('price', CHF)).toBe(
      '«price» muss ein Vielfaches von CHF 0.05 sein.',
    );
    expect(notOnStepMessage('price', EUR)).toBe(
      '«price» muss ein Vielfaches von 0,01 € sein.',
    );
  });

  it('leaves non-numbers to the DTO validation', () => {
    expect(() => assertOnStep(Number.NaN, CHF, 'price')).not.toThrow();
  });
});

describe('assertFieldsOnStep', () => {
  it('checks the given fields that were sent, naming the first off-step one', () => {
    expect(() =>
      assertFieldsOnStep(
        { tipAmount: 0.5, discountAmount: undefined },
        ['tipAmount', 'discountAmount'],
        CHF,
      ),
    ).not.toThrow();
    expect(
      responseOf(() =>
        assertFieldsOnStep(
          { tipAmount: 0.5, discountAmount: 0.53 },
          ['tipAmount', 'discountAmount'],
          CHF,
        ),
      ).params,
    ).toEqual({ field: 'discountAmount', step: 0.05 });
  });
});
