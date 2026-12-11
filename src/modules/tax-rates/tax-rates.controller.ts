import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Repository } from 'typeorm';

import { ErrorCodes, ErrorReasons } from '../../common/constants/error-codes';
import { OrganizationGuard } from '../../common/guards/organization.guard';
import { Organization } from '../../database/entities/organization.entity';
import { TaxRatesService } from './tax-rates.service';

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
      'Die Saetze, die die Organisation heute fuehren darf (Land, Steuerstatus, Gueltigkeit): `{ data: [{ rate, labelKey }] }`. Mitglieder der Organisation.',
  })
  async list(@Param('organizationId', ParseUUIDPipe) organizationId: string) {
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
    return { data: await this.taxRates.allowedFor(organization) };
  }
}
