// ─────────────────────────────────────────────────────────────────────────────
// src/tables/entities/table.entity.ts
// ─────────────────────────────────────────────────────────────────────────────

import {
  BeforeInsert,
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';
import { TableStatus } from '../../common/enums/index.js';
import { Restaurant } from '../../restaurants/entities/restaurant.entity.js';
import { newTableKey } from '../table-key.js';

@Index('idx_tables_restaurant', ['restaurantId'])
@Entity('tables')
export class Table {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'restaurant_id' })
  restaurantId: string;

  @ManyToOne(() => Restaurant, (r) => r.tables, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'restaurant_id' })
  restaurant: Restaurant;

  /** Two-digit zero-padded number: '01' … '12' */
  @Column({ name: 'table_number', length: 10 })
  tableNumber: string;

  @Column({ name: 'qr_code_url', type: 'varchar', nullable: true, length: 255 })
  qrCodeUrl: string | null;

  /**
   * The secret part of this table's QR code. A guest order for the table is accepted only with it, so changing the table number in the
   * link does not work. Never selected by default: a query must ask for it by name, so it cannot slip out with an order or a live event.
   */
  @Column({ name: 'qr_token', type: 'varchar', length: 32, nullable: true, select: false })
  qrToken?: string | null;

  /** Every way of creating a table (sign-up, provisioning, a new outlet, the Tables screen) gives it its own key. */
  @BeforeInsert()
  fillKey() {
    this.qrToken ??= newTableKey();
  }

  @Column({
    type: 'enum',
    enum: TableStatus,
    default: TableStatus.VACANT,
  })
  status: TableStatus;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
