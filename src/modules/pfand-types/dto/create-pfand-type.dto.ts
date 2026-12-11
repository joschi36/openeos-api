import {
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsInt,
  Min,
  Max,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreatePfandTypeDto {
  @ApiProperty({ example: 'Becher', description: 'Name des Pfand-Typs' })
  @IsString()
  @MaxLength(255)
  name: string;

  @ApiProperty({
    example: 2.0,
    description:
      'Pfandbetrag pro Einheit in der Währung der Organisation (CHF: Vielfaches von 0.05, sonst 400 AMOUNT_NOT_ON_STEP)',
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount: number;

  @ApiPropertyOptional({
    type: Number,
    example: 19,
    nullable: true,
    description:
      'Umsatzsteuersatz des Pfands in Prozent: der Satz der Getränke/Waren, für die dieses Pfand gilt — einer der Sätze des Landes der Organisation (Deutschland: 19, 7 oder 0; ohne bzw. mit unbekanntem Land: nur 0), auch bei steuerbefreiten Organisationen, deren GET /organizations/:id/tax-rates nur 0 zeigt; sonst 400 TAX_RATE_NOT_ALLOWED. Ein unveränderter gespeicherter Satz bleibt beim Ändern zulässig. Ohne Angabe beim Anlegen der Normalsatz des Landes (Deutschland 19; ohne bzw. mit unbekanntem Land 0). Pfand gehört (außer in der Schweiz) zum Entgelt; die Rückgabe mindert Umsatz und Umsatzsteuer zum selben Satz. Steuerbefreite Organisationen (Kleinunternehmer) weisen trotzdem keine MwSt aus. Schweiz: Pfand ist kein Entgelt (Art. 18 Abs. 2 lit. h MWSTG) — Feld weglassen oder null; jeder Wert ergibt 400 TAX_RATE_NOT_ALLOWED.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  vatRate?: number | null;

  @ApiPropertyOptional({
    example: true,
    description: 'Ob der Pfand-Typ aktiv (an der Kasse nutzbar) ist',
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ example: 0, description: 'Sortierreihenfolge' })
  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;
}
