import { IsBoolean, IsEmail, IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';
import { IsNotDisposableEmail } from '../../common/security/disposable-email.js';

export class RequestGuestCodeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  restaurantSlug: string;

  @IsString()
  @Matches(/^[6-9]\d{9}$/, { message: 'Enter a 10-digit mobile number' })
  phone: string;

  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(180)
  @IsNotDisposableEmail()
  email: string;

  /** The guest ticked the Privacy Notice: nothing is collected or sent before that. */
  @IsBoolean()
  consentAccepted: boolean;
}

export class ConfirmGuestCodeDto extends RequestGuestCodeDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code' })
  code: string;
}
