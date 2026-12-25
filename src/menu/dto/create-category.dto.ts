import { IsNotEmpty, IsInt, IsOptional, IsString, MaxLength } from 'class-validator';
import { Type } from 'class-transformer';

export class CreateCategoryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100, { message: 'A category name can be at most 100 characters' })
  name: string;

  @IsOptional()
  @IsString()
  restaurantId?: string;

  @IsOptional()
  @IsString()
  restaurantSlug?: string;

  @Type(() => Number)
  @IsOptional()
  @IsInt()
  sortOrder?: number;
}

export class UpdateCategoryDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100, { message: 'A category name can be at most 100 characters' })
  name?: string;

  @Type(() => Number)
  @IsOptional()
  @IsInt()
  sortOrder?: number;
}
