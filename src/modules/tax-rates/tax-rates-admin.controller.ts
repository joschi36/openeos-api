import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';
import type { Request } from 'express';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard';
import type { User } from '../../database/entities';
import {
  TAX_LABEL_KEYS,
  type TaxLabelKey,
} from '../../database/entities/tax-rate.entity';
import { TaxRatesAdminService } from './tax-rates-admin.service';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class CreateTaxRateDto {
  @IsString()
  country: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  rate: number;

  @IsIn(TAX_LABEL_KEYS)
  labelKey: TaxLabelKey;

  @Matches(DAY)
  validFrom: string;

  /**
   * Satz, den der neue ablöst (offen: endet am `validFrom` des neuen;
   * beendet: muss davor enden). Gibt es für Land und Label schon Sätze,
   * ist genau eines von `replacesId` und `replacesNone` Pflicht. Nur diese
   * Verknüpfung stellt Artikel, Pfand und Token beim Wechsel um.
   */
  @IsOptional()
  @IsUUID()
  replacesId?: string;

  /**
   * `true`: paralleler Satz (z. B. Verlängerung eines befristeten Satzes),
   * es wird nichts beendet und nichts umgestellt. Schließt `replacesId` aus.
   */
  @IsOptional()
  @IsBoolean()
  replacesNone?: boolean;
}

export class CloseTaxRateDto {
  @Matches(DAY)
  validTo: string;
}

@ApiTags('Admin')
@ApiBearerAuth('JWT-auth')
@Controller('admin/tax-rates')
@UseGuards(SuperAdminGuard)
export class TaxRatesAdminController {
  constructor(private readonly service: TaxRatesAdminService) {}

  @Get()
  @ApiOperation({ summary: 'Alle Steuersätze (Super-Admin)' })
  async list() {
    return { data: await this.service.list() };
  }

  @Post()
  @ApiOperation({
    summary:
      'Steuersatz anlegen; gibt es für Land und Label schon Sätze, muss genau eines von `replacesId` (löst diesen Satz ab, ein offener endet zum validFrom) oder `replacesNone: true` (paralleler Satz, nichts wird beendet) angegeben werden, sonst 400 TAX_RATE_INVALID (Super-Admin)',
  })
  async create(
    @Body() dto: CreateTaxRateDto,
    @CurrentUser() user: User,
    @Req() req: Request,
  ) {
    return { data: await this.service.create(dto, user, this.client(req)) };
  }

  @Post(':id/close')
  @ApiOperation({ summary: 'Steuersatz beenden (Super-Admin)' })
  async close(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CloseTaxRateDto,
    @CurrentUser() user: User,
    @Req() req: Request,
  ) {
    return { data: await this.service.close(id, dto, user, this.client(req)) };
  }

  private client(req: Request) {
    return {
      ipAddress:
        (req as { ip?: string }).ip || req.socket?.remoteAddress || '0.0.0.0',
      userAgent: req.headers['user-agent'],
    };
  }
}
