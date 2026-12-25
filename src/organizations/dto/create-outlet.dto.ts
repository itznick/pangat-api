// ─────────────────────────────────────────────────────────────────────────────
// src/organizations/dto/create-outlet.dto.ts
// ─────────────────────────────────────────────────────────────────────────────

import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  Min,
  Max,
  MaxLength,
  Matches, ValidateIf } from 'class-validator';
import { Transform, Type } from 'class-transformer';

export class CreateOutletDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, { message: 'slug may only contain lowercase letters, numbers and hyphens' })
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

  @IsString()
  @IsOptional()
  @MaxLength(30)
  phone?: string;

  @IsString()
  @IsOptional()
  @MaxLength(180)
  email?: string;

  @Type(() => Number)
  @IsNumber()
  @IsOptional()
  @Min(0)
  @Max(28)
  gstPercentage?: number;

  @Type(() => Number)
  @IsNumber()
  @IsOptional()
  @Min(1)
  @Max(100)
  tableCount?: number;
}
