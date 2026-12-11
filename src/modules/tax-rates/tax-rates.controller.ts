import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { Repository } from 'typeorm';

import { ErrorCodes, ErrorReasons } from '../../common/constants/error-codes';
import { OrganizationGuard } from '../../common/guards/organization.guard';
import { Organization } from '../../database/entities/organization.entity';
import { TaxRatesService } from './tax-rates.service';

export class TaxRatesQueryDto {
  @ApiPropertyOptional({
    enum: ['country'],
    description:
      '`country`: alle heute gültigen Sätze des Landes, unabhängig vom Steuerstatus — z. B. für den Hinweis beim Wechsel von steuerbefreit zu steuerpflichtig. Ohne: die Sätze, die die Organisation heute wählen darf.',
  })
  @IsOptional()
  @IsIn(['country'])
  scope?: 'country';
}

@ApiTags('Organizations')
@ApiBearerAuth('JWT-auth')
@Controller('organizations/:organizationId/tax-rates')
@UseGuards(OrganizationGuard)
export class TaxRatesController {
  constructor(
    private readonly taxRates: TaxRatesService,
    @InjectRepository(Organization)
    private readonly organizations: Repository<Organization>,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Waehlbare Steuersaetze der Organisation',
    description:
      'Die Saetze, die die Organisation heute fuehren darf (Land, Steuerstatus, Gueltigkeit): `{ data: [{ rate, labelKey }] }`; steuerbefreite Organisationen und ein unbekanntes Land nur 0. Mit `scope=country` die heute gueltigen Saetze des Landes unabhaengig vom Steuerstatus (leer ohne bzw. mit unbekanntem Land). Mitglieder der Organisation.',
  })
  async list(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Query() query: TaxRatesQueryDto,
  ) {
    const organization = await this.organizations.findOne({
      where: { id: organizationId },
    });
    if (!organization) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORGANIZATION_NOT_FOUND,
        message: 'Organisation nicht gefunden',
      });
    }
    return {
      data:
        query.scope === 'country'
          ? await this.taxRates.countryRates(organization)
          : await this.taxRates.allowedFor(organization),
    };
  }
}
