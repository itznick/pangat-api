import { IsIn, IsNotEmpty, IsNumber, IsOptional, IsPositive, IsString, MaxLength, MinLength } from 'class-validator';
import { Type } from 'class-transformer';

export class ProcessRefundDto {
  @IsNotEmpty()
  @IsIn(['COUNTER_CASH', 'GATEWAY_VERIFIED', 'RAZORPAY'], {
    message: 'refundMethod must be COUNTER_CASH, GATEWAY_VERIFIED or RAZORPAY',
  })
  /** RAZORPAY = Pangat sends the money back through the restaurant's connected Razorpay account (online payments only). */
  refundMethod: 'COUNTER_CASH' | 'GATEWAY_VERIFIED' | 'RAZORPAY';

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @IsPositive({ message: 'Refund amount must be greater than zero' })
  amount?: number;

  @IsNotEmpty({ message: 'A refund reason is required' })
  @IsString()
  @MinLength(3, { message: 'Reason must be at least 3 characters long' })
  reason: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  providerReference?: string;

  @IsNotEmpty({ message: 'idempotencyKey is required to prevent duplicate refunds' })
  @IsString()
  @MaxLength(100)
  idempotencyKey: string;
}
