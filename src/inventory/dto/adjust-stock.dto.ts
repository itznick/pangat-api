// ─────────────────────────────────────────────────────────────────────────────
// src/inventory/dto/adjust-stock.dto.ts
// ─────────────────────────────────────────────────────────────────────────────

import {
  IsIn,
  IsNotEmpty,
  MaxLength,
  IsNumber,
  IsOptional,
  IsString,
  NotEquals,
} from 'class-validator';
import { Type } from 'class-transformer';
import { StockMovementType } from '../../common/enums/index.js';

export class AdjustStockDto {
  /** Signed change in stock: e.g. -5.2 for spoilage/breakage or +10.0 for correction */
  @Type(() => Number)
  @IsNumber()
  @NotEquals(0, { message: 'Stock adjustment delta cannot be zero' })
  quantityDelta: number;

  @IsString()
  @IsNotEmpty({ message: 'A mandatory reason is required for any manual stock adjustment' })
  @MaxLength(300)
  reason: string;

  /** A manual change is a manual adjustment or wastage; order, delivery and opening movements are written by the system only (T-062). */
  @IsOptional()
  @IsIn([StockMovementType.MANUAL_ADJUSTMENT, StockMovementType.WASTAGE], { message: 'A manual change is either a manual adjustment or wastage' })
  type?: StockMovementType;
}
