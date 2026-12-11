import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Organization } from '../../database/entities/organization.entity';
import { TaxRate } from '../../database/entities/tax-rate.entity';
import { TaxRateSuccessionJob } from './tax-rate-succession.job';
import { TaxRatesAdminController } from './tax-rates-admin.controller';
import { TaxRatesAdminService } from './tax-rates-admin.service';
import { TaxRatesController } from './tax-rates.controller';
import { TaxRatesService } from './tax-rates.service';

/** Haengt nur an der Datenbank, damit jedes Modul ihn importieren kann. */
@Module({
  imports: [TypeOrmModule.forFeature([TaxRate, Organization])],
  controllers: [TaxRatesController, TaxRatesAdminController],
  providers: [TaxRatesService, TaxRatesAdminService, TaxRateSuccessionJob],
  exports: [TaxRatesService],
})
export class TaxRatesModule {}
