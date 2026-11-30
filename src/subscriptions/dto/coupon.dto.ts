// ─────────────────────────────────────────────────────────────────────────────
// src/subscriptions/dto/coupon.dto.ts
// ─────────────────────────────────────────────────────────────────────────────

import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';

export class CreateCouponDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{3,40}$/, { message: 'Code must be 3-40 letters, digits, - or _' })
  code: string;

  @IsOptional() @IsString() @MaxLength(500)
  description?: string;

  @IsIn(['PERCENT', 'FLAT'])
  discountType: 'PERCENT' | 'FLAT';

  /** Percent (0-100] or rupees off the price before GST. */
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(10_000_000)
  discountValue: number;

  @IsOptional() @IsIn(['ONCE', 'REPEATING', 'FOREVER'])
  duration?: 'ONCE' | 'REPEATING' | 'FOREVER';

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(120)
  durationCycles?: number;

  @IsOptional() @IsDateString()
  validFrom?: string;

  @IsOptional() @IsDateString()
  validUntil?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  maxRedemptions?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000)
  perOrgLimit?: number;

  @IsOptional() @IsArray() @IsString({ each: true })
  applicablePlanCodes?: string[];

  @IsOptional() @IsArray() @IsIn(['MONTHLY', 'YEARLY'], { each: true })
  applicableIntervals?: string[];

  @IsOptional() @IsUUID()
  organizationId?: string;
}

/** Terms that decide how much a coupon takes off (type, value, duration) cannot change once anyone has used it; description, validity, caps and the on/off switch always can. */
export class UpdateCouponDto {
  @IsOptional() @IsString() @MaxLength(500)
  description?: string;

  @IsOptional() @IsIn(['PERCENT', 'FLAT'])
  discountType?: 'PERCENT' | 'FLAT';

  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(10_000_000)
  discountValue?: number;

  @IsOptional() @IsIn(['ONCE', 'REPEATING', 'FOREVER'])
  duration?: 'ONCE' | 'REPEATING' | 'FOREVER';

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(120)
  durationCycles?: number;

  @IsOptional() @IsString()
  validFrom?: string | null;

  @IsOptional() @IsString()
  validUntil?: string | null;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  maxRedemptions?: number | null;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000)
  perOrgLimit?: number;

  @IsOptional() @IsArray() @IsString({ each: true })
  applicablePlanCodes?: string[];

  @IsOptional() @IsArray() @IsIn(['MONTHLY', 'YEARLY'], { each: true })
  applicableIntervals?: string[];

  @IsOptional() @IsBoolean()
  isActive?: boolean;
}

export class QuoteDto {
  @IsString() @IsNotEmpty() @MaxLength(50)
  planCode: string;

  @IsOptional() @IsString() @MaxLength(40)
  couponCode?: string;
}

export class VerifyCheckoutDto {
  @IsString() @IsNotEmpty() @MaxLength(100)
  razorpay_payment_id: string;

  @IsString() @IsNotEmpty() @MaxLength(100)
  razorpay_subscription_id: string;

  @IsString() @IsNotEmpty() @MaxLength(200)
  razorpay_signature: string;
}
