import { BadRequestException } from '@nestjs/common';

/**
 * Raised when an order needs more of an ingredient than is on hand. `message` carries the stock figures for staff;
 * guest-facing callers must answer with `dishes` only (T-042: stock levels are internal).
 */
export class InsufficientStockException extends BadRequestException {
  constructor(staffDetail: string, public readonly dishes: string[]) {
    super(staffDetail);
  }

  guestMessage(): string {
    const list = this.dishes.filter(Boolean);
    return list.length
      ? `Sorry, ${list.join(', ')} just sold out. Please remove it from your order and try again.`
      : 'Sorry, an item in your order just sold out. Please review your order and try again.';
  }
}
