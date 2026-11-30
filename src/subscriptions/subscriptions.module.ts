// ─────────────────────────────────────────────────────────────────────────────
// src/subscriptions/subscriptions.module.ts
// ─────────────────────────────────────────────────────────────────────────────

import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SubscriptionPlan } from './entities/subscription-plan.entity.js';
import { OrganizationSubscription } from './entities/organization-subscription.entity.js';
import { SubscriptionInvoice } from './entities/subscription-invoice.entity.js';
import { SubscriptionAuditLog } from './entities/subscription-audit-log.entity.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { SubscriptionsService } from './subscriptions.service.js';
import { EntitlementService } from './entitlement.service.js';
import { SubscriptionsController } from './subscriptions.controller.js';
import { SubscriptionCheckout } from './entities/subscription-checkout.entity.js';
import { RazorpayPlanVariant } from './entities/razorpay-plan-variant.entity.js';
import { Coupon } from './entities/coupon.entity.js';
import { CouponRedemption } from './entities/coupon-redemption.entity.js';
import { RazorpayClient } from './razorpay.client.js';
import { CouponsService } from './coupons.service.js';
import { CheckoutService } from './checkout.service.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      SubscriptionPlan,
      OrganizationSubscription,
      SubscriptionInvoice,
      SubscriptionAuditLog,
      Organization,
      SubscriptionCheckout,
      RazorpayPlanVariant,
      Coupon,
      CouponRedemption,
    ]),
  ],
  controllers: [SubscriptionsController],
  providers: [SubscriptionsService, EntitlementService, RazorpayClient, CouponsService, CheckoutService],
  exports: [SubscriptionsService, EntitlementService, CheckoutService],
})
export class SubscriptionsModule {}
