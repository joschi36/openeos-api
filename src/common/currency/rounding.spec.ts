import vectors from './rounding-vectors.json';
import { roundToStep, isOnStep } from './rounding';

describe('rounding', () => {
  it.each(vectors.roundToStep)(
    'roundToStep(%p, %p) === %p',
    (amount, step, expected) => {
      expect(roundToStep(amount, step)).toBe(expected);
    },
  );

  // `cumulativeSplit` (Teilzahlung nach Positionen) prueft
  // `payments/split-payment.spec.ts` mit der Funktion, die bucht.

  it('isOnStep is float safe', () => {
    expect(isOnStep(12.35, 0.05)).toBe(true);
    expect(isOnStep(12.32, 0.05)).toBe(false);
    expect(isOnStep(0.1 + 0.2, 0.05)).toBe(true); // 0.30000000000000004 is 30 cents, a multiple of 5
    expect(isOnStep(0.1 + 0.22, 0.05)).toBe(false);
    expect(isOnStep(0.15 + 0.2, 0.05)).toBe(true);
  });
});
