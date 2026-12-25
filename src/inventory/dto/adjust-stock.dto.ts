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
  Max,
  Min,
  NotEquals,
} from 'class-validator';
import { Type } from 'class-transformer';
import { StockMovementType } from '../../common/enums/index.js';

export class AdjustStockDto {
  /** Signed change in stock: e.g. -5.2 for spoilage/breakage or +10.0 for correction */
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 }, { message: 'The change must be a number with at most 3 decimals' })
  @Min(-99_999_999, { message: 'That quantity is too large' })
  @Max(99_999_999, { message: 'That quantity is too large' })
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
