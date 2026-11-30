// ─────────────────────────────────────────────────────────────────────────────
// src/subscriptions/entities/subscription-invoice.entity.ts
// ─────────────────────────────────────────────────────────────────────────────

import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { SubscriptionInvoiceStatus } from '../../common/enums/index.js';
import { OrganizationSubscription } from './organization-subscription.entity.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { decimalTransformer } from '../../common/transformers/decimal.transformer.js';

@Entity('subscription_invoices')
@Index(['organizationId', 'createdAt'])
@Index(['invoiceNumber'], { unique: true })
@Index(['razorpayPaymentId'], { unique: true })
export class SubscriptionInvoice {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'organization_id' })
  organization: Organization;

  @Column({ name: 'subscription_id', type: 'uuid' })
  subscriptionId: string;

  @ManyToOne(() => OrganizationSubscription, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'subscription_id' })
  subscription: OrganizationSubscription;

  @Column({ name: 'invoice_number', type: 'varchar', length: 50, unique: true })
  invoiceNumber: string;

  @Column({ name: 'billing_period_start', type: 'timestamptz' })
  billingPeriodStart: Date;

  @Column({ name: 'billing_period_end', type: 'timestamptz' })
  billingPeriodEnd: Date;

  @Column({
    name: 'base_amount',
    type: 'decimal',
    precision: 10,
    scale: 2,
    transformer: decimalTransformer,
  })
  baseAmount: number;

  @Column({
    name: 'tax_percentage',
    type: 'decimal',
    precision: 5,
    scale: 2,
    default: 18.00,
    transformer: decimalTransformer,
  })
  taxPercentage: number;

  @Column({
    name: 'tax_amount',
    type: 'decimal',
    precision: 10,
    scale: 2,
    transformer: decimalTransformer,
  })
  taxAmount: number;

  @Column({
    name: 'total_amount',
    type: 'decimal',
    precision: 10,
    scale: 2,
    transformer: decimalTransformer,
  })
  totalAmount: number;

  @Column({
    name: 'base_amount_paise',
    type: 'bigint',
    default: 0,
    transformer: decimalTransformer,
  })
  baseAmountPaise: number;

  @Column({
    name: 'tax_amount_paise',
    type: 'bigint',
    default: 0,
    transformer: decimalTransformer,
  })
  taxAmountPaise: number;

  @Column({
    name: 'total_amount_paise',
    type: 'bigint',
    default: 0,
    transformer: decimalTransformer,
  })
  totalAmountPaise: number;

  @Column({
    name: 'cgst_amount_paise',
    type: 'bigint',
    default: 0,
    transformer: decimalTransformer,
  })
  cgstAmountPaise: number;

  @Column({
    name: 'sgst_amount_paise',
    type: 'bigint',
    default: 0,
    transformer: decimalTransformer,
  })
  sgstAmountPaise: number;

  @Column({
    name: 'igst_amount_paise',
    type: 'bigint',
    default: 0,
    transformer: decimalTransformer,
  })
  igstAmountPaise: number;

  /** List price minus the taxable value, when a coupon was applied (paise). base_amount is the discounted, taxable value. */
  @Column({ name: 'discount_amount_paise', type: 'bigint', default: 0, transformer: decimalTransformer })
  discountAmountPaise: number;

  @Column({ name: 'coupon_code', type: 'varchar', length: 40, nullable: true })
  couponCode: string | null;

  @Column({ name: 'state_code', type: 'varchar', length: 10, nullable: true })
  stateCode: string | null;

  @Column({ name: 'buyer_gstin', type: 'varchar', length: 20, nullable: true })
  buyerGstin: string | null;

  @Column({
    type: 'enum',
    enum: SubscriptionInvoiceStatus,
    default: SubscriptionInvoiceStatus.DRAFT,
  })
  status: SubscriptionInvoiceStatus;

  @Column({ name: 'razorpay_payment_id', type: 'varchar', length: 100, nullable: true })
  razorpayPaymentId: string | null;

  @Column({ name: 'razorpay_invoice_id', type: 'varchar', length: 100, nullable: true })
  razorpayInvoiceId: string | null;

  @Column({ type: 'varchar', length: 30, default: 'razorpay' })
  gateway: string;

  @Column({ name: 'payment_method', type: 'varchar', length: 30, nullable: true })
  paymentMethod: string | null;

  @Column({ name: 'failure_reason', type: 'text', nullable: true })
  failureReason: string | null;

  @Column({ name: 'refunded_amount_paise', type: 'bigint', default: 0, transformer: decimalTransformer })
  refundedAmountPaise: number;

  @Column({ name: 'refunded_at', type: 'timestamptz', nullable: true })
  refundedAt: Date | null;

  @Column({ name: 'paid_at', type: 'timestamptz', nullable: true })
  paidAt: Date | null;

  @Column({ name: 'invoice_pdf_url', type: 'text', nullable: true })
  invoicePdfUrl: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
