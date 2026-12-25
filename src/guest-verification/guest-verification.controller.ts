import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { withMessage } from '../common/interceptors/response.interceptor.js';
import { ConfirmGuestCodeDto, RequestGuestCodeDto } from './dto/guest-verification.dto.js';
import { GuestVerificationService } from './guest-verification.service.js';

/** Public: a guest confirms who they are before their order goes to the kitchen. A whole cafe can share one Wi-Fi address, so the caps are roomy. */
@Controller('guest-verification')
export class GuestVerificationController {
  constructor(private readonly service: GuestVerificationService) {}

  @Post('code')
  @HttpCode(200)
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  async code(@Body() dto: RequestGuestCodeDto) {
    return withMessage(await this.service.requestCode(dto), 'Code sent');
  }

  @Post('confirm')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async confirm(@Body() dto: ConfirmGuestCodeDto) {
    return withMessage(await this.service.confirm(dto), 'Confirmed');
  }
}
