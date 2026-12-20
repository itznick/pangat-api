import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

/** Add (true) or remove (false) the optional service charge on an unpaid bill. */
export class SetServiceChargeDto {
  @IsBoolean()
  include: boolean;

  /** The guest's private tracking token, when the guest (not staff) makes the change. */
  @IsOptional()
  @IsString()
  @MaxLength(128)
  token?: string;
}
