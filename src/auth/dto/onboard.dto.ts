import { IsNotDisposableEmail } from '../../common/security/disposable-email.js';
// ─────────────────────────────────────────────────────────────────────────────
// src/auth/dto/onboard.dto.ts
// Multi-tenant Brand, Outlet, and Floor batch onboarding DTO
// ─────────────────────────────────────────────────────────────────────────────

import {
  IsString,
  IsNotEmpty,
  IsEmail,
  MaxLength,
  MinLength,
  IsOptional,
  IsNumber,
  Min,
  Max,
  ValidateNested,
  ValidateIf,
  Matches,
} from 'class-validator';
import { IsAcceptablePassword } from '../../common/security/password-policy.js';
import { Transform, Type } from 'class-transformer';

export class StoreManagerDto {
  @IsString()
  @IsOptional()
  @MaxLength(120)
  name?: string;

  @ValidateIf((o) => typeof o.email === 'string' && o.email.trim().length > 0)
  @IsEmail({}, { message: 'Please provide a valid store manager email' })
  @IsOptional()
  @IsNotDisposableEmail()
  email?: string;

  @IsString()
  @IsOptional()
  password?: string;
}

export class OnboardDto {
  // Step 1: Brand & Super Owner
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  brandName: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  ownerFullName: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  mobileNumber: string;

  @IsEmail({}, { message: 'Please provide a valid owner email' })
  @MaxLength(180)
  @IsNotDisposableEmail()
  email: string;

  @IsString()
  @IsAcceptablePassword()
  password: string;

  /** 6-digit code emailed by POST /auth/signup-otp; required only when email verification on sign-up is switched on */
  @IsString()
  @IsOptional()
  emailOtp?: string;

  // Step 2: Outlet Details
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  outletName: string;

  @IsString()
  @IsOptional()
  @MaxLength(140)
  branchArea?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  slug: string;

  // Optional at creation: the owner adds and CONFIRMS their own UPI ID later; we never invent one.
  @ValidateIf((o) => o.upiVpa !== undefined && o.upiVpa !== null && o.upiVpa !== '') // blank = not provided
  @IsString()
  @Matches(/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9]{2,32}$/, { message: 'Enter a valid UPI ID such as name@bank' })
  upiVpa?: string;

  // Printed on every bill, so the same rule as Settings applies here: a mistyped number must not reach guests' tax invoices
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @ValidateIf((o) => o.gstin !== undefined && o.gstin !== null && o.gstin !== '') // blank = not registered
  @IsString()
  @Matches(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, { message: 'Enter a valid 15-character GSTIN, for example 27AAAAA0000A1Z5' })
  gstin?: string;

  @Type(() => Number)
  @IsNumber()
  @IsOptional()
  @Min(0)
  @Max(28)
  gstPercentage?: number;

  // Step 3: Floor Batch Generator
  @Type(() => Number)
  @IsNumber()
  @IsOptional()
  @Min(1)
  @Max(100)
  indoorTableCount?: number;

  @Type(() => Number)
  @IsNumber()
  @IsOptional()
  @Min(0)
  @Max(50)
  outdoorTableCount?: number;

  // Step 4: Starter Menu Choice
  @IsString()
  @IsOptional()
  menuPreset?: 'pune_cafe' | 'south_indian' | 'empty';

  // Step 5: Team & Roles
  @IsString()
  @IsOptional()
  teamMode?: 'solo' | 'with_team';

  @ValidateIf((o) => o.teamMode === 'with_team' && !!o.storeManager && typeof o.storeManager.email === 'string' && o.storeManager.email.trim().length > 0)
  @ValidateNested()
  @Type(() => StoreManagerDto)
  @IsOptional()
  storeManager?: StoreManagerDto;

  @IsString()
  @IsOptional()
  @Matches(/^\d{4,6}$/, { message: 'Kitchen PIN must be 4 to 6 digits' })
  kitchenPin?: string;
}
