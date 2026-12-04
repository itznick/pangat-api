import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { decimalTransformer } from '../../common/transformers/decimal.transformer.js';

export type OrderPaymentStatus = 'CREATED' | 'CAPTURED' | 'FAILED' | 'NEEDS_REFUND' | 'REFUNDED' | 'PARTIALLY_REFUNDED';

/** One Razorpay order created for a guest's order. The guest's order is marked paid only after this payment is verified with Razorpay. */
@Entity('order_payments')
@Index(['orderId', 'createdAt'])
@Index(['organizationId', 'createdAt'])
export class OrderPayment {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'order_id', type: 'varchar', length: 20 })
  orderId: string;

  @Column({ name: 'restaurant_id', type: 'uuid' })
  restaurantId: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ name: 'payment_account_id', type: 'uuid', nullable: true })
  paymentAccountId: string | null;

  @Column({ name: 'razorpay_account_id', type: 'varchar', length: 40 })
  razorpayAccountId: string;

  @Column({ type: 'varchar', length: 10 })
  mode: string;

  @Index({ unique: true })
  @Column({ name: 'razorpay_order_id', type: 'varchar', length: 60 })
  razorpayOrderId: string;

  @Index({ unique: true })
  @Column({ name: 'razorpay_payment_id', type: 'varchar', length: 60, nullable: true })
  razorpayPaymentId: string | null;

  /** Always computed from the stored order, never from the browser. */
  @Column({ name: 'amount_paise', type: 'bigint', transformer: decimalTransformer })
  amountPaise: number;

  @Column({ type: 'varchar', length: 3, default: 'INR' })
  currency: string;

  @Column({ type: 'varchar', length: 20, default: 'CREATED' })
  status: OrderPaymentStatus;

  @Column({ type: 'varchar', length: 30, nullable: true })
  method: string | null;

  @Column({ name: 'signature_valid', type: 'boolean', nullable: true })
  signatureValid: boolean | null;

  @Column({ name: 'failure_reason', type: 'text', nullable: true })
  failureReason: string | null;

  @Column({ name: 'refunded_paise', type: 'bigint', default: 0, transformer: decimalTransformer })
  refundedPaise: number;

  @Column({ name: 'verified_at', type: 'timestamptz', nullable: true })
  verifiedAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
