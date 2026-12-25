import { Type } from 'class-transformer';
import {
  ValidateIf,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { GEOFENCE_RADIUS } from '../geofence.js';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

class DayHoursDto {
  @IsBoolean()
  closed: boolean;

  @Matches(HHMM, { message: 'open must be HH:mm' })
  open: string;

  @Matches(HHMM, { message: 'close must be HH:mm' })
  close: string;
}

class WeekHoursDto {
  @IsOptional() @ValidateNested() @Type(() => DayHoursDto) sun?: DayHoursDto;
  @IsOptional() @ValidateNested() @Type(() => DayHoursDto) mon?: DayHoursDto;
  @IsOptional() @ValidateNested() @Type(() => DayHoursDto) tue?: DayHoursDto;
  @IsOptional() @ValidateNested() @Type(() => DayHoursDto) wed?: DayHoursDto;
  @IsOptional() @ValidateNested() @Type(() => DayHoursDto) thu?: DayHoursDto;
  @IsOptional() @ValidateNested() @Type(() => DayHoursDto) fri?: DayHoursDto;
  @IsOptional() @ValidateNested() @Type(() => DayHoursDto) sat?: DayHoursDto;
}

class OrderTypesDto {
  @IsOptional() @IsBoolean() dineIn?: boolean;
  @IsOptional() @IsBoolean() takeaway?: boolean;
  @IsOptional() @IsBoolean() delivery?: boolean;
}

class PaymentsDto {
  @IsOptional() @IsBoolean() upi?: boolean;
  @IsOptional() @IsBoolean() payAtCounter?: boolean;
  @IsOptional() @IsBoolean() cod?: boolean;
  @IsOptional() @IsBoolean() online?: boolean;
}

class DeliveryDto {
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(1000) feeRupees?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100000) minOrderRupees?: number;
}

class GeofenceDto {
  @ValidateIf((o) => o.enabled !== undefined) @IsBoolean() enabled?: boolean;
  // null clears the point
  @IsOptional() @IsNumber() @Min(-90) @Max(90) latitude?: number | null;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) longitude?: number | null;
  @ValidateIf((o) => o.radiusMeters !== undefined) @IsInt() @Min(GEOFENCE_RADIUS.min) @Max(GEOFENCE_RADIUS.max) radiusMeters?: number;
  @ValidateIf((o) => o.includeTakeaway !== undefined) @IsBoolean() includeTakeaway?: boolean;
}

export class OperationsDto {
  @IsOptional() @IsBoolean() acceptingOrders?: boolean;
  @IsOptional() @IsString() @MaxLength(200) pausedMessage?: string;
  @IsOptional() @IsBoolean() enforceHours?: boolean;
  @IsOptional() @ValidateNested() @Type(() => WeekHoursDto) hours?: WeekHoursDto;
  @IsOptional() @ValidateNested() @Type(() => OrderTypesDto) orderTypes?: OrderTypesDto;
  @IsOptional() @ValidateNested() @Type(() => PaymentsDto) payments?: PaymentsDto;
  @IsOptional() @IsInt() @Min(1) @Max(180) avgPrepMinutes?: number;
  @IsOptional() @IsString() @MaxLength(240) receiptFooter?: string;
  @IsOptional() @IsBoolean() stewardCanSettle?: boolean;
  @IsOptional() @ValidateNested() @Type(() => DeliveryDto) delivery?: DeliveryDto;
  @IsOptional() @ValidateNested() @Type(() => GeofenceDto) geofence?: GeofenceDto;
}

export class UpdateSettingsDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(140)
  branchArea?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9]{2,32}$/, { message: 'Enter a valid UPI ID such as name@bank' })
  upiVpa?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(180)
  email?: string;

  @IsOptional()
  @ValidateIf((o) => o.gstin !== '' && o.gstin !== null)
  @IsString()
  @Matches(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, { message: 'Enter a valid 15-character GSTIN, for example 27AAAAA0000A1Z5' })
  gstin?: string;

  /** 14 digits, printed on every bill (FSSAI order). Leave empty only if you are not yet licensed. */
  @IsOptional()
  @ValidateIf((o) => o.fssaiLicense !== '' && o.fssaiLicense !== null)
  @IsString()
  @Matches(/^\d{14}$/, { message: 'The FSSAI licence number has 14 digits' })
  fssaiLicense?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  hsnSac?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(28)
  gstPercentage?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(20)
  serviceChargePercentage?: number;

  @IsOptional()
  @IsBoolean()
  isVegOnly?: boolean;

  @IsOptional()
  @IsBoolean()
  kdsNewOrderAlert?: boolean;

  @IsOptional()
  @IsBoolean()
  orderReadyChime?: boolean;

  @IsOptional()
  @IsBoolean()
  outOfStockNotification?: boolean;

  @IsOptional()
  @IsBoolean()
  autoDeductInventory?: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => OperationsDto)
  operations?: OperationsDto;
}
