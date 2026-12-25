import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  Max,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { OrderType, PaymentMethod } from '../../common/enums/index.js';

/** A value the caller actually sent (optional fields are validated whenever they are present). */
const given = (v: unknown) => v !== undefined && v !== null && v !== '';

export class SelectedModifierDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name: string;

  /** The add-on group's id, so an option name shared by two groups is never confused. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  modifierId?: string;

  /** Display only: IGNORED by the server, which prices every add-on from the menu. */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  price?: number;
}

export class CreateOrderItemDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  menuItemId: string;

  /** Display only: IGNORED by the server, which takes the name from the menu. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  name?: string;

  /** Display only: IGNORED by the server, which takes the price from the menu. */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  price?: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(99)
  quantity: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => SelectedModifierDto)
  selectedModifiers?: SelectedModifierDto[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

/** Where the guest's phone says it is. Used once, to decide whether they are at the restaurant; never stored (see restaurants/geofence.ts). */
export class GuestLocationDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude: number;

  @IsNumber()
  @Min(0)
  accuracyMeters: number;
}

export class CreateOrderDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  restaurantSlug: string;

  @IsOptional()
  @IsEnum(OrderType)
  orderType?: OrderType;

  /** tableNumber is mandatory only for DINE_IN orders */
  @ValidateIf((o) => !o.orderType || o.orderType === OrderType.DINE_IN)
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  tableNumber?: string;

  /** customerName for takeaway pickup or delivery. A guest's takeaway needs one too, checked in the service, because a parcel
   *  taken at the counter by staff does not (T-094). */
  @ValidateIf((o) => o.orderType === OrderType.DELIVERY || given(o.customerName))
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  customerName?: string;

  /** Delivery specific requirements */
  @ValidateIf((o) => o.orderType === OrderType.DELIVERY)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  deliveryAddress?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  deliveryInstructions?: string;

  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentMethod?: PaymentMethod;

  /** A delivery needs one, checked in the service: a guest who confirmed a code has given it there (see verificationToken). */
  @ValidateIf((o) => given(o.customerPhone))
  @IsString()
  @IsNotEmpty()
  @Matches(/^\+?[0-9][0-9 -]{6,18}$/, { message: 'Enter a valid phone number' })
  customerPhone?: string;

  /** The diner ticked "I agree to the Privacy Notice". Required whenever a name, phone number or address is given. */
  @IsOptional()
  @IsBoolean()
  consentAccepted?: boolean;

  /**
   * The guest ticked "Add the optional service charge". Off unless sent as true: a restaurant may not add it automatically or by
   * default (CCPA guidelines, 4 July 2022). The rate always comes from the outlet's settings, never from the request.
   */
  @IsOptional()
  @IsBoolean()
  addServiceCharge?: boolean;

  /** The secret part of the table's QR code. A guest's dine-in order needs it; staff orders do not. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  tableKey?: string;

  /** Proof that the guest confirmed the code sent to them, from POST /guest-verification/confirm. */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  verificationToken?: string;

  /** Needed only when the outlet limits ordering to guests who are there. */
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => GuestLocationDto)
  location?: GuestLocationDto;

  /**
   * The total the guest was shown, in rupees. Never used for pricing: when the bill would come out higher (a price or tax changed
   * while the dish sat in the cart) the order is refused, so nobody is charged more than they agreed to.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  expectedTotal?: number;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(60)
  @ValidateNested({ each: true })
  @Type(() => CreateOrderItemDto)
  items: CreateOrderItemDto[];
}
