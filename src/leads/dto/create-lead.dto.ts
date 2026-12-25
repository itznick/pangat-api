import { Equals, IsBoolean, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class CreateLeadDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(180)
  restaurantName: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  @Matches(/^(\D*\d){10,15}\D*$/, { message: 'Enter a phone number we can reach you on, with all 10 digits' })
  phone: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  city: string;

  @IsString()
  @IsOptional()
  @MaxLength(50)
  tableCount?: string;

  @IsString()
  @IsOptional()
  @MaxLength(2000)
  notes?: string;

  /** Must be true: we only store contact details of people who accepted the Privacy Notice */
  @IsBoolean()
  @Equals(true, { message: 'Please accept the Privacy Notice so we can contact you' })
  consentAccepted: boolean;
}
