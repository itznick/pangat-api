import { IsNotDisposableEmail } from '../../common/security/disposable-email.js';
// ─────────────────────────────────────────────────────────────────────────────
// src/auth/dto/onboard.dto.ts
// Multi-tenant Brand, Outlet, and Floor batch onboarding DTO
// ─────────────────────────────────────────────────────────────────────────────

import {
  IsString,
  IsNotEmpty,
  IsEmail,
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
import { Type } from 'class-transformer';

export class StoreManagerDto {
  @IsString()
  @IsOptional()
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
  brandName: string;

  @IsString()
  @IsNotEmpty()
  ownerFullName: string;

  @IsString()
  @IsNotEmpty()
  mobileNumber: string;

  @IsEmail({}, { message: 'Please provide a valid owner email' })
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
  outletName: string;

  @IsString()
  @IsOptional()
  branchArea?: string;

  @IsString()
  @IsNotEmpty()
  slug: string;

  // Optional at creation: the owner adds and CONFIRMS their own UPI ID later; we never invent one.
  @ValidateIf((o) => o.upiVpa !== undefined && o.upiVpa !== null && o.upiVpa !== '') // blank = not provided
  @IsString()
  @Matches(/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9]{2,32}$/, { message: 'Enter a valid UPI ID such as name@bank' })
  upiVpa?: string;

  @IsString()
  @IsOptional()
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
