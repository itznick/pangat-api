import { Type } from 'class-transformer';
import { ModifierType } from '../../common/enums/index.js';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsNotEmpty, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';

/** Highest menu or add-on price the API accepts, in rupees (T-082) */
export const MAX_MENU_PRICE = 100000;

export class ModifierOptionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name: string;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'An add-on price must be a number in rupees, with at most 2 decimals' })
  @Min(0, { message: 'An add-on price cannot be negative' })
  @Max(MAX_MENU_PRICE, { message: `An add-on price cannot be more than ₹${MAX_MENU_PRICE}` })
  price: number;
}

export class ModifierGroupDto {
  /** Sent back by the dish editor when it re-saves existing groups; ignored (groups are replaced as a whole) */
  @IsOptional()
  @IsString()
  id?: string;

  @IsOptional()
  @IsString()
  menuItemId?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name: string;

  @IsOptional()
  @IsIn(Object.values(ModifierType), { message: 'An add-on group type must be SINGLE (choose one) or MULTIPLE (choose any)' })
  type?: ModifierType;

  @IsOptional()
  @IsBoolean()
  isRequired?: boolean;

  @IsArray({ message: 'Add-on options must be a list' })
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ModifierOptionDto)
  options: ModifierOptionDto[];
}

export class CreateItemDto {
  @IsString()
  @MaxLength(200, { message: 'A dish name can be at most 200 characters' })
  name: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Price must be a number in rupees, with at most 2 decimals' })
  @Min(0.01, { message: 'Price must be at least ₹0.01' })
  @Max(MAX_MENU_PRICE, { message: `Price cannot be more than ₹${MAX_MENU_PRICE}` })
  price: number;

  @IsString()
  categoryId: string;

  @IsOptional()
  @IsBoolean()
  isVeg?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(20, { message: 'The dish picture is an emoji (at most 20 characters)' })
  imageUrl?: string;

  @IsOptional()
  @IsString()
  restaurantSlug?: string;

  @IsOptional()
  @IsString()
  restaurantId?: string;

  @IsOptional()
  @IsArray({ message: 'Add-ons must be a list of groups' })
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ModifierGroupDto)
  modifiers?: ModifierGroupDto[];
}

export class UpdateItemDto {
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: 'A dish name can be at most 200 characters' })
  name?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Price must be a number in rupees, with at most 2 decimals' })
  @Min(0.01, { message: 'Price must be at least ₹0.01' })
  @Max(MAX_MENU_PRICE, { message: `Price cannot be more than ₹${MAX_MENU_PRICE}` })
  price?: number;

  @IsOptional()
  @IsString()
  categoryId?: string;

  @IsOptional()
  @IsBoolean()
  isVeg?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(20, { message: 'The dish picture is an emoji (at most 20 characters)' })
  imageUrl?: string;

  @IsOptional()
  @IsBoolean()
  isAvailable?: boolean;

  @IsOptional()
  @IsArray({ message: 'Add-ons must be a list of groups' })
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ModifierGroupDto)
  modifiers?: ModifierGroupDto[];
}

export class ImportMenuDto {
  @IsOptional()
  @IsString()
  restaurantId?: string;

  @IsOptional()
  @IsString()
  restaurantSlug?: string;

  /** The CSV text itself (the browser reads the chosen file and sends its contents) */
  @IsString()
  csv: string;

  /** true = validate and preview only: nothing is written */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  /** also update the price of dishes that already exist (same category and name) */
  @IsOptional()
  @IsBoolean()
  updatePrices?: boolean;
}
