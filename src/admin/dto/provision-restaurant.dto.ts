import { IsNotDisposableEmail } from '../../common/security/disposable-email.js';
import {
  IsEmail,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min, ValidateIf } from 'class-validator';

export class ProvisionRestaurantDto {
  // Step 1: Owner Details
  @IsString()
  @IsNotEmpty()
  brandName: string;

  @IsString()
  @IsNotEmpty()
  ownerFullName: string;

  @IsEmail()
  @IsNotEmpty()
  @IsNotDisposableEmail()
  email: string;

  @IsString()
  @IsNotEmpty()
  mobileNumber: string;

  @IsString()
  @IsOptional()
  password?: string; // Optional: auto-generated if omitted

  // Step 2: Outlet Setup
  @IsString()
  @IsNotEmpty()
  outletName: string;

  @IsString()
  @IsNotEmpty()
  slug: string;

  @IsString()
  @IsOptional()
  branchArea?: string;

  // Optional at creation: the owner adds and CONFIRMS their own UPI ID later; we never invent one.
  @ValidateIf((o) => o.upiVpa !== undefined && o.upiVpa !== null && o.upiVpa !== '') // blank = not provided
  @IsString()
  @Matches(/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9]{2,32}$/, { message: 'Enter a valid UPI ID such as name@bank' })
  upiVpa?: string;

  @IsString()
  @IsOptional()
  gstin?: string;

  @IsNumber()
  @IsOptional()
  @Min(0)
  gstPercentage?: number;

  // Step 3: Table Batch Ingestion
  @IsNumber()
  @IsOptional()
  @Min(1)
  @Max(100)
  indoorTableCount?: number;

  @IsNumber()
  @IsOptional()
  @Min(0)
  @Max(50)
  outdoorTableCount?: number;

  // Step 4: Menu Preset Selection
  @IsString()
  @IsOptional()
  menuPreset?: 'pune_cafe' | 'south_indian' | 'blank';

  // Lead linkage (optional)
  @IsString()
  @IsOptional()
  leadId?: string;

  /** Exceed the trial plan's table limit on purpose: needs the "subscriptions.manage" permission; the reason is written to the audit trail. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  limitOverrideReason?: string;
}
