import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';
import { decimalTransformer } from '../../common/transformers/decimal.transformer.js';

/** A refund of an online payment, unique per Razorpay refund id: made from Pangat, or noticed from Razorpay (e.g. done in their dashboard). */
@Entity('order_payment_refunds')
@Index(['orderPaymentId'])
export class OrderPaymentRefund {
  @PrimaryColumn({ name: 'razorpay_refund_id', type: 'varchar', length: 60 })
  razorpayRefundId: string;

  @Column({ name: 'order_payment_id', type: 'uuid' })
  orderPaymentId: string;

  @Column({ name: 'amount_paise', type: 'bigint', transformer: decimalTransformer })
  amountPaise: number;

  @Column({ type: 'varchar', length: 12 })
  source: 'PANGAT' | 'RAZORPAY';

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
