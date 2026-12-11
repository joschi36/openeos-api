import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  Order,
  OrderItem,
  Payment,
  Product,
  Category,
  StockMovement,
  PfandReturn,
  UserOrganization,
  Device,
  Printer,
  PrintJob,
  Organization,
} from '../../database/entities';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { GatewayModule } from '../gateway/gateway.module';
import { TaxRatesModule } from '../tax-rates/tax-rates.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Order,
      OrderItem,
      Payment,
      Product,
      Category,
      StockMovement,
      PfandReturn,
      UserOrganization,
      Device,
      Printer,
      PrintJob,
      Organization,
    ]),
    // forwardRef: GatewayModule haengt seinerseits an Modulen, die
    // ReportsService nutzen.
    forwardRef(() => GatewayModule),
    // Normalsatz des Landes fuer Servicegebuehren ohne Satz (VAT-Bericht).
    TaxRatesModule,
  ],
  controllers: [ReportsController],
  providers: [ReportsService],
  exports: [ReportsService],
})
export class ReportsModule {}
