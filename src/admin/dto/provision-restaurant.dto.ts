import { IsNotDisposableEmail } from '../../common/security/disposable-email.js';
import { Transform } from 'class-transformer';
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
  @MaxLength(120)
  brandName: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  ownerFullName: string;

  @IsEmail()
  @IsNotEmpty()
  @IsNotDisposableEmail()
  email: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  mobileNumber: string;

  @IsString()
  @IsOptional()
  password?: string; // Optional: auto-generated if omitted

  // Step 2: Outlet Setup
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  outletName: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  slug: string;

  @IsString()
  @IsOptional()
  @MaxLength(140)
  branchArea?: string;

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

  @IsNumber()
  @IsOptional()
  @Min(0)
  @Max(28)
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
