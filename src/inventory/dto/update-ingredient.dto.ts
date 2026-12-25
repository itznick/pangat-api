// ─────────────────────────────────────────────────────────────────────────────
// src/inventory/dto/update-ingredient.dto.ts
// ─────────────────────────────────────────────────────────────────────────────

import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { UnitOfMeasure } from '../../common/enums/index.js';

export class UpdateIngredientDto {
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  sku?: string;

  @IsOptional()
  @IsEnum(UnitOfMeasure)
  unit?: UnitOfMeasure;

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

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
