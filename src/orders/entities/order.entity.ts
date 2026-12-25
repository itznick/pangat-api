// ─────────────────────────────────────────────────────────────────────────────
// src/orders/entities/order.entity.ts
// ─────────────────────────────────────────────────────────────────────────────

import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  UpdateDateColumn,
  VersionColumn,
  Index,
} from 'typeorm';
import {
  OrderStatus,
  OrderType,
  PaymentMethod,
  PaymentStatus,
} from '../../common/enums/index.js';
import { Restaurant } from '../../restaurants/entities/restaurant.entity.js';
import { OrderItem } from './order-item.entity.js';
import { decimalTransformer, nullableDecimalTransformer } from '../../common/transformers/decimal.transformer.js';

@Index('idx_orders_restaurant_created', ['restaurantId', 'createdAt'])
@Index('idx_orders_restaurant_status', ['restaurantId', 'orderStatus'])
@Entity('orders')
export class Order {
  /** Format: ORD-XXXX — set by service layer before save */
  @PrimaryColumn({ length: 20 })
  id: string;

  /** High-entropy diner tracking token for secure, non-enumerable public tracking */
  @Column({ name: 'tracking_token', type: 'varchar', length: 64, nullable: true, unique: true })
  trackingToken: string | null;

  @Column({ name: 'restaurant_id' })
  restaurantId: string;

  @ManyToOne(() => Restaurant, (r) => r.orders, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'restaurant_id' })
  restaurant: Restaurant;

  /** Order fulfillment type: DINE_IN, TAKEAWAY, or DELIVERY */
  @Column({
    name: 'order_type',
    type: 'enum',
    enum: OrderType,
    default: OrderType.DINE_IN,
  })
  orderType: OrderType;

  /** Table number string: '01' … '12' (nullable for TAKEAWAY and DELIVERY) */
  @Column({ name: 'table_number', type: 'varchar', length: 10, nullable: true })
  tableNumber: string | null;

  /** Customer name for takeaway pickup and delivery orders */
  @Column({ name: 'customer_name', type: 'varchar', length: 100, nullable: true })
  customerName: string | null;

  @Column({ name: 'customer_phone', type: 'varchar', length: 15, nullable: true })
  customerPhone: string | null;

  /** The guest's email, confirmed with a code before the order was accepted (see guest-verification). NULL on staff walk-ins and old orders. */
  @Column({ name: 'customer_email', type: 'varchar', length: 180, nullable: true })
  customerEmail: string | null;

  /** When and how the guest proved who they are. The channel says WHAT was proved: 'EMAIL' confirms the address, not the mobile number. */
  @Column({ name: 'contact_verified_at', type: 'timestamptz', nullable: true })
  contactVerifiedAt: Date | null;

  @Column({ name: 'contact_channel', type: 'varchar', length: 10, nullable: true })
  contactChannel: string | null;

  /** Statutory serial number, issued when the bill is paid (CGST Rule 46). Never changes once issued. */
  @Column({ name: 'bill_number', type: 'varchar', length: 16, nullable: true })
  billNumber: string | null;

  @Column({ name: 'bill_issued_at', type: 'timestamptz', nullable: true })
  billIssuedAt: Date | null;

  /** Privacy notice version the diner accepted, and when (required whenever personal details are collected) */
  @Column({ name: 'consent_version', type: 'varchar', length: 20, nullable: true })
  consentVersion: string | null;

  @Column({ name: 'consent_at', type: 'timestamptz', nullable: true })
  consentAt: Date | null;

  /** Delivery fulfillment details */
  @Column({ name: 'delivery_address', type: 'text', nullable: true })
  deliveryAddress: string | null;

  @Column({ name: 'delivery_instructions', type: 'text', nullable: true })
  deliveryInstructions: string | null;

  @Column({
    name: 'delivery_fee',
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0.00,
    transformer: decimalTransformer,
  })
  deliveryFee: number = 0;

  @Column({ name: 'dispatched_at', type: 'timestamp with time zone', nullable: true })
  dispatchedAt: Date | null;

  @Column({ name: 'delivered_at', type: 'timestamp with time zone', nullable: true })
  deliveredAt: Date | null;

  @Column({ name: 'dispatched_by_staff_id', type: 'uuid', nullable: true })
  dispatchedByStaffId: string | null;

  @Column({
    name: 'order_status',
    type: 'enum',
    enum: OrderStatus,
    default: OrderStatus.RECEIVED,
  })
  orderStatus: OrderStatus;

  @Column({
    name: 'payment_status',
    type: 'enum',
    enum: PaymentStatus,
    default: PaymentStatus.PENDING,
  })
  paymentStatus: PaymentStatus;

  @Column({
    name: 'payment_method',
    type: 'enum',
    enum: PaymentMethod,
    nullable: true,
  })
  paymentMethod: PaymentMethod | null;

  @Column({ name: 'subtotal', type: 'decimal', precision: 10, scale: 2, transformer: decimalTransformer })
  subtotal: number;

  @Column({ name: 'gst_amount', type: 'decimal', precision: 10, scale: 2, transformer: decimalTransformer })
  gstAmount: number;

  @Column({ name: 'service_charge_amount', type: 'decimal', precision: 10, scale: 2, default: 0, transformer: decimalTransformer })
  serviceChargeAmount: number;

  /** The outlet's service charge % when the order was placed; edits re-price with it (T-081). NULL on older orders. */
  @Column({ name: 'service_charge_percent', type: 'decimal', precision: 5, scale: 2, nullable: true, transformer: nullableDecimalTransformer })
  serviceChargePercent: number | null;

  /** The outlet's GST % when the order was placed; the bill prints it and edits re-price with it (T-117). NULL on older orders. */
  @Column({ name: 'gst_percent', type: 'decimal', precision: 5, scale: 2, nullable: true, transformer: nullableDecimalTransformer })
  gstPercent: number | null;

  /**
   * The guest chose the service charge (or asked staff to add it). Never true by default: CCPA guidelines (4 July 2022), upheld by
   * the Delhi High Court on 28 March 2025, bar adding it automatically. service_charge_percent above is the rate that was offered.
   */
  @Column({ name: 'service_charge_included', type: 'boolean', default: false })
  serviceChargeIncluded: boolean;

  /** GST is on food + service charge + delivery fee (orders from migration 025 on). false = older bill, GST on food only (T-097). */
  @Column({ name: 'gst_on_charges', type: 'boolean', default: false })
  gstOnCharges: boolean;

  @Column({ name: 'total_amount', type: 'decimal', precision: 10, scale: 2, transformer: decimalTransformer })
  totalAmount: number;

  /** Hash of the guest's request. Same idempotency key + same request = the original order; same key + a different request = 409. */
  @Column({ name: 'request_hash', type: 'char', length: 64, nullable: true })
  requestHash: string | null;

  /** Customer idempotency key stored to deduplicate on replay */
  @Column({ name: 'idempotency_key', length: 100, unique: true })
  idempotencyKey: string;

  /** Timestamp when payment was settled at counter or online */
  @Column({ name: 'settled_at', type: 'timestamp with time zone', nullable: true })
  settledAt: Date | null;

  /** Stage transition timestamps for SLA and KDS duration analytics */
  @Column({ name: 'preparing_at', type: 'timestamp with time zone', nullable: true })
  preparingAt: Date | null;

  @Column({ name: 'ready_at', type: 'timestamp with time zone', nullable: true })
  readyAt: Date | null;

  @Column({ name: 'completed_at', type: 'timestamp with time zone', nullable: true })
  completedAt: Date | null;

  /** Cancellation tracking */
  @Column({ name: 'cancellation_reason', type: 'text', nullable: true })
  cancellationReason: string | null;

  @Column({ name: 'cancelled_at', type: 'timestamp with time zone', nullable: true })
  cancelledAt: Date | null;

  @Column({ name: 'cancelled_by_staff_id', type: 'uuid', nullable: true })
  cancelledByStaffId: string | null;

  /** Refund management fields */
  @Column({
    name: 'refund_amount',
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0.00,
    transformer: decimalTransformer,
  })
  refundAmount: number = 0;

  @Column({ name: 'refund_reason', type: 'text', nullable: true })
  refundReason: string | null;

  @Column({ name: 'refunded_at', type: 'timestamp with time zone', nullable: true })
  refundedAt: Date | null;

  @Column({ name: 'refunded_by_staff_id', type: 'uuid', nullable: true })
  refundedByStaffId: string | null;

  /** Optimistic concurrency version lock */
  @VersionColumn({ default: 1 })
  version: number;

  /** Diner feedback & rating stored as json */
  @Column({ type: 'jsonb', nullable: true })
  feedback: {
    rating: number;
    tags: string[];
    comment?: string;
    submittedAt?: Date | string;
  } | null;

  @OneToMany(() => OrderItem, (item) => item.order, {
    cascade: true,
    eager: true,
  })
  items: OrderItem[];

  @CreateDateColumn({ name: 'created_at', type: 'timestamp with time zone' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp with time zone' })
  updatedAt: Date;
}
