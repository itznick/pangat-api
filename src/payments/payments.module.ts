import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PaymentAccount } from './entities/payment-account.entity.js';
import { OrderPayment } from './entities/order-payment.entity.js';
import { OrderPaymentRefund } from './entities/order-payment-refund.entity.js';
import { Order } from '../orders/entities/order.entity.js';
import { PartnerClient } from './partner.client.js';
import { PaymentAccountsService } from './payment-accounts.service.js';
import { OnlinePaymentsService } from './online-payments.service.js';
import { OnlinePaymentsController, PaymentsController } from './payments.controller.js';
import { OrdersModule } from '../orders/orders.module.js';
import { AuditModule } from '../audit/audit.module.js';

@Module({
  imports: [TypeOrmModule.forFeature([PaymentAccount, OrderPayment, OrderPaymentRefund, Order]), OrdersModule, AuditModule],
  controllers: [PaymentsController, OnlinePaymentsController],
  providers: [PartnerClient, PaymentAccountsService, OnlinePaymentsService],
  exports: [PaymentAccountsService, OnlinePaymentsService],
})
export class PaymentsModule {}
