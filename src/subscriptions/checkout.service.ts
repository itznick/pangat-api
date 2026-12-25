// ─────────────────────────────────────────────────────────────────────────────
// src/subscriptions/checkout.service.ts
//
// How an owner pays Pangat through Razorpay Subscriptions.
//
//   quote → createCheckout → (Razorpay payment window in the browser) → verify → webhook / sync → plan applied
//
// Principles:
//  * DYNAMIC. Nothing about a plan or coupon is hard-coded here. The amount is always recomputed on the server from the plan row
//    and the coupon row; the browser never names a price. A Razorpay plan is created on demand for each distinct amount
//    (`razorpay_plan_variants`), so a new plan, a changed price or a new coupon needs no deploy and no dashboard work.
//  * NO PLAN CHANGE WITHOUT MONEY. The organisation keeps its current plan until the gateway reports a captured payment for the
//    checkout's Razorpay subscription. The browser's own "success" callback is checked (signature) but never grants access.
//  * IDEMPOTENT. Webhook, browser verify and manual sync can all report the same payment; the checkout row is claimed with a single
//    conditional UPDATE, and invoices are unique per Razorpay payment id.
//  * NEVER A DOUBLE CHARGE. A plan change cancels the gateway subscription it replaces (now for an upgrade, at the end of the paid
//    period for a downgrade or a switch to the same plan).
// ─────────────────────────────────────────────────────────────────────────────

import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleInit, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { SubscriptionPlan } from './entities/subscription-plan.entity.js';
import { OrganizationSubscription } from './entities/organization-subscription.entity.js';
import { SubscriptionCheckout } from './entities/subscription-checkout.entity.js';
import { RazorpayPlanVariant } from './entities/razorpay-plan-variant.entity.js';
import { SubscriptionAuditLog } from './entities/subscription-audit-log.entity.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { BillingInterval, SubscriptionStatus } from '../common/enums/index.js';
import { RazorpayClient } from './razorpay.client.js';
import { CouponApplication, CouponsService, MIN_CHARGE_PAISE } from './coupons.service.js';
import { EntitlementService } from './entitlement.service.js';
import { SubscriptionsService } from './subscriptions.service.js';
import { invalidateOrgAccess } from './subscription-access.js';
import { notifyEntitlementChange } from './entitlement-events.js';
import { TRIAL_PLAN_CODE } from './default-plans.js';
import { getSetting } from '../platform/settings.service.js';
import { PlatformEventsService } from '../platform/events.service.js';

/** A first payment scheduled less than this far ahead is simply taken now. */
const MIN_FUTURE_START_MS = 60 * 60 * 1000;
/** An unpaid checkout for the same choice is reused for this long instead of creating another Razorpay subscription. */
const REUSE_WINDOW_MS = 30 * 60 * 1000;

export interface PriceBreakdown {
  listBasePaise: number;
  discountPaise: number;
  basePaise: number;
  taxPercentage: number;
  taxPaise: number;
  totalPaise: number;
  isIntraState: boolean;
}

/**
 * What our checkouts know about a gateway subscription. null: we neither made nor replaced it. START_DUE: registered, and its first
 * payment is due. REPLACED: another checkout took its place, so it must not charge any more.
 */
export type CheckoutState = 'START_DUE' | 'REPLACED' | 'OTHER' | null;

/** The hooks SubscriptionsService calls while it processes a gateway event. Kept as an interface so the two services need no circular import at runtime. */
export interface CheckoutHooks {
  onGatewayEvent(event: string, razorpaySubscriptionId: string, ctx: { subEntity?: any; paymentEntity?: any; eventId: string }): Promise<void>;
  afterCharge(sub: OrganizationSubscription & { plan: SubscriptionPlan }): Promise<void>;
  hasPendingReplacement(organizationId: string): Promise<boolean>;
  checkoutState(razorpaySubscriptionId: string): Promise<CheckoutState>;
  onIgnoredEvent(event: string, razorpaySubscriptionId: string, ctx: { organizationId: string; paymentEntity?: any; eventId: string }): Promise<void>;
  gatewayReady(): boolean;
  cancelAtGateway(razorpaySubscriptionId: string, atCycleEnd: boolean): Promise<void>;
  describePending(organizationId: string): Promise<Record<string, unknown> | null>;
}

/** TypeORM returns [rows, count] for UPDATE ... RETURNING on Postgres and plain rows for SELECT / INSERT. */
const rowsOf = (r: any): any[] => (Array.isArray(r) && r.length === 2 && Array.isArray(r[0]) && typeof r[1] === 'number' ? r[0] : Array.isArray(r) ? r : []);

const listBase = (p: SubscriptionPlan) => Number(p.basePricePaise) || Math.round(Number(p.basePrice) * 100);
/** Price per month, for comparing a monthly plan with a yearly one. */
const monthlyEquivalent = (p: SubscriptionPlan) => (p.billingInterval === BillingInterval.YEARLY ? listBase(p) / 12 : listBase(p));

@Injectable()
export class CheckoutService implements OnModuleInit, CheckoutHooks {
  private readonly logger = new Logger(CheckoutService.name);

  constructor(
    @InjectRepository(SubscriptionPlan) private readonly planRepo: Repository<SubscriptionPlan>,
    @InjectRepository(OrganizationSubscription) private readonly subRepo: Repository<OrganizationSubscription>,
    @InjectRepository(SubscriptionCheckout) private readonly checkoutRepo: Repository<SubscriptionCheckout>,
    @InjectRepository(RazorpayPlanVariant) private readonly variantRepo: Repository<RazorpayPlanVariant>,
    @InjectRepository(SubscriptionAuditLog) private readonly auditRepo: Repository<SubscriptionAuditLog>,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    private readonly rzp: RazorpayClient,
    private readonly coupons: CouponsService,
    private readonly entitlement: EntitlementService,
    private readonly subs: SubscriptionsService,
    private readonly dataSource: DataSource,
    @Optional() private readonly platformEvents?: PlatformEventsService,
  ) {}

  onModuleInit() {
    this.subs.setCheckoutHooks(this);
  }

  // ── What the browser may know ────────────────────────────────────────────

  gatewayReady(): boolean {
    return this.rzp.isConfigured();
  }

  config() {
    const enabled = this.rzp.isConfigured() && getSetting('billing.checkoutEnabled') !== false;
    return { enabled, keyId: enabled ? this.rzp.publicKeyId() : null, mode: enabled ? this.rzp.mode() : null };
  }

  private assertEnabled() {
    if (!this.config().enabled) {
      throw new ServiceUnavailableException({ message: 'Online payment is not available yet. Use "Request this plan" and the Pangat team will set you up.', code: 'CHECKOUT_UNAVAILABLE' });
    }
  }

  // ── Pricing ──────────────────────────────────────────────────────────────

  /** A plan an owner can buy: public, active, priced, and not the free trial. */
  private async purchasablePlan(planCode: string): Promise<SubscriptionPlan> {
    const plan = await this.planRepo.findOne({ where: { code: String(planCode || '').trim().toUpperCase() } });
    if (!plan || !plan.isActive || !plan.isPublic || plan.code === TRIAL_PLAN_CODE || listBase(plan) <= 0) {
      throw new NotFoundException('That plan is not available to buy online.');
    }
    return plan;
  }

  price(plan: SubscriptionPlan, buyerStateCode: string | null | undefined, discountPaise = 0): PriceBreakdown {
    const listBasePaise = listBase(plan);
    const basePaise = Math.max(0, listBasePaise - discountPaise);
    const rate = Number(plan.taxPercentage ?? 18);
    const t = this.subs.calculateTaxes(basePaise, rate, buyerStateCode);
    return { listBasePaise, discountPaise: listBasePaise - basePaise, basePaise, taxPercentage: rate, taxPaise: t.taxPaise, totalPaise: t.totalPaise, isIntraState: t.isIntraState };
  }

  /**
   * When the first payment is taken, and which gateway subscription this one replaces.
   *  - free trial with days left  → first payment when the trial ends (setting `billing.honorTrialOnSubscribe`)
   *  - paid-up and moving DOWN or sideways → first payment when the paid period ends
   *  - paid-up and moving UP, or lapsed / expired / cancelled → right now
   */
  async timing(organizationId: string, plan: SubscriptionPlan, now = new Date()): Promise<{ startAt: Date | null; replaces: string | null }> {
    const sub = await this.entitlement.getEffectiveSubscription(organizationId);
    let startAt: Date | null = null;
    let replaces: string | null = null;
    const farEnough = (d: Date | null | undefined) => !!d && new Date(d).getTime() - now.getTime() > MIN_FUTURE_START_MS;
    if (sub) {
      if (sub.status === SubscriptionStatus.TRIAL) {
        if (getSetting('billing.honorTrialOnSubscribe') !== false && farEnough(sub.trialEndsAt)) startAt = new Date(sub.trialEndsAt!);
      } else if (sub.status === SubscriptionStatus.ACTIVE) {
        if (sub.planId === plan.id && sub.razorpaySubscriptionId && !sub.cancelAtPeriodEnd) {
          throw new ConflictException({ message: 'You are already subscribed to this plan and it is renewing.', code: 'ALREADY_SUBSCRIBED' });
        }
        const upgrade = monthlyEquivalent(plan) > monthlyEquivalent(sub.plan) + 0.5;
        if (!upgrade && farEnough(sub.currentPeriodEnd)) startAt = new Date(sub.currentPeriodEnd);
      }
      if (sub.razorpaySubscriptionId && [SubscriptionStatus.ACTIVE, SubscriptionStatus.GRACE_PERIOD, SubscriptionStatus.PAST_DUE].includes(sub.status as SubscriptionStatus)) {
        replaces = sub.razorpaySubscriptionId;
      }
    }
    return { startAt, replaces };
  }

  /** Everything the checkout dialog shows, with nothing created or charged. */
  async quote(organizationId: string, planCode: string, couponCode?: string) {
    this.assertEnabled();
    const plan = await this.purchasablePlan(planCode);
    const org = await this.orgRepo.findOne({ where: { id: organizationId } });
    if (!org) throw new NotFoundException('Organisation not found');
    let app: CouponApplication | null = null;
    if (couponCode && couponCode.trim()) app = await this.coupons.validate(couponCode, organizationId, plan, listBase(plan));
    const p = this.price(plan, org.billingStateCode, app?.discountPaise ?? 0);
    if (p.totalPaise < MIN_CHARGE_PAISE) throw new BadRequestException({ message: 'That coupon takes the price below the minimum payable amount. Ask the Pangat team for a free grant instead.', code: 'COUPON_TOO_LARGE' });
    const { startAt } = await this.timing(organizationId, plan);
    return {
      plan: { id: plan.id, code: plan.code, name: plan.name, billingInterval: plan.billingInterval },
      coupon: app ? { code: app.coupon.code, description: app.coupon.description, discountType: app.coupon.discountType, discountValue: Number(app.coupon.discountValue), duration: app.coupon.duration, cycles: app.cycles } : null,
      ...p,
      startAt,
      chargedNow: !startAt,
    };
  }

  // ── Razorpay plans, created on demand ────────────────────────────────────

  /** The Razorpay plan that charges `totalPaise` per cycle for this Pangat plan, creating it the first time that amount is needed. */
  async ensureVariant(plan: SubscriptionPlan, totalPaise: number): Promise<RazorpayPlanVariant> {
    const mode = this.rzp.mode();
    const existing = await this.variantRepo.findOne({ where: { planId: plan.id, amountPaise: totalPaise, mode } });
    if (existing) return existing;

    const period = plan.billingInterval === BillingInterval.YEARLY ? 'yearly' : 'monthly';
    const listTotal = this.subs.calculateTaxes(listBase(plan), Number(plan.taxPercentage ?? 18), null).totalPaise;
    const isList = totalPaise === listTotal || totalPaise === this.price(plan, 'XX').totalPaise;

    // An operator may have pasted a Razorpay plan id on the plan (Super Admin > Plans). Use it only if it really charges this amount.
    if (isList && plan.razorpayPlanId) {
      try {
        const rp = await this.rzp.fetchPlan(plan.razorpayPlanId);
        if (rp.item?.amount === totalPaise && rp.period === period && rp.interval === 1) return await this.saveVariant(plan, totalPaise, period, mode, plan.razorpayPlanId);
      } catch {
        /* wrong mode or deleted: fall through and create our own */
      }
    }

    const created = await this.rzp.createPlan({
      period,
      interval: 1,
      name: isList ? plan.name : `${plan.name} (discounted)`,
      description: plan.description ?? undefined,
      amountPaise: totalPaise,
      currency: plan.currency || 'INR',
      notes: { planCode: plan.code, planId: plan.id, kind: isList ? 'list' : 'discounted' },
    });
    const v = await this.saveVariant(plan, totalPaise, period, mode, created.id);
    if (isList && !plan.razorpayPlanId) {
      await this.planRepo.update({ id: plan.id }, { razorpayPlanId: created.id });
    }
    return v;
  }

  private async saveVariant(plan: SubscriptionPlan, amountPaise: number, period: string, mode: string, razorpayPlanId: string) {
    try {
      return await this.variantRepo.save(this.variantRepo.create({ planId: plan.id, amountPaise, period, mode, razorpayPlanId }));
    } catch (e) {
      // two owners hit a brand-new amount at once: keep the first row (the second Razorpay plan is simply unused)
      const again = await this.variantRepo.findOne({ where: { planId: plan.id, amountPaise, mode } });
      if (again) return again;
      throw e;
    }
  }

  // ── Create ───────────────────────────────────────────────────────────────

  async createCheckout(organizationId: string, dto: { planCode: string; couponCode?: string }, actor: { email?: string }) {
    this.assertEnabled();
    const plan = await this.purchasablePlan(dto.planCode);
    const org = await this.orgRepo.findOne({ where: { id: organizationId } });
    if (!org) throw new NotFoundException('Organisation not found');
    await this.subs.getOrganizationSubscription(organizationId); // an owner with no subscription row yet gets their trial first

    let app: CouponApplication | null = null;
    if (dto.couponCode && dto.couponCode.trim()) app = await this.coupons.validate(dto.couponCode, organizationId, plan, listBase(plan));
    const p = this.price(plan, org.billingStateCode, app?.discountPaise ?? 0);
    if (p.totalPaise < MIN_CHARGE_PAISE) throw new BadRequestException({ message: 'That coupon takes the price below the minimum payable amount.', code: 'COUPON_TOO_LARGE' });
    const { startAt, replaces } = await this.timing(organizationId, plan);

    // Same choice, still unpaid, made a moment ago (the owner closed the window and reopened it): reuse it
    const recent = await this.checkoutRepo.find({ where: { organizationId, status: 'CREATED' as const }, order: { createdAt: 'DESC' }, take: 5 });
    const reuse = recent.find(
      (c) =>
        c.planId === plan.id && (c.couponId ?? null) === (app?.coupon.id ?? null) && Number(c.totalPaise) === p.totalPaise &&
        (c.startAt?.getTime() ?? null) === (startAt?.getTime() ?? null) && c.razorpaySubscriptionId && Date.now() - new Date(c.createdAt).getTime() < REUSE_WINDOW_MS,
    );
    if (reuse) return this.checkoutPayload(reuse, plan);

    const variant = await this.ensureVariant(plan, p.totalPaise);
    const draft = this.checkoutRepo.create({
      organizationId,
      planId: plan.id,
      couponId: app?.coupon.id ?? null,
      couponCode: app?.coupon.code ?? null,
      status: 'CREATED',
      razorpayPlanId: variant.razorpayPlanId,
      replacesRazorpaySubscriptionId: replaces,
      listBasePaise: p.listBasePaise,
      discountPaise: p.discountPaise,
      basePaise: p.basePaise,
      taxPercentage: p.taxPercentage,
      totalPaise: p.totalPaise,
      couponCycles: app ? app.cycles : null,
      startAt,
      createdBy: (actor?.email || 'owner').slice(0, 120),
    });
    // The last places of a coupon are taken under a lock, so two restaurants at once cannot both get the last one
    const checkout = app
      ? await this.dataSource.transaction(async (em) => {
          await this.coupons.validate(dto.couponCode!, organizationId, plan, listBase(plan), new Date(), em);
          return em.save(SubscriptionCheckout, draft);
        })
      : await this.checkoutRepo.save(draft);

    try {
      const count = plan.billingInterval === BillingInterval.YEARLY ? Number(getSetting('billing.cyclesYearly') ?? 10) : Number(getSetting('billing.cyclesMonthly') ?? 120);
      const rs = await this.rzp.createSubscription({
        planId: variant.razorpayPlanId,
        totalCount: Math.max(1, Math.round(count)),
        startAt: startAt ? Math.floor(startAt.getTime() / 1000) : undefined,
        notes: { organizationId, checkoutId: checkout.id, planCode: plan.code, ...(app ? { coupon: app.coupon.code } : {}), ...(org.billingStateCode ? { stateCode: org.billingStateCode } : {}) },
      });
      checkout.razorpaySubscriptionId = rs.id;
      checkout.shortUrl = rs.short_url ?? null;
      await this.checkoutRepo.save(checkout);
    } catch (e) {
      checkout.status = 'FAILED';
      checkout.failureReason = String((e as Error).message).slice(0, 300);
      await this.checkoutRepo.save(checkout);
      throw e;
    }

    // Any older unfinished attempt is dead the moment a newer one exists
    await this.supersedeOthers(organizationId, checkout.id);
    await this.audit(organizationId, 'CHECKOUT_STARTED', `OWNER:${actor?.email || 'unknown'}`, `Started checkout for ${plan.name}${app ? ` with coupon ${app.coupon.code}` : ''}${startAt ? `, first payment on ${startAt.toISOString().slice(0, 10)}` : ''}`, undefined, { checkoutId: checkout.id, planCode: plan.code, totalPaise: p.totalPaise, discountPaise: p.discountPaise });
    return this.checkoutPayload(checkout, plan);
  }

  private checkoutPayload(c: SubscriptionCheckout, plan: SubscriptionPlan) {
    return {
      checkoutId: c.id,
      keyId: this.rzp.publicKeyId(),
      mode: this.rzp.mode(),
      razorpaySubscriptionId: c.razorpaySubscriptionId,
      name: String(getSetting('branding.platformName') || 'Pangat'),
      description: `${plan.name} · ${plan.billingInterval === BillingInterval.YEARLY ? 'yearly' : 'monthly'}`,
      amountPaise: Number(c.totalPaise),
      startAt: c.startAt,
      couponCode: c.couponCode,
    };
  }

  private async supersedeOthers(organizationId: string, keepId: string) {
    const stale = await this.dataSource.query(
      `UPDATE subscription_checkouts SET status = 'SUPERSEDED', updated_at = now()
        WHERE organization_id = $1 AND id <> $2 AND status IN ('CREATED','AUTHENTICATED') RETURNING razorpay_subscription_id`,
      [organizationId, keepId],
    );
    for (const r of rowsOf(stale)) {
      if (r?.razorpay_subscription_id) await this.stopReplaced(organizationId, r.razorpay_subscription_id, false);
    }
  }

  // ── After the payment window ─────────────────────────────────────────────

  /**
   * The browser reports a finished payment. The signature proves it came from Razorpay's window for THIS subscription; it does not
   * activate anything by itself. We then ask Razorpay directly whether the money was captured and, if so, apply it.
   */
  async verify(organizationId: string, dto: { razorpay_payment_id: string; razorpay_subscription_id: string; razorpay_signature: string }) {
    const checkout = await this.checkoutRepo.findOne({ where: { organizationId, razorpaySubscriptionId: dto.razorpay_subscription_id } });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (!this.rzp.verifySubscriptionSignature(dto.razorpay_payment_id, dto.razorpay_subscription_id, dto.razorpay_signature)) {
      await this.audit(organizationId, 'CHECKOUT_SIGNATURE_REJECTED', 'SYSTEM', 'Payment confirmation had an invalid signature', undefined, { checkoutId: checkout.id });
      throw new BadRequestException({ message: 'We could not verify that payment. If money was taken it will be matched automatically within a few minutes.', code: 'BAD_SIGNATURE' });
    }
    // Column updates, not a save of the row read above: the webhook may have activated this checkout in the meantime
    checkout.razorpayPaymentId = dto.razorpay_payment_id;
    await this.checkoutRepo.update({ id: checkout.id }, { razorpayPaymentId: dto.razorpay_payment_id });
    const registered = await this.checkoutRepo.update({ id: checkout.id, status: 'CREATED' }, { status: 'AUTHENTICATED' });
    if (registered.affected) checkout.status = 'AUTHENTICATED';
    await this.onAuthenticated(checkout);
    await this.syncFromGateway(checkout).catch((e) => this.logger.warn(`Checkout ${checkout.id} sync failed: ${(e as Error).message}`));
    return this.statusOf(organizationId, checkout.id);
  }

  async statusOf(organizationId: string, checkoutId: string, sync = false) {
    let c = await this.checkoutRepo.findOne({ where: { id: checkoutId, organizationId } });
    if (!c) throw new NotFoundException('Checkout not found');
    if (sync && c.status !== 'ACTIVATED' && c.razorpayPaymentId) {
      await this.syncFromGateway(c).catch(() => undefined);
      c = (await this.checkoutRepo.findOne({ where: { id: checkoutId, organizationId } })) ?? c;
    }
    const scheduled = !!c.startAt && new Date(c.startAt).getTime() > Date.now();
    return {
      id: c.id,
      status: c.status,
      activated: c.status === 'ACTIVATED',
      /** Paid-for and waiting for its start date (end of trial or of the current period). */
      scheduled: c.status === 'AUTHENTICATED' && scheduled,
      startAt: c.startAt,
      failureReason: c.failureReason,
    };
  }

  /** Ask Razorpay about the payment and, if it was captured, apply it through the same path a webhook takes. */
  private async syncFromGateway(c: SubscriptionCheckout) {
    if (c.status === 'ACTIVATED' || !c.razorpayPaymentId || !c.razorpaySubscriptionId) return;
    if (c.startAt && new Date(c.startAt).getTime() > Date.now()) return; // nothing is charged until the start date; the webhook will bring it
    const pay = await this.rzp.fetchPayment(c.razorpayPaymentId);
    if (pay?.status !== 'captured') return;
    if (Number(pay.amount) !== Number(c.totalPaise)) {
      await this.audit(c.organizationId, 'CHECKOUT_AMOUNT_MISMATCH', 'SYSTEM', `Gateway charged ${pay.amount} paise but the checkout expected ${c.totalPaise}`, undefined, { checkoutId: c.id });
      await this.platformEvents?.emit('PAYMENT_FAILED', 'WARNING', 'Subscription payment amount differs from the checkout', `Checkout ${c.id}: expected ${c.totalPaise} paise, gateway captured ${pay.amount}.`, { organizationId: c.organizationId }).catch(() => undefined);
      return;
    }
    const subEntity = await this.rzp.fetchSubscription(c.razorpaySubscriptionId);
    await this.subs.processTrustedGatewayEvent({ id: `sync_${pay.id}`, event: 'subscription.charged', payload: { subscription: { entity: subEntity }, payment: { entity: pay } } });
  }

  // ── Gateway events (called by SubscriptionsService) ──────────────────────

  async onGatewayEvent(event: string, razorpaySubscriptionId: string, ctx: { subEntity?: any; paymentEntity?: any; eventId: string }) {
    const c = await this.checkoutRepo.findOne({ where: { razorpaySubscriptionId } });
    if (!c) return;
    switch (event) {
      case 'subscription.authenticated':
      case 'subscription.activated':
        if (c.status === 'CREATED') {
          c.status = 'AUTHENTICATED';
          await this.checkoutRepo.save(c);
        }
        if (c.status === 'AUTHENTICATED') await this.onAuthenticated(c);
        return;
      case 'subscription.charged':
        await this.activate(c, ctx);
        return;
      case 'payment.failed':
        if (c.status === 'CREATED' || c.status === 'AUTHENTICATED') {
          c.failureReason = String(ctx.paymentEntity?.error_description || 'Payment failed').slice(0, 300);
          await this.checkoutRepo.save(c);
        }
        return;
      case 'subscription.cancelled':
      case 'subscription.halted':
        if (c.status === 'CREATED' || c.status === 'AUTHENTICATED') {
          c.status = event === 'subscription.halted' ? 'FAILED' : 'CANCELLED';
          await this.checkoutRepo.save(c);
        }
        return;
      default:
        return;
    }
  }

  /** The customer's mandate is registered. For a plan change that starts later, stop the old subscription renewing so nobody is charged twice. */
  private async onAuthenticated(c: SubscriptionCheckout) {
    if (c.startAt && c.replacesRazorpaySubscriptionId && c.status === 'AUTHENTICATED') {
      await this.stopReplaced(c.organizationId, c.replacesRazorpaySubscriptionId, true);
      // the owner has chosen to continue: a "renewal off" flag from before no longer applies
      await this.subRepo.update({ organizationId: c.organizationId, razorpaySubscriptionId: c.replacesRazorpaySubscriptionId }, { cancelAtPeriodEnd: false });
      invalidateOrgAccess(c.organizationId);
    }
  }

  /** The first payment for this checkout was captured: put the organisation on the plan. Exactly one caller wins. */
  private async activate(c: SubscriptionCheckout, ctx: { subEntity?: any; paymentEntity?: any; eventId: string }) {
    if (c.status === 'ACTIVATED') return; // a renewal: it may rightly cost more than the first payment did (a coupon that has ended)
    // Money arrived for an attempt that was abandoned or replaced: never guess. A person must refund it or apply it.
    if (c.status === 'SUPERSEDED' || c.status === 'FAILED') {
      await this.audit(c.organizationId, 'CHECKOUT_PAYMENT_UNMATCHED', 'RAZORPAY', `A payment arrived for a ${c.status.toLowerCase()} checkout; nothing was applied`, ctx.eventId, { checkoutId: c.id, paymentId: ctx.paymentEntity?.id ?? null });
      await this.platformEvents?.emit('PAYMENT_FAILED', 'CRITICAL', 'A subscription payment arrived for an abandoned checkout', `Organisation ${c.organizationId}, payment ${ctx.paymentEntity?.id ?? 'unknown'}, subscription ${c.razorpaySubscriptionId}. Nothing was applied: refund it in Razorpay or grant the plan by hand.`, { organizationId: c.organizationId }).catch(() => undefined);
      return;
    }
    // The gateway must have charged exactly what this checkout promised (same rule the browser path applies)
    const charged = Number(ctx.paymentEntity?.amount);
    if (Number.isFinite(charged) && charged > 0 && charged !== Number(c.totalPaise)) {
      await this.audit(c.organizationId, 'CHECKOUT_AMOUNT_MISMATCH', 'RAZORPAY', `Gateway charged ${charged} paise but the checkout expected ${c.totalPaise}; nothing was applied`, ctx.eventId, { checkoutId: c.id, paymentId: ctx.paymentEntity?.id ?? null });
      await this.platformEvents?.emit('PAYMENT_FAILED', 'CRITICAL', 'Subscription payment amount differs from the checkout', `Checkout ${c.id}: expected ${c.totalPaise} paise, Razorpay charged ${charged}. Nothing was applied.`, { organizationId: c.organizationId }).catch(() => undefined);
      return;
    }
    const claimed = await this.dataSource.query(
      `UPDATE subscription_checkouts SET status = 'ACTIVATED', activated_at = now(), razorpay_payment_id = COALESCE($2, razorpay_payment_id), updated_at = now()
        WHERE id = $1 AND status IN ('CREATED','AUTHENTICATED','CANCELLED') RETURNING id`,
      [c.id, ctx.paymentEntity?.id ?? null],
    );
    if (rowsOf(claimed).length === 0) return; // another delivery (webhook, browser or sync) already applied this checkout

    try {
      const plan = await this.planRepo.findOne({ where: { id: c.planId } });
      if (!plan) throw new NotFoundException('Plan of this checkout no longer exists');
      let sub = await this.subRepo.findOne({ where: { organizationId: c.organizationId }, order: { createdAt: 'DESC' } });
      if (!sub) {
        await this.subs.getOrganizationSubscription(c.organizationId);
        sub = await this.subRepo.findOne({ where: { organizationId: c.organizationId }, order: { createdAt: 'DESC' } });
      }
      if (!sub) throw new NotFoundException('Organisation subscription not found');

      const previousPlanId = sub.planId;
      const previousGatewayId = sub.razorpaySubscriptionId;
      sub.planId = plan.id;
      sub.razorpaySubscriptionId = c.razorpaySubscriptionId;
      sub.source = 'GATEWAY';
      sub.assignedBy = 'RAZORPAY';
      sub.cancelAtPeriodEnd = false;
      sub.cancelledAt = null;
      sub.cancelReason = null;
      sub.trialEndsAt = null;
      sub.gracePeriodEndsAt = null;
      sub.effectiveBasePaise = Number(c.discountPaise) > 0 ? Number(c.basePaise) : null;
      sub.couponId = c.couponId;
      sub.couponCode = c.couponCode;
      sub.couponCyclesRemaining = c.couponId ? c.couponCycles : null;
      await this.subRepo.save(sub);

      if (c.couponId) {
        // one statement: the counter moves only when the redemption row is really new, so a retried activation never counts twice
        await this.dataSource.query(
          `WITH ins AS (INSERT INTO coupon_redemptions (coupon_id, organization_id, checkout_id, discount_paise) VALUES ($1,$2,$3,$4) ON CONFLICT (checkout_id) DO NOTHING RETURNING 1)
           UPDATE coupons SET redemption_count = redemption_count + (SELECT COUNT(*) FROM ins)::int, updated_at = now() WHERE id = $1`,
          [c.couponId, c.organizationId, c.id, Number(c.discountPaise)],
        );
      }
      await this.audit(c.organizationId, 'CHECKOUT_ACTIVATED', 'RAZORPAY', `Subscribed to ${plan.name}${c.couponCode ? ` with coupon ${c.couponCode}` : ''}`, undefined, { eventId: ctx.eventId, checkoutId: c.id, previousPlanId, planCode: plan.code, totalPaise: Number(c.totalPaise), discountPaise: Number(c.discountPaise) });

      // an immediate switch ends the old subscription now; a scheduled one was already set to end with its period
      const old = c.replacesRazorpaySubscriptionId || (previousGatewayId && previousGatewayId !== c.razorpaySubscriptionId ? previousGatewayId : null);
      if (old && old !== c.razorpaySubscriptionId) {
        if (!c.replacesRazorpaySubscriptionId) await this.checkoutRepo.update({ id: c.id }, { replacesRazorpaySubscriptionId: old });
        await this.stopReplaced(c.organizationId, old, false);
      }

      invalidateOrgAccess(c.organizationId);
      notifyEntitlementChange(c.organizationId);
    } catch (e) {
      // Nothing was applied (or only part of it): hand the claim back so the webhook's retry, or the next check, finishes the job
      await this.dataSource.query(`UPDATE subscription_checkouts SET status = 'AUTHENTICATED', activated_at = NULL, updated_at = now() WHERE id = $1 AND status = 'ACTIVATED'`, [c.id]);
      this.logger.error(`Could not apply checkout ${c.id}: ${(e as Error).message}`);
      throw e;
    }
  }

  /** After each captured payment: count down a limited-time discount and, when it is used up, move the customer to the full price. */
  async afterCharge(sub: OrganizationSubscription & { plan: SubscriptionPlan }) {
    if (!sub.couponId || sub.couponCyclesRemaining == null) return; // no coupon, or a coupon that lasts forever
    const remaining = Number(sub.couponCyclesRemaining) - 1;
    if (remaining > 0) {
      sub.couponCyclesRemaining = remaining;
      await this.subRepo.save(sub);
      return;
    }
    const org = await this.orgRepo.findOne({ where: { id: sub.organizationId } });
    try {
      const full = this.price(sub.plan, org?.billingStateCode ?? null, 0);
      const variant = await this.ensureVariant(sub.plan, full.totalPaise);
      await this.rzp.switchSubscriptionPlan(sub.razorpaySubscriptionId!, variant.razorpayPlanId);
      const used = sub.couponCode ?? '';
      sub.effectiveBasePaise = null;
      sub.couponCyclesRemaining = null;
      sub.couponId = null;
      sub.couponCode = null;
      await this.subRepo.save(sub);
      await this.audit(sub.organizationId, 'DISCOUNT_ENDED', 'SYSTEM', `Discount ${used} used up: from the next payment ${sub.plan.name} is at its full price`, undefined, { totalPaise: full.totalPaise });
    } catch (e) {
      // Keep the discount fields so the next successful charge tries again; tell the operators because the customer is still on the cheaper price
      sub.couponCyclesRemaining = 0;
      await this.subRepo.save(sub);
      this.logger.error(`Could not move subscription ${sub.id} to full price: ${(e as Error).message}`);
      await this.platformEvents?.emit('PAYMENT_FAILED', 'WARNING', 'A discount ended but the price could not be moved to full', `Organisation ${sub.organizationId}: ${(e as Error).message}. They will keep paying the discounted amount until this is fixed in Razorpay.`, { organizationId: sub.organizationId }).catch(() => undefined);
    }
  }

  /** A replacement is paid for and waiting: the old subscription's end must not lock the restaurant out in the meantime. */
  async hasPendingReplacement(organizationId: string): Promise<boolean> {
    const n = await this.checkoutRepo.count({ where: { organizationId, status: 'AUTHENTICATED' as const } });
    return n > 0;
  }

  async checkoutState(razorpaySubscriptionId: string): Promise<CheckoutState> {
    const c = await this.checkoutRepo.findOne({ where: { razorpaySubscriptionId } });
    if (c?.status === 'SUPERSEDED') return 'REPLACED';
    if (await this.checkoutRepo.exists({ where: { replacesRazorpaySubscriptionId: razorpaySubscriptionId, status: 'ACTIVATED' as const } })) return 'REPLACED';
    if (!c) return null;
    return c.status === 'AUTHENTICATED' && c.startAt && new Date(c.startAt).getTime() <= Date.now() ? 'START_DUE' : 'OTHER';
  }

  async describePending(organizationId: string) {
    const c = await this.checkoutRepo.findOne({ where: { organizationId, status: 'AUTHENTICATED' as const }, order: { createdAt: 'DESC' } });
    if (!c || !c.startAt || new Date(c.startAt).getTime() <= Date.now()) return null;
    const plan = await this.planRepo.findOne({ where: { id: c.planId } });
    return { checkoutId: c.id, planCode: plan?.code ?? null, planName: plan?.name ?? null, startAt: c.startAt, totalPaise: Number(c.totalPaise), couponCode: c.couponCode };
  }

  // ── Subscriptions that were replaced ─────────────────────────────────────

  /**
   * An event for a gateway subscription the organisation is not on. The plan does not move, but captured money is reported once per
   * payment (a person refunds it: nothing is refunded by itself), and a replaced subscription that still charges is cancelled again.
   */
  async onIgnoredEvent(event: string, razorpaySubscriptionId: string, ctx: { organizationId: string; paymentEntity?: any; eventId: string }) {
    const paymentId = ctx.paymentEntity?.id;
    if (!paymentId || (event !== 'subscription.charged' && event !== 'payment.captured')) {
      await this.retryFailedCancels(razorpaySubscriptionId);
      return;
    }
    const replaced = (await this.checkoutState(razorpaySubscriptionId)) === 'REPLACED';
    const stopped = replaced && (await this.stopReplaced(ctx.organizationId, razorpaySubscriptionId, false));
    const reported = await this.dataSource.query(
      `SELECT 1 FROM subscription_audit_logs WHERE idempotency_key = $1 OR (action = 'REPLACED_SUBSCRIPTION_CHARGED' AND organization_id = $2 AND metadata->>'paymentId' = $3) LIMIT 1`,
      [ctx.eventId, ctx.organizationId, paymentId],
    );
    if (reported.length) return; // activate() already reported it, or it is the same payment under another event
    await this.audit(ctx.organizationId, 'REPLACED_SUBSCRIPTION_CHARGED', 'RAZORPAY', 'A payment arrived for a subscription this restaurant is no longer on; nothing was applied', ctx.eventId, { rzpSubId: razorpaySubscriptionId, paymentId, amountPaise: ctx.paymentEntity?.amount ?? null });
    await this.platformEvents?.emit('PAYMENT_FAILED', 'CRITICAL', 'A replaced subscription charged a restaurant again', `Organisation ${ctx.organizationId}, payment ${paymentId}, subscription ${razorpaySubscriptionId}. The plan was not changed: refund it in Razorpay. ${stopped ? 'The old subscription has now been cancelled.' : 'The old subscription may still be running: cancel it in the Razorpay dashboard.'}`, { organizationId: ctx.organizationId }).catch(() => undefined);
  }

  /**
   * End a subscription that another one replaced. A failure never undoes the plan the customer has just paid for: it is recorded
   * (cancelAtGateway raises the alert, the first time only) and tried again by retryFailedCancels. True when it is stopped.
   */
  private async stopReplaced(organizationId: string, razorpaySubscriptionId: string, atCycleEnd: boolean): Promise<boolean> {
    const known = await this.failedCancels(razorpaySubscriptionId);
    try {
      await this.cancelAtGateway(razorpaySubscriptionId, atCycleEnd, { organizationId, alreadyAlerted: known.length > 0 });
      if (known.length) await this.audit(organizationId, 'GATEWAY_CANCEL_DONE', 'SYSTEM', 'The replaced subscription was cancelled at another attempt', undefined, { rzpSubId: razorpaySubscriptionId });
      return true;
    } catch (e) {
      if (!known.some((k) => k.at_cycle_end === atCycleEnd)) {
        await this.audit(organizationId, 'GATEWAY_CANCEL_FAILED', 'SYSTEM', `Razorpay did not cancel the replaced subscription: ${(e as Error).message}`, undefined, { rzpSubId: razorpaySubscriptionId, atCycleEnd }).catch(() => undefined);
      }
      return false;
    }
  }

  /** Cancels that Razorpay refused and that have not worked since (the latest one per subscription). */
  private async failedCancels(razorpaySubscriptionId?: string): Promise<{ organization_id: string; rzp_sub_id: string; at_cycle_end: boolean }[]> {
    return this.dataSource.query(
      `SELECT DISTINCT ON (f.metadata->>'rzpSubId') f.organization_id, f.metadata->>'rzpSubId' AS rzp_sub_id, (f.metadata->>'atCycleEnd')::boolean AS at_cycle_end
         FROM subscription_audit_logs f
        WHERE f.action = 'GATEWAY_CANCEL_FAILED' AND ($1::text IS NULL OR f.metadata->>'rzpSubId' = $1)
          AND NOT EXISTS (SELECT 1 FROM subscription_audit_logs d WHERE d.action = 'GATEWAY_CANCEL_DONE' AND d.organization_id = f.organization_id
                             AND d.metadata->>'rzpSubId' = f.metadata->>'rzpSubId' AND d.created_at >= f.created_at)
        ORDER BY f.metadata->>'rzpSubId', f.created_at DESC`,
      [razorpaySubscriptionId ?? null],
    );
  }

  /** Run by the hourly subscription sweep, and when an event shows that a replaced subscription is still alive. */
  async retryFailedCancels(razorpaySubscriptionId?: string): Promise<number> {
    if (!this.rzp.isConfigured()) return 0;
    let stopped = 0;
    for (const f of await this.failedCancels(razorpaySubscriptionId)) {
      const inUse = await this.subRepo.exists({ where: { razorpaySubscriptionId: f.rzp_sub_id } });
      // Still the plan in force: only its renewal may be stopped, and only while the change that replaces it still stands
      const waiting = await this.checkoutRepo.exists({ where: { replacesRazorpaySubscriptionId: f.rzp_sub_id, status: 'AUTHENTICATED' as const } });
      if (inUse && !(f.at_cycle_end && waiting)) continue;
      if (await this.stopReplaced(f.organization_id, f.rzp_sub_id, inUse)) stopped++;
    }
    return stopped;
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  /** Stop a gateway subscription. A failure is recorded loudly (a customer could be charged twice) and rethrown for callers that need it. */
  async cancelAtGateway(razorpaySubscriptionId: string, atCycleEnd: boolean, ctx: { organizationId?: string; alreadyAlerted?: boolean } = {}): Promise<void> {
    if (!this.rzp.isConfigured()) return;
    try {
      await this.rzp.cancelSubscription(razorpaySubscriptionId, atCycleEnd);
    } catch (e) {
      const msg = (e as Error).message || '';
      // Nothing left to cancel? Razorpay's own record decides, never the wording of the error ("cannot be cancelled" may mean it is still running)
      const now = await this.rzp.fetchSubscription(razorpaySubscriptionId).catch(() => null);
      if (['cancelled', 'completed', 'expired'].includes(String(now?.status))) return;
      this.logger.error(`Could not cancel Razorpay subscription ${razorpaySubscriptionId}: ${msg}`);
      if (!ctx.alreadyAlerted) await this.platformEvents?.emit('PAYMENT_FAILED', 'CRITICAL', 'A Razorpay subscription could not be cancelled', `Subscription ${razorpaySubscriptionId} must be cancelled by hand in the Razorpay dashboard or the customer may be charged twice. Reason: ${msg}`, { organizationId: ctx.organizationId }).catch(() => undefined);
      throw e;
    }
  }

  private async audit(organizationId: string, action: string, actor: string, reason: string, idempotencyKey?: string, metadata?: any) {
    await this.auditRepo.save(this.auditRepo.create({ organizationId, action, actor, reason, idempotencyKey: idempotencyKey || null, metadata: metadata || null }));
  }
}
