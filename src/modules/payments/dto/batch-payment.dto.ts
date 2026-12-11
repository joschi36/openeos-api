import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethod } from '../../../database/entities/payment.entity';
import { IsUUIDLoose } from '../../../common/validators/is-uuid-loose.validator';

/**
 * Zahlarten der Kasse fuer eine Sammelzahlung. `tokens`: nur mit
 * Wertmarken (`tokens` Pflicht, kein Geld offen).
 */
export const BATCH_PAYMENT_METHODS = [
  PaymentMethod.CASH,
  PaymentMethod.CARD,
  PaymentMethod.SUMUP_TERMINAL,
  PaymentMethod.TOKENS,
  // Simuliert, nur fuer Testbestellungen (test-payment.util.ts).
  PaymentMethod.TEST_CASH,
  PaymentMethod.TEST_CARD,
] as const;

/** Hoechstzahl Marken je Typ und Kassierung. */
export const TOKEN_TENDER_MAX_COUNT = 1000;

/** Vom Gast erhaltene Wertmarken eines Typs (Stueck). */
export class TokenTenderDto {
  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440000' })
  @IsUUIDLoose()
  tokenTypeId: string;

  @ApiProperty({ example: 3, description: 'Anzahl Marken dieses Typs' })
  @IsInt()
  @Min(1)
  @Max(TOKEN_TENDER_MAX_COUNT)
  count: number;
}

/**
 * Wertmarken als (Teil-)Zahlung, gemeinsam fuer Sammelzahlung und
 * Bestellung mit Zahlung.
 */
export class TokenTenderFields {
  @ApiPropertyOptional({
    type: [TokenTenderDto],
    description:
      'Vom Gast erhaltene Wertmarken (nur „Alle Funktionen“, in Deutschland nur mit aktiver Cloud-TSE). Ihr Wert deckt zuerst, was die Marken decken dürfen; den Rest kassiert `paymentMethod`. Wechselgeld in Marken gibt es nicht.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => TokenTenderDto)
  tokens?: TokenTenderDto[];

  @ApiPropertyOptional({
    example: false,
    description:
      'Sind die Marken mehr wert als offen ist, wird der Rest als Trinkgeld gebucht (der Gast verzichtet auf Wechselgeld). Ohne diese Bestätigung: 400 TOKEN_OVERPAYMENT.',
  })
  @IsOptional()
  @IsBoolean()
  tokenExcessAsTip?: boolean;
}

export type BatchPaymentMethod = (typeof BATCH_PAYMENT_METHODS)[number];

export const BATCH_MAX_ORDERS = 50;

/** `expectedTotal` der Sammelzahlung und der Bestellung mit Zahlung. */
export const EXPECTED_TOTAL_DESCRIPTION =
  'Der kassierte Betrag, wie ihn `POST /device-api/orders/quote` als `due` genannt hat (Geld in der Zahlart inkl. Trinkgeld, ohne Marken). Weicht der Zahlbetrag ab: bei Bar und anderen Zahlarten ohne geflossenes Geld 409 PAYABLE_TOTAL_MISMATCH (params.due); bei `card`/`sumup_terminal` (schon belastet) wird der kassierte Betrag gebucht — Mehrbetrag als Trinkgeld auf die letzte Bestellung, Minderbetrag bleibt offen — und die Bestellungen werden zur Prüfung markiert. Ohne Angabe (ältere Kasse): wie bisher.';

/** `providerTransactionId` der Sammelzahlung und der Bestellung mit Zahlung. */
export const PROVIDER_TRANSACTION_ID_DESCRIPTION =
  'Transaktions-ID des Zahlungsanbieters (z. B. SumUp), an jeder Zahlung gespeichert. Bei `card`/`sumup_terminal` steht eine ID für genau eine Belastung und wird je Organisation nur einmal gebucht: dieselbe ID noch einmal für dieselben Bestellungen (oder einen Teil davon) ist eine Wiederholung — nichts wird neu gebucht (`replayed: true`); für andere, weitere oder neue Bestellungen kommt 409 PAYMENT_TRANSACTION_ALREADY_BOOKED (params.providerTransactionId), und nichts wird gebucht oder angelegt.';

/**
 * Mehrere offene Bestellungen (z. B. alle eines Tisches) in einer
 * Transaktion kassieren (Spezifikation §3.4, §5.2.3).
 */
export class BatchPaymentDto extends TokenTenderFields {
  @ApiProperty({
    type: [String],
    description:
      'Zu kassierende Bestellungen (1–50). Reihenfolge zählt: Trinkgeld und das erhaltene Bargeld landen auf der letzten, Rabatt wird von hinten verteilt.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(BATCH_MAX_ORDERS)
  @ArrayUnique()
  @IsUUIDLoose({ each: true })
  orderIds: string[];

  @ApiProperty({
    enum: BATCH_PAYMENT_METHODS,
    example: 'cash',
    description:
      '`test_cash`/`test_card` („Bar (Test)“, „Karte (Test)“): simulierte Testzahlung ohne Geld, nur für Testbestellungen (sonst 403 TEST_PAYMENT_REQUIRES_TEST_ORDER); nie in Kassenlade, Kassenbuch, TSE oder DSFinV-K.',
  })
  @IsIn(BATCH_PAYMENT_METHODS)
  paymentMethod: BatchPaymentMethod;

  @ApiPropertyOptional({
    example: 50,
    description:
      'Bei Barzahlung: insgesamt erhaltener Betrag in Euro (für Rückgeld und Bon)',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amountReceived?: number;

  @ApiPropertyOptional({
    example: 2,
    description: 'Trinkgeld in Euro, wird auf die letzte Bestellung gebucht',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  tipAmount?: number;

  @ApiPropertyOptional({
    example: 'TX-12345',
    description: PROVIDER_TRANSACTION_ID_DESCRIPTION,
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  providerTransactionId?: string;

  @ApiPropertyOptional({
    example: { terminalId: 'T001' },
    description: 'Zusätzliche Metadaten, an jeder Zahlung gespeichert',
  })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;

  @ApiPropertyOptional({
    example: 4.5,
    description:
      'Rabatt (Rabatt-Bons) in Euro auf bereits angelegte Bestellungen; von der letzten Bestellung rückwärts verteilt, je Bestellung auf ihren offenen Betrag ohne Pfand gedeckelt',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  discountAmount?: number;

  @ApiPropertyOptional({ example: 'Freigetränk' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  discountReason?: string;

  @ApiPropertyOptional({
    example: 12.3,
    description: EXPECTED_TOTAL_DESCRIPTION,
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  expectedTotal?: number;

  @ApiPropertyOptional({
    example: 'b3c1f6c2-6f1e-4d55-9d1f-3a2e7c9b0a11',
    description:
      'Kennung der Belastung: eine neue Kennung (z. B. UUID) je Kassierung bzw. Kartenbelastung — nur Wiederholungen derselben Belastung senden dieselbe. Nie die `clientRequestId` einer Bestellung oder eine frühere Kennung für eine spätere Zahlung (z. B. den Rest nach einer Unterdeckung) wiederverwenden. Steht an jeder Zahlung; eine Wiederholung mit derselben Kennung, gleicher Zahlart, gleicher (oder fehlender) Transaktions-ID und gleichem `expectedTotal` bucht nichts erneut und liefert den gebuchten Stand mit `replayed: true`. Widerspricht die Anfrage der gebuchten Zahlung, wird sie als neue Zahlung gebucht. Ohne `requestId` und ohne Transaktions-ID erkennt der Server keine Wiederholung: jede solche Anfrage ist eine neue Belastung.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  requestId?: string;
}

/**
 * Zahlbetrag einer Sammelzahlung abfragen, ohne zu buchen (Design §3):
 * die Kasse kassiert genau `due` und schickt ihn als `expectedTotal` mit.
 */
export class BatchQuoteDto extends TokenTenderFields {
  @ApiProperty({
    type: [String],
    description:
      'Zu kassierende Bestellungen (1–50), Reihenfolge wie bei der Sammelzahlung: Trinkgeld auf die letzte, Rabatt von hinten verteilt.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(BATCH_MAX_ORDERS)
  @ArrayUnique()
  @IsUUIDLoose({ each: true })
  orderIds: string[];

  @ApiPropertyOptional({ example: 2, description: 'Trinkgeld' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  tipAmount?: number;

  @ApiPropertyOptional({
    example: 4.5,
    description: 'Eingetippter Rabatt (wie bei der Sammelzahlung verteilt)',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  discountAmount?: number;
}
