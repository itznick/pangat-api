// ─────────────────────────────────────────────────────────────────────────────
// src/subscriptions/coupons.service.ts
//
// Coupons and discounts are rows, not code. This service owns the rules (who may use a coupon on which plan, how much it takes off,
// for how many payments) and the admin CRUD. The money arithmetic is in two pure functions at the top so it can be tested alone.
// ─────────────────────────────────────────────────────────────────────────────

import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { Coupon } from './entities/coupon.entity.js';
import { SubscriptionPlan } from './entities/subscription-plan.entity.js';
import { CreateCouponDto, UpdateCouponDto } from './dto/coupon.dto.js';

/** Razorpay will not charge less than one rupee. */
export const MIN_CHARGE_PAISE = 100;

/** Paise taken off a price that is shown before GST. Never more than the price itself, never negative. */
export function discountPaiseFor(c: Pick<Coupon, 'discountType' | 'discountValue'>, basePaise: number): number {
  const raw = c.discountType === 'PERCENT' ? Math.round((basePaise * Number(c.discountValue)) / 100) : Math.round(Number(c.discountValue) * 100);
  return Math.max(0, Math.min(basePaise, raw));
}

/** How many payments the discount covers: null = every payment, otherwise a count. */
export function discountedCycles(c: Pick<Coupon, 'duration' | 'durationCycles'>): number | null {
  if (c.duration === 'FOREVER') return null;
  if (c.duration === 'REPEATING') return Math.max(1, Number(c.durationCycles) || 1);
  return 1;
}

export const normalizeCouponCode = (code: unknown) => String(code ?? '').trim().toUpperCase();

/** An unfinished checkout keeps a place for a day; one whose mandate is registered keeps it until it starts (end of trial or of the paid period). */
const HOLDS_A_PLACE = `(status = 'AUTHENTICATED' OR (status = 'CREATED' AND created_at > now() - interval '24 hours'))`;

export interface CouponApplication {
  coupon: Coupon;
  discountPaise: number;
  cycles: number | null;
}

@Injectable()
export class CouponsService {
  constructor(
    @InjectRepository(Coupon) private readonly repo: Repository<Coupon>,
    private readonly dataSource: DataSource,
  ) {}

  async findByCode(code: string): Promise<Coupon | null> {
    const c = normalizeCouponCode(code);
    if (!c) return null;
    return this.repo.findOne({ where: { code: c } });
  }

  /**
   * Decide whether `code` can be used by `organizationId` on `plan` right now and how much it takes off.
   * Every refusal is a plain-language 400. `listBasePaise` is the plan price before GST.
   * With `lockWith` (a transaction) the coupon row is locked first, so the count of places left stays true until that transaction ends.
   */
  async validate(code: string, organizationId: string, plan: SubscriptionPlan, listBasePaise: number, now = new Date(), lockWith?: EntityManager): Promise<CouponApplication> {
    const db = lockWith ?? this.dataSource;
    // every query on the caller's one connection when inside its transaction (T-074)
    const coupon = lockWith ? await lockWith.getRepository(Coupon).findOne({ where: { code: normalizeCouponCode(code) } }) : await this.findByCode(code);
    const nope = (why: string) => new BadRequestException({ message: why, code: 'COUPON_INVALID' });
    // unknown, switched off and private-to-someone-else all read the same: a code is not a secret to enumerate
    if (!coupon || !coupon.isActive) throw nope('This coupon code is not valid.');
    if (coupon.organizationId && coupon.organizationId !== organizationId) throw nope('This coupon code is not valid.');
    if (coupon.validFrom && new Date(coupon.validFrom) > now) throw nope('This coupon is not active yet.');
    if (coupon.validUntil && new Date(coupon.validUntil) < now) throw nope('This coupon has expired.');
    const plans = (coupon.applicablePlanCodes ?? []).filter(Boolean);
    if (plans.length && !plans.includes(plan.code)) throw nope('This coupon does not apply to the plan you chose.');
    const intervals = (coupon.applicableIntervals ?? []).filter(Boolean);
    if (intervals.length && !intervals.includes(String(plan.billingInterval))) throw nope(`This coupon only applies to ${intervals.map((i) => i.toLowerCase()).join(' / ')} plans.`);

    if (coupon.maxRedemptions != null) {
      if (lockWith) {
        const [locked] = await lockWith.query(`SELECT redemption_count FROM coupons WHERE id = $1 FOR UPDATE`, [coupon.id]);
        coupon.redemptionCount = Number(locked?.redemption_count ?? coupon.redemptionCount);
      }
      const [r] = await db.query(
        `SELECT COUNT(*)::int AS pending FROM subscription_checkouts
          WHERE coupon_id = $1 AND ${HOLDS_A_PLACE} AND organization_id <> $2`,
        [coupon.id, organizationId],
      );
      if (Number(coupon.redemptionCount) + Number(r?.pending ?? 0) >= coupon.maxRedemptions) throw nope('This coupon has been fully redeemed.');
    }
    const [mine] = await db.query(`SELECT COUNT(*)::int AS n FROM coupon_redemptions WHERE coupon_id = $1 AND organization_id = $2`, [coupon.id, organizationId]);
    if (Number(mine?.n ?? 0) >= coupon.perOrgLimit) throw nope('You have already used this coupon.');

    const discountPaise = discountPaiseFor(coupon, listBasePaise);
    if (discountPaise <= 0) throw nope('This coupon gives no discount on this plan.');
    return { coupon, discountPaise, cycles: discountedCycles(coupon) };
  }

  // ── Admin ────────────────────────────────────────────────────────────────

  async list() {
    const rows = await this.repo.find({ order: { createdAt: 'DESC' } });
    const pending: { coupon_id: string; n: number }[] = await this.dataSource.query(
      `SELECT coupon_id, COUNT(*)::int AS n FROM subscription_checkouts WHERE coupon_id IS NOT NULL AND ${HOLDS_A_PLACE} GROUP BY coupon_id`,
    );
    const pend = new Map(pending.map((p) => [p.coupon_id, p.n]));
    return rows.map((c) => ({ ...c, pendingCheckouts: pend.get(c.id) ?? 0 }));
  }

  private assertTerms(d: { discountType?: string; discountValue?: number; duration?: string; durationCycles?: number | null }) {
    if (d.discountType === 'PERCENT' && d.discountValue !== undefined && (d.discountValue <= 0 || d.discountValue > 100)) {
      throw new BadRequestException('A percentage discount must be between 0 and 100.');
    }
    if (d.duration === 'REPEATING' && !d.durationCycles) throw new BadRequestException('Say how many payments the discount lasts (durationCycles).');
  }

  async create(dto: CreateCouponDto, actor: string): Promise<Coupon> {
    const code = normalizeCouponCode(dto.code);
    if (await this.repo.findOne({ where: { code } })) throw new ConflictException(`Coupon code ${code} already exists.`);
    this.assertTerms(dto);
    if (dto.validFrom && dto.validUntil && new Date(dto.validUntil) <= new Date(dto.validFrom)) throw new BadRequestException('The end date must be after the start date.');
    const duration = dto.duration ?? 'ONCE';
    return this.repo.save(
      this.repo.create({
        code,
        description: dto.description?.trim() || null,
        discountType: dto.discountType,
        discountValue: dto.discountValue,
        duration,
        durationCycles: duration === 'REPEATING' ? dto.durationCycles! : null,
        validFrom: dto.validFrom ? new Date(dto.validFrom) : null,
        validUntil: dto.validUntil ? new Date(dto.validUntil) : null,
        maxRedemptions: dto.maxRedemptions ?? null,
        perOrgLimit: dto.perOrgLimit ?? 1,
        applicablePlanCodes: (dto.applicablePlanCodes ?? []).map((p) => p.trim()).filter(Boolean),
        applicableIntervals: dto.applicableIntervals ?? [],
        organizationId: dto.organizationId ?? null,
        isActive: true,
        createdBy: actor.slice(0, 120),
      }),
    );
  }

  async update(id: string, dto: UpdateCouponDto): Promise<{ coupon: Coupon; changes: Record<string, { from: unknown; to: unknown }> }> {
    const c = await this.repo.findOne({ where: { id } });
    if (!c) throw new NotFoundException('Coupon not found');
    const termsChange =
      (dto.discountType !== undefined && dto.discountType !== c.discountType) ||
      (dto.discountValue !== undefined && Number(dto.discountValue) !== Number(c.discountValue)) ||
      (dto.duration !== undefined && dto.duration !== c.duration) ||
      (dto.durationCycles !== undefined && dto.durationCycles !== c.durationCycles);
    if (termsChange && c.redemptionCount > 0) {
      throw new ConflictException({ message: 'This coupon has already been used, so its discount cannot change. Switch it off and create a new coupon instead.', code: 'COUPON_IN_USE' });
    }
    this.assertTerms({ discountType: dto.discountType ?? c.discountType, discountValue: dto.discountValue ?? Number(c.discountValue), duration: dto.duration ?? c.duration, durationCycles: dto.durationCycles ?? c.durationCycles });
    const before: Record<string, unknown> = { ...c };
    if (dto.description !== undefined) c.description = dto.description?.trim() || null;
    if (dto.discountType !== undefined) c.discountType = dto.discountType;
    if (dto.discountValue !== undefined) c.discountValue = Number(dto.discountValue);
    if (dto.duration !== undefined) c.duration = dto.duration;
    if (dto.durationCycles !== undefined) c.durationCycles = dto.durationCycles;
    if (c.duration !== 'REPEATING') c.durationCycles = null;
    if (dto.validFrom !== undefined) c.validFrom = dto.validFrom ? new Date(dto.validFrom) : null;
    if (dto.validUntil !== undefined) c.validUntil = dto.validUntil ? new Date(dto.validUntil) : null;
    if (c.validFrom && c.validUntil && new Date(c.validUntil) <= new Date(c.validFrom)) throw new BadRequestException('The end date must be after the start date.');
    if (dto.maxRedemptions !== undefined) c.maxRedemptions = dto.maxRedemptions;
    if (dto.perOrgLimit !== undefined) c.perOrgLimit = dto.perOrgLimit;
    if (dto.applicablePlanCodes !== undefined) c.applicablePlanCodes = dto.applicablePlanCodes.map((p) => p.trim()).filter(Boolean);
    if (dto.applicableIntervals !== undefined) c.applicableIntervals = dto.applicableIntervals;
    if (dto.isActive !== undefined) c.isActive = dto.isActive;
    const saved = await this.repo.save(c);
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const k of Object.keys(dto)) {
      const a = JSON.stringify(before[k]);
      const b = JSON.stringify((saved as any)[k]);
      if (a !== b) changes[k] = { from: before[k], to: (saved as any)[k] };
    }
    return { coupon: saved, changes };
  }
}
