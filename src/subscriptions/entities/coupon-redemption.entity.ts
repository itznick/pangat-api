import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { decimalTransformer } from '../../common/transformers/decimal.transformer.js';

@Entity('coupon_redemptions')
@Index(['couponId', 'organizationId'])
@Index(['checkoutId'], { unique: true })
export class CouponRedemption {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'coupon_id', type: 'uuid' })
  couponId: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ name: 'checkout_id', type: 'uuid' })
  checkoutId: string;

  @Column({ name: 'discount_paise', type: 'bigint', default: 0, transformer: decimalTransformer })
  discountPaise: number;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
