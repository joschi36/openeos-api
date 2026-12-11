import {
  IsNumber,
  IsOptional,
  IsString,
  IsPositive,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class InitiateCheckoutDto {
  @ApiProperty({ example: 12.5, description: 'Payment amount' })
  @IsNumber()
  @IsPositive()
  amount: number;

  /**
   * @deprecated Wird angenommen, aber ignoriert: der Server kassiert immer
   * in der Waehrung der Organisation.
   */
  @ApiPropertyOptional({
    example: 'EUR',
    deprecated: true,
    description:
      'Veraltet und ignoriert: kassiert wird immer in der Währung der Organisation.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency?: string;
}
