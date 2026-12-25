// ─────────────────────────────────────────────────────────────────────────────
// src/inventory/dto/receive-stock.dto.ts
// ─────────────────────────────────────────────────────────────────────────────

import {
  IsArray,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class ReceivedItemDto {
  @IsUUID()
  @IsNotEmpty()
  ingredientId: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 }, { message: 'Received quantity must be a number with at most 3 decimals' })
  @Min(0.001, { message: 'Received quantity must be greater than 0' })
  @Max(99_999_999, { message: 'That quantity is too large' })
  quantity: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(9_999_999, { message: 'That cost is too large' })
  costPerUnit?: number;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class ReceiveStockDto {
  @IsUUID()
  @IsNotEmpty()
  restaurantId: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReceivedItemDto)
  items: ReceivedItemDto[];

  @IsOptional()
  @IsString()
  invoiceNumber?: string;

  @IsOptional()
  @IsString()
  supplierName?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}
