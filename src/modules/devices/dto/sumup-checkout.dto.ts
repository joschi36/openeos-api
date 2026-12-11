import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNumber, IsOptional, Matches, Max, Min } from 'class-validator';

/** `POST /device-api/sumup/checkout`: Betrag fuer den Kartenleser. */
export class DeviceSumupCheckoutDto {
  @ApiProperty({
    example: 12.5,
    description: 'Betrag in der Währung der Organisation, größer als 0',
  })
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0.01)
  @Max(100_000)
  amount: number;

  /**
   * @deprecated Wird angenommen, aber ignoriert: der Server kassiert immer
   * in der Waehrung der Organisation (aeltere Kassen schicken `EUR`).
   */
  @ApiPropertyOptional({
    example: 'EUR',
    deprecated: true,
    description:
      'Veraltet und ignoriert (ISO-4217-Code): kassiert wird immer in der Währung der Organisation.',
  })
  @IsOptional()
  @Matches(/^[A-Z]{3}$/)
  currency?: string;
}
