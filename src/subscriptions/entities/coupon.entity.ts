// ─────────────────────────────────────────────────────────────────────────────
// src/subscriptions/entities/coupon.entity.ts
// A coupon is data created by a platform admin. Nothing about any specific coupon exists in code.
// ─────────────────────────────────────────────────────────────────────────────

import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { decimalTransformer } from '../../common/transformers/decimal.transformer.js';

export type CouponDiscountType = 'PERCENT' | 'FLAT';
/** ONCE = first payment only, REPEATING = the first N payments, FOREVER = every payment while the subscription lasts. */
export type CouponDuration = 'ONCE' | 'REPEATING' | 'FOREVER';

@Entity('coupons')
export class Coupon {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Stored upper-case; unique case-insensitively. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 40 })
  code: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  @Column({ name: 'discount_type', type: 'varchar', length: 10 })
  discountType: CouponDiscountType;

  /** PERCENT: 0-100 (% of the price before GST). FLAT: rupees off the price before GST, per discounted payment. */
  @Column({ name: 'discount_value', type: 'decimal', precision: 12, scale: 2, transformer: decimalTransformer })
  discountValue: number;

  @Column({ type: 'varchar', length: 10, default: 'ONCE' })
  duration: CouponDuration;

  /** Number of discounted payments when duration is REPEATING. */
  @Column({ name: 'duration_cycles', type: 'int', nullable: true })
  durationCycles: number | null;

  @Column({ name: 'valid_from', type: 'timestamptz', nullable: true })
  validFrom: Date | null;

  @Column({ name: 'valid_until', type: 'timestamptz', nullable: true })
  validUntil: Date | null;

  /** Total times the coupon can be redeemed across all restaurants (null = unlimited). */
  @Column({ name: 'max_redemptions', type: 'int', nullable: true })
  maxRedemptions: number | null;

  @Column({ name: 'per_org_limit', type: 'int', default: 1 })
  perOrgLimit: number;

  /** Empty = every plan. Otherwise only these plan codes. */
  @Column({ name: 'applicable_plan_codes', type: 'simple-array', default: '' })
  applicablePlanCodes: string[];

  /** Empty = monthly and yearly. Otherwise MONTHLY and/or YEARLY. */
  @Column({ name: 'applicable_intervals', type: 'simple-array', default: '' })
  applicableIntervals: string[];

  /** When set, only this organisation can use the coupon (a private deal). */
  @Column({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId: string | null;

  @Column({ name: 'redemption_count', type: 'int', default: 0 })
  redemptionCount: number;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'created_by', type: 'varchar', length: 120, nullable: true })
  createdBy: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
