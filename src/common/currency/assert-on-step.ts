import { BadRequestException } from '@nestjs/common';

import { ErrorCodes } from '../constants/error-codes';
import { CurrencyDefinition } from './currencies';
import { formatMoney } from './format-money';
import { isOnStep } from './rounding';

/** „«price» muss ein Vielfaches von CHF 0.05 sein.“ (Schritt in der Waehrung). */
export function notOnStepMessage(
  field: string,
  currency: CurrencyDefinition,
): string {
  return `«${field}» muss ein Vielfaches von ${formatMoney(currency.roundingStep, currency)} sein.`;
}

/**
 * Preise und Eingaben an der Kasse liegen auf dem Schritt der Waehrung
 * (CHF 0.05, Design §3). Geprueft wird beim Anlegen und Aendern; was schon
 * gespeichert ist, gilt weiter (Summen werden ohnehin gerundet). EUR (0.01)
 * loest nie aus. Keine Zahl: Sache der DTO-Pruefung.
 */
export function assertOnStep(
  amount: number,
  currency: CurrencyDefinition,
  field: string,
): void {
  if (!Number.isFinite(amount)) return;
  if (isOnStep(amount, currency.roundingStep)) return;
  throw new BadRequestException({
    code: ErrorCodes.AMOUNT_NOT_ON_STEP,
    message: notOnStepMessage(field, currency),
    params: { field, step: currency.roundingStep },
  });
}

/**
 * Wie `assertOnStep` fuer mehrere optionale Felder eines DTO (Trinkgeld,
 * Rabatt, erhaltenes Bargeld): nicht gesendete Felder und 0 zaehlen nicht.
 */
export function assertFieldsOnStep<K extends string>(
  dto: Partial<Record<K, number | null>>,
  fields: readonly K[],
  currency: CurrencyDefinition,
): void {
  for (const field of fields) {
    const value = dto[field];
    if (value !== undefined && value !== null) {
      assertOnStep(Number(value), currency, field);
    }
  }
}
