import { Module, forwardRef } from '@nestjs/common';
import { OrdersService } from './orders.service';
import { OrdersController } from './orders.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { EmailModule } from '../common/email/email.module';
import { PromoModule } from '../promo/promo.module';
import { CartModule } from '../cart/cart.module';
import { PaymentModule } from '../payment/payment.module';
import { DeliveryModule } from '../delivery/delivery.module';
import { PaymentMonitorService } from './payment-monitor.service';

@Module({
  imports: [
    PrismaModule,
    EmailModule,
    CartModule,
    forwardRef(() => PromoModule),
    forwardRef(() => PaymentModule),
    DeliveryModule,
  ],
  controllers: [OrdersController],
  providers: [OrdersService, PaymentMonitorService],
  exports: [OrdersService],
})
export class OrdersModule {}
