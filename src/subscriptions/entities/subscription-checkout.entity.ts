import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { decimalTransformer } from '../../common/transformers/decimal.transformer.js';

export type CheckoutStatus = 'CREATED' | 'AUTHENTICATED' | 'ACTIVATED' | 'FAILED' | 'CANCELLED' | 'SUPERSEDED';

/**
 * One attempt to start or change a paid subscription. The organisation's plan changes only when the gateway reports a captured
 * payment for this checkout's Razorpay subscription; until then this row is just the owner's intent.
 */
@Entity('subscription_checkouts')
@Index(['organizationId', 'createdAt'])
export class SubscriptionCheckout {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ name: 'plan_id', type: 'uuid' })
  planId: string;

  @Column({ name: 'coupon_id', type: 'uuid', nullable: true })
  couponId: string | null;

  @Column({ name: 'coupon_code', type: 'varchar', length: 40, nullable: true })
  couponCode: string | null;

  @Column({ type: 'varchar', length: 20, default: 'CREATED' })
  status: CheckoutStatus;

  @Column({ name: 'razorpay_plan_id', type: 'varchar', length: 100, nullable: true })
  razorpayPlanId: string | null;

  @Index({ unique: true, where: 'razorpay_subscription_id IS NOT NULL' })
  @Column({ name: 'razorpay_subscription_id', type: 'varchar', length: 100, nullable: true })
  razorpaySubscriptionId: string | null;

  @Column({ name: 'razorpay_payment_id', type: 'varchar', length: 100, nullable: true })
  razorpayPaymentId: string | null;

  /** The gateway subscription this one replaces (plan change). It is cancelled at the gateway so the customer is never charged twice. */
  @Column({ name: 'replaces_razorpay_subscription_id', type: 'varchar', length: 100, nullable: true })
  replacesRazorpaySubscriptionId: string | null;

  @Column({ name: 'list_base_paise', type: 'bigint', transformer: decimalTransformer })
  listBasePaise: number;

  @Column({ name: 'discount_paise', type: 'bigint', default: 0, transformer: decimalTransformer })
  discountPaise: number;

  /** Price per cycle after discount, before GST. */
  @Column({ name: 'base_paise', type: 'bigint', transformer: decimalTransformer })
  basePaise: number;

  @Column({ name: 'tax_percentage', type: 'decimal', precision: 5, scale: 2, default: 18.0, transformer: decimalTransformer })
  taxPercentage: number;

  /** What the gateway charges each cycle, GST included. */
  @Column({ name: 'total_paise', type: 'bigint', transformer: decimalTransformer })
  totalPaise: number;

  /** Discounted payments this checkout buys (null = every payment). */
  @Column({ name: 'coupon_cycles', type: 'int', nullable: true })
  couponCycles: number | null;

  /** When the first payment is taken. Null = right away. Set to the end of a free trial or of an already-paid period. */
  @Column({ name: 'start_at', type: 'timestamptz', nullable: true })
  startAt: Date | null;

  @Column({ name: 'short_url', type: 'text', nullable: true })
  shortUrl: string | null;

  @Column({ name: 'failure_reason', type: 'text', nullable: true })
  failureReason: string | null;

  @Column({ name: 'created_by', type: 'varchar', length: 120, nullable: true })
  createdBy: string | null;

  @Column({ name: 'activated_at', type: 'timestamptz', nullable: true })
  activatedAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
