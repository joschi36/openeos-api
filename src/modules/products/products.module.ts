import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import {
  Product,
  UserOrganization,
  StockMovement,
  Event,
  Category,
  PfandType,
  Organization,
} from '../../database/entities';
import { GatewayModule } from '../gateway/gateway.module';
import { TaxRatesModule } from '../tax-rates/tax-rates.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Product,
      UserOrganization,
      StockMovement,
      Event,
      Category,
      PfandType,
      Organization,
    ]),
    forwardRef(() => GatewayModule),
    TaxRatesModule,
  ],
  controllers: [ProductsController],
  providers: [ProductsService],
  exports: [ProductsService],
})
export class ProductsModule {}
