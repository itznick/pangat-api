// ─────────────────────────────────────────────────────────────────────────────
// src/subscriptions/subscriptions.controller.ts
// ─────────────────────────────────────────────────────────────────────────────

import {
  Body,
  ConflictException,
  Controller,
  HttpCode,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { SubscriptionsService } from './subscriptions.service.js';
import { CheckoutService } from './checkout.service.js';
import { CouponsService } from './coupons.service.js';
import { CreateCouponDto, QuoteDto, UpdateCouponDto, VerifyCheckoutDto } from './dto/coupon.dto.js';
import { Throttle } from '@nestjs/throttler';
import { CreatePlanDto } from './dto/create-plan.dto.js';
import { UpdatePlanDto } from './dto/update-plan.dto.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { StaffRole } from '../common/enums/index.js';
import { withMessage } from '../common/interceptors/response.interceptor.js';
import { PlatformAdminGuard, RequirePermission } from '../platform/guards.js';
import { actorOf, PlatformAuditService } from '../platform/audit.service.js';

export class UpdateBillingProfileDto {
  @IsOptional() @IsString() @MaxLength(200) legalName?: string | null;
  @IsOptional() @IsString() @MaxLength(500) address?: string | null;
  @IsOptional() @IsString() @MaxLength(2) stateCode?: string | null;
  @IsOptional() @IsString() @MaxLength(15) gstin?: string | null;
}

export class RequestPlanChangeDto {
  @IsString()
  @IsNotEmpty()
  planCode: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  message?: string;
}

export class AssignPlanDto {
  @IsOptional()
  @IsString()
  planId?: string;

  @IsOptional()
  @IsString()
  planCode?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(36)
  months: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

@Controller('subscriptions')
export class SubscriptionsController {
  constructor(
    private readonly subscriptionsService: SubscriptionsService,
    private readonly platformAudit: PlatformAuditService,
    private readonly checkout: CheckoutService,
    private readonly coupons: CouponsService,
  ) {}

  /**
   * Public list of available subscription plans with GST breakdown.
   */
  @Get('plans')
  async findAllPlans() {
    const plans = await this.subscriptionsService.findAllPlans(false);
    return withMessage(plans, 'Subscription plans retrieved successfully');
  }

  /**
   * Current organization's subscription status, active plan, and tax invoices.
   */
  @Get('my-subscription')
  @UseGuards(JwtAuthGuard)
  async getMySubscription(@Req() req: any) {
    const orgId = req.user?.organizationId;
    if (!orgId) {
      return withMessage(null, 'User does not belong to an organization');
    }
    const data = await this.subscriptionsService.getOrganizationSubscription(orgId);
    return withMessage(data, 'Organization subscription retrieved successfully');
  }

  /**
   * Razorpay Webhook receiver with verified HMAC-SHA256 signature and idempotency.
   */
  @Post('webhook/razorpay')
  async handleRazorpayWebhook(
    @Body() payload: any,
    @Headers('x-razorpay-signature') signature: string,
    @Req() req: any,
    @Headers('x-razorpay-event-id') eventId?: string,
  ) {
    // Signature must be checked against the exact bytes received, not a re-serialised copy
    const rawBody: string = req?.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(payload ?? '');
    const result = await this.subscriptionsService.handleRazorpayWebhook(
      rawBody,
      signature || '',
      payload,
      eventId,
    );
    return withMessage(result, 'Webhook processed successfully');
  }

  // ── Online payment (Razorpay Subscriptions). Owner only; the amount is ALWAYS computed on the server ───────────
  /** Is online payment switched on, and the public key the payment window needs. Never returns a secret. */
  @Get('checkout/config')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async checkoutConfig() {
    return withMessage(this.checkout.config(), 'Checkout configuration');
  }

  /** What the owner would pay for a plan (and coupon): list price, discount, GST, total, and when the first payment is taken. Creates nothing. */
  @Post('checkout/quote')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(200)
  async checkoutQuote(@Req() req: any, @Body() dto: QuoteDto) {
    return withMessage(await this.checkout.quote(req.user.organizationId, dto.planCode, dto.couponCode), 'Price calculated');
  }

  @Post('checkout')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  async createCheckout(@Req() req: any, @Body() dto: QuoteDto) {
    return withMessage(await this.checkout.createCheckout(req.user.organizationId, dto, req.user), 'Checkout ready');
  }

  /** The browser reports a finished payment (Razorpay's three values). Checked, never trusted on its own. */
  @Post('checkout/verify')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  async verifyCheckout(@Req() req: any, @Body() dto: VerifyCheckoutDto) {
    return withMessage(await this.checkout.verify(req.user.organizationId, dto), 'Payment received');
  }

  /** Poll while the owner waits for the confirmation to arrive. */
  @Get('checkout/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async checkoutStatus(@Req() req: any, @Param('id') id: string) {
    return withMessage(await this.checkout.statusOf(req.user.organizationId, id, true), 'Checkout status');
  }

  // ── Billing profile: the recipient of Pangat's tax invoices and the place of supply ───────────
  @Get('billing-profile')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async billingProfile(@Req() req: any) {
    return withMessage(await this.subscriptionsService.getBillingProfile(req.user.organizationId), 'Billing details');
  }

  @Patch('billing-profile')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER)
  async updateBillingProfile(@Req() req: any, @Body() dto: UpdateBillingProfileDto) {
    return withMessage(await this.subscriptionsService.updateBillingProfile(req.user.organizationId, dto, req.user), 'Billing details saved');
  }

  // ── Owner self-service ────────────────────────────────────────────────────
  @Post('cancel')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER)
  @HttpCode(200)
  async cancel(@Req() req: any) {
    const sub = await this.subscriptionsService.setCancelAtPeriodEnd(req.user.organizationId, true, req.user);
    return withMessage(sub, 'Renewal turned off. You keep access until the end of the paid period.');
  }

  @Post('resume')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER)
  @HttpCode(200)
  async resume(@Req() req: any) {
    const sub = await this.subscriptionsService.setCancelAtPeriodEnd(req.user.organizationId, false, req.user);
    return withMessage(sub, 'Great, your plan will keep renewing.');
  }

  @Post('request-change')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER)
  @HttpCode(200)
  async requestChange(@Req() req: any, @Body() dto: RequestPlanChangeDto) {
    const r = await this.subscriptionsService.requestPlanChange(req.user.organizationId, dto.planCode, dto.message, req.user);
    return withMessage(r, 'Request sent. The Pangat team will contact you shortly.');
  }

  // ── Super Admin Plan Management (permission-checked on the server) ───────
  @Get('admin/organizations/:orgId')
  @UseGuards(JwtAuthGuard, PlatformAdminGuard)
  @RequirePermission('subscriptions.view')
  async adminOrgSubscription(@Param('orgId') orgId: string) {
    const [data, audit] = await Promise.all([
      this.subscriptionsService.getOrganizationSubscription(orgId),
      this.subscriptionsService.listAuditForOrganization(orgId),
    ]);
    return withMessage({ ...data, audit }, 'Organization subscription retrieved');
  }

  /** Kept for existing clients; the console uses /admin/restaurants/:id/subscription/assign (reason required). */
  @Post('admin/organizations/:orgId/assign')
  @UseGuards(JwtAuthGuard, PlatformAdminGuard)
  @RequirePermission('subscriptions.manage')
  @HttpCode(200)
  async adminAssign(@Param('orgId') orgId: string, @Body() dto: AssignPlanDto, @Req() req: any) {
    const sub = await this.subscriptionsService.adminAssignPlan(orgId, dto, req.user);
    await this.platformAudit.record(actorOf(req), {
      action: 'SUBSCRIPTION_ASSIGNED', category: 'SUBSCRIPTION', entityType: 'organization', entityId: orgId, organizationId: orgId,
      summary: `Granted plan ${dto.planCode || dto.planId} for ${dto.months} month(s) (manual grant, no payment recorded)`, reason: dto.note ?? null,
    });
    return withMessage(sub, 'Plan assigned successfully');
  }

  // ── Coupons and discounts (data, not code: create as many as you like, no deploy) ────────────
  @Get('admin/coupons')
  @UseGuards(JwtAuthGuard, PlatformAdminGuard)
  @RequirePermission('subscriptions.view')
  async listCoupons() {
    return withMessage(await this.coupons.list(), 'Coupons retrieved');
  }

  @Post('admin/coupons')
  @UseGuards(JwtAuthGuard, PlatformAdminGuard)
  @RequirePermission('plans.manage')
  async createCoupon(@Body() dto: CreateCouponDto, @Req() req: any) {
    const c = await this.coupons.create(dto, req.user?.email || 'platform-admin');
    await this.platformAudit.record(actorOf(req), {
      action: 'COUPON_CREATED', category: 'PLAN', entityType: 'coupon', entityId: c.id, entityLabel: c.code,
      summary: `Created coupon ${c.code}: ${c.discountType === 'PERCENT' ? `${c.discountValue}%` : `₹${c.discountValue}`} off, ${c.duration === 'FOREVER' ? 'for ever' : c.duration === 'REPEATING' ? `for ${c.durationCycles} payments` : 'on the first payment'}`,
      changes: dto,
    });
    return withMessage(c, `Coupon ${c.code} created`);
  }

  @Patch('admin/coupons/:id')
  @UseGuards(JwtAuthGuard, PlatformAdminGuard)
  @RequirePermission('plans.manage')
  async updateCoupon(@Param('id') id: string, @Body() dto: UpdateCouponDto, @Req() req: any) {
    const { coupon, changes } = await this.coupons.update(id, dto);
    await this.platformAudit.record(actorOf(req), {
      action: dto.isActive === false ? 'COUPON_DISABLED' : 'COUPON_UPDATED', category: 'PLAN', entityType: 'coupon', entityId: coupon.id, entityLabel: coupon.code,
      summary: `Updated coupon ${coupon.code}: ${Object.keys(changes).join(', ') || 'no field changes'}`, changes,
    });
    return withMessage(coupon, `Coupon ${coupon.code} updated`);
  }

  @Get('admin/plans')
  @UseGuards(JwtAuthGuard, PlatformAdminGuard)
  @RequirePermission('subscriptions.view')
  async listAllPlansForAdmin() {
    const plans = await this.subscriptionsService.findAllPlans(true);
    return withMessage(plans, 'All plans retrieved successfully');
  }

  @Post('admin/plans')
  @UseGuards(JwtAuthGuard, PlatformAdminGuard)
  @RequirePermission('plans.manage')
  async createPlan(@Body() dto: CreatePlanDto, @Req() req: any) {
    const plan = await this.subscriptionsService.createPlan(dto);
    await this.platformAudit.record(actorOf(req), {
      action: 'PLAN_CREATED', category: 'PLAN', entityType: 'plan', entityId: plan.id, entityLabel: plan.code,
      summary: `Created plan ${plan.code} (${plan.name}) at ₹${plan.basePrice}/${String(plan.billingInterval).toLowerCase()}`, changes: dto,
    });
    return withMessage(plan, `Plan '${plan.name}' created successfully`);
  }

  @Patch('admin/plans/:id')
  @UseGuards(JwtAuthGuard, PlatformAdminGuard)
  @RequirePermission('plans.manage')
  async updatePlan(@Param('id') id: string, @Body() dto: UpdatePlanDto, @Req() req: any) {
    const before = await this.subscriptionsService.findPlanById(id);
    const { acknowledgeSubscriberImpact, ...changes0 } = dto as UpdatePlanDto & Record<string, unknown>;
    const prev: Record<string, unknown> = {};
    for (const k of Object.keys(changes0)) prev[k] = (before as any)[k];

    // A plan row that customers are or have been on is a commercial record: its price, interval and GST rate are not edited in place.
    // (Limits and features stay editable, exactly as before: the response lists who is now over a limit.)
    const history = await this.subscriptionsService.planSubscriberHistory(id);
    const termsChanged =
      (changes0.basePrice !== undefined && Number(changes0.basePrice) !== Number(before.basePrice)) ||
      (changes0.basePricePaise !== undefined && Number(changes0.basePricePaise) !== Number(before.basePricePaise)) ||
      (changes0.billingInterval !== undefined && changes0.billingInterval !== before.billingInterval) ||
      (changes0.taxPercentage !== undefined && Number(changes0.taxPercentage) !== Number(before.taxPercentage));
    if (termsChanged && history.everSubscribed > 0 && acknowledgeSubscriberImpact !== true) {
      throw new ConflictException({
        message: `${history.everSubscribed} restaurant${history.everSubscribed === 1 ? ' is' : 's are'} (or have been) on this plan. Do not change its price in place: create a new plan and move the customer to it. Send acknowledgeSubscriberImpact to override deliberately.`,
        code: 'PLAN_HAS_SUBSCRIBERS',
        details: { everSubscribed: history.everSubscribed, currentSubscribers: history.currentSubscribers },
      });
    }
    const plan = await this.subscriptionsService.updatePlan(id, changes0 as UpdatePlanDto);
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const k of Object.keys(changes0)) {
      const a = JSON.stringify(prev[k]);
      const b = JSON.stringify((plan as any)[k]);
      if (a !== b) changes[k] = { from: prev[k], to: (plan as any)[k] };
    }
    await this.platformAudit.record(actorOf(req), {
      action: changes0.isActive === false ? 'PLAN_RETIRED' : 'PLAN_UPDATED', category: 'PLAN', entityType: 'plan', entityId: plan.id, entityLabel: plan.code,
      summary: `Updated plan ${plan.code}: ${Object.keys(changes).join(', ') || 'no field changes'}${history.everSubscribed ? ` (${history.currentSubscribers} current, ${history.everSubscribed} ever subscribed${termsChanged ? '; commercial terms changed with explicit acknowledgement' : ''})` : ''}`, changes,
    });
    // Lowering a limit never deletes anything: report who is now over it so the operator can act (they cannot add more until within limits)
    const limitsTouched = ['maxOutlets', 'maxTablesPerOutlet', 'maxStaffPerOutlet'].some((k) => k in changes);
    const overLimit = limitsTouched ? await this.subscriptionsService.organisationsOverPlanLimits(plan.id) : [];
    return withMessage({ ...plan, overLimitOrganisations: overLimit, subscriberImpact: history }, `Plan '${plan.name}' updated successfully`);
  }
}
