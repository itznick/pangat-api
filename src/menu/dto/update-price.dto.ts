import { IsNotEmpty, IsNumber, Max, Min } from 'class-validator';
import { MAX_MENU_PRICE } from './create-item.dto.js';

export class UpdatePriceDto {
  @IsNotEmpty()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Price must be a number in rupees, with at most 2 decimals' })
  @Min(0.01, { message: 'Price must be at least ₹0.01' })
  @Max(MAX_MENU_PRICE, { message: `Price cannot be more than ₹${MAX_MENU_PRICE}` })
  price: number;
}
