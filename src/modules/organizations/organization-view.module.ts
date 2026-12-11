import { Module } from '@nestjs/common';

import { TaxRatesModule } from '../tax-rates/tax-rates.module';
import { TseModule } from '../tse/tse.module';
import { OrganizationViewService } from './organization-view.service';

/**
 * Eigenes Modul, damit Anmeldung und Kasse die Organisations-Antwort bauen
 * koennen, ohne das ganze Organisationsmodul (und dessen Abhaengigkeiten)
 * zu importieren. Haengt nur an der TSE und den Steuersaetzen, die selbst
 * keine Fachmodule importieren.
 */
@Module({
  imports: [TseModule, TaxRatesModule],
  providers: [OrganizationViewService],
  exports: [OrganizationViewService],
})
export class OrganizationViewModule {}
