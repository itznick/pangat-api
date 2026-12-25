// ─────────────────────────────────────────────────────────────────────────────
// src/inventory/dto/create-ingredient.dto.ts
// ─────────────────────────────────────────────────────────────────────────────

import {
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { UnitOfMeasure } from '../../common/enums/index.js';

export class CreateIngredientDto {
  @IsUUID()
  @IsNotEmpty()
  restaurantId: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  sku?: string;

  @IsEnum(UnitOfMeasure)
  @IsNotEmpty()
  unit: UnitOfMeasure;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 }, { message: 'Opening stock must be a number with at most 3 decimals' })
  @Min(0)
  @Max(99_999_999, { message: 'That quantity is too large' })
  openingStock?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 }, { message: 'Minimum stock must be a number with at most 3 decimals' })
  @Min(0)
  @Max(99_999_999, { message: 'That quantity is too large' })
  minimumStock?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(9_999_999, { message: 'That cost is too large' })
  costPerUnit?: number;
}
