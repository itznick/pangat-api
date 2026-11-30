import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { decimalTransformer } from '../../common/transformers/decimal.transformer.js';

/** Razorpay plans cannot be edited, so each distinct amount we charge for a Pangat plan has its own Razorpay plan. */
@Entity('razorpay_plan_variants')
@Index(['planId', 'amountPaise', 'mode'], { unique: true })
@Index(['razorpayPlanId'], { unique: true })
export class RazorpayPlanVariant {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'plan_id', type: 'uuid' })
  planId: string;

  /** What the customer pays each cycle, GST included. */
  @Column({ name: 'amount_paise', type: 'bigint', transformer: decimalTransformer })
  amountPaise: number;

  @Column({ type: 'varchar', length: 10 })
  period: string;

  @Column({ name: 'razorpay_plan_id', type: 'varchar', length: 100 })
  razorpayPlanId: string;

  /** 'test' or 'live': a Razorpay plan id only exists in the mode that created it. */
  @Column({ type: 'varchar', length: 10, default: 'test' })
  mode: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
