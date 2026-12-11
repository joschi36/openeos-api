import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { IsUUIDLoose } from '../../../common/validators/is-uuid-loose.validator';

export const TOKEN_SALE_METHODS = ['cash', 'card', 'sumup_terminal'] as const;
export type TokenSaleMethod = (typeof TOKEN_SALE_METHODS)[number];

export class TokenLineDto {
  @ApiProperty()
  @IsUUIDLoose()
  tokenTypeId: string;

  @ApiProperty({ example: 10 })
  @IsInt()
  @Min(1)
  @Max(10000)
  count: number;
}

class TokenTransactionBaseDto {
  @ApiPropertyOptional({ description: 'Veranstaltung (Testmodus, Auswertung)' })
  @IsOptional()
  @IsUUIDLoose()
  eventId?: string;

  @ApiProperty({ type: [TokenLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => TokenLineDto)
  lines: TokenLineDto[];

  @ApiPropertyOptional({
    description:
      'Gleiche ID = gleicher Vorgang (Wiederholung nach Netzfehler bucht nicht doppelt)',
  })
  @IsOptional()
  @IsUUIDLoose()
  clientRequestId?: string;
}

/** Verkauf von Wertmarken an der Kasse. */
export class CreateTokenSaleDto extends TokenTransactionBaseDto {
  @ApiProperty({ enum: TOKEN_SALE_METHODS, example: 'cash' })
  @IsIn(TOKEN_SALE_METHODS)
  paymentMethod: TokenSaleMethod;

  @ApiPropertyOptional({
    example: 50,
    description: 'Bar: vom Gast erhalten (Rückgeld auf dem Beleg)',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amountReceived?: number;

  @ApiPropertyOptional({
    description:
      'SumUp-Transaktion (Karte am Lesegerät). Bei `card`/`sumup_terminal` steht eine ID für genau eine Belastung: ist sie in der Organisation schon gebucht (Zahlung einer Bestellung oder Markenverkauf), kommt 409 PAYMENT_TRANSACTION_ALREADY_BOOKED (params.providerTransactionId), und nichts wird gebucht.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  providerTransactionId?: string;
}

/** Rücktausch von Wertmarken gegen Bargeld. */
export class CreateTokenBuybackDto extends TokenTransactionBaseDto {
  @ApiPropertyOptional({ example: 'Rücktausch am Ende des Festes' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class PrintTokenTransactionDto {
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  reprint?: boolean;
}

export class TokenReportQueryDto {
  @ApiPropertyOptional({ description: 'Nur diese Veranstaltung' })
  @IsOptional()
  @IsUUIDLoose()
  eventId?: string;

  @ApiPropertyOptional({
    example: '2026-11-01',
    description: 'Ab diesem Tag (Datum der Buchung)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  startDate?: string;

  @ApiPropertyOptional({
    example: '2026-11-30',
    description: 'Bis einschließlich diesem Tag',
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  endDate?: string;

  @ApiPropertyOptional({
    example: true,
    description:
      'Reine Daten als Geschäftstage lesen (Tageswechsel `BUSINESS_DAY_START_HOUR`, Zeitzone der Organisation) – wie bei den übrigen Berichten, für Dauerbetrieb.',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' || value === '1'
      ? true
      : value === 'false' || value === '0'
        ? false
        : value,
  )
  @IsBoolean()
  businessDays?: boolean;
}

export class TokenTransactionQueryDto extends TokenReportQueryDto {
  @ApiPropertyOptional({
    enum: ['sale', 'buyback'],
    description: 'Nur Verkauf (`sale`) oder Rücktausch (`buyback`)',
  })
  @IsOptional()
  @IsIn(['sale', 'buyback'])
  kind?: 'sale' | 'buyback';

  @ApiPropertyOptional({
    default: 50,
    description: 'Höchstens so viele (1–200)',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
