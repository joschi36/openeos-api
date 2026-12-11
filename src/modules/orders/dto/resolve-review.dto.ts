import { IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/** Pruefung einer markierten Bestellung erledigen (Design §3). */
export class ResolveOrderReviewDto {
  @ApiPropertyOptional({
    example: 'Rest bar nachkassiert',
    description: 'Notiz zur Prüfung (steht im Verlauf und im Protokoll)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
