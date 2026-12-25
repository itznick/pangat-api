import { BadRequestException, HttpException, HttpStatus, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { OTP_RESEND_COOLDOWN_MS, OTP_TTL_MS, OtpService } from '../common/services/otp.service.js';
import { SlidingWindowLimiter } from '../common/security/sliding-window.js';
import { PlatformEventsService } from '../platform/events.service.js';
import { Restaurant } from '../restaurants/entities/restaurant.entity.js';
import { ConfirmGuestCodeDto, RequestGuestCodeDto } from './dto/guest-verification.dto.js';
import { guestVerificationChannel, issueGuestProof } from './guest-proof.js';

// Anyone can call this without signing in, and every call sends an email to an address they choose. Besides the per-address limits of
// OtpService, these keep one outlet's page or one person from being used to send mail in bulk (email plans have a daily allowance).
const outletCodeLimiter = new SlidingWindowLimiter(Number(process.env.GUEST_CODE_BURST_PER_OUTLET) || 40, 10 * 60_000);
const phoneCodeLimiter = new SlidingWindowLimiter(5, 60 * 60_000);
const alertLimiter = new SlidingWindowLimiter(1, 60 * 60_000);

const tooMany = (message: string) => new HttpException({ message, code: 'OTP_RATE_LIMITED' }, HttpStatus.TOO_MANY_REQUESTS);
const STAFF_CAN_HELP = 'A staff member can also take your order.';

/** Sends a guest the code that confirms who is ordering, and exchanges the right code for a signed proof (see guest-proof.ts). */
@Injectable()
export class GuestVerificationService {
  constructor(
    @InjectRepository(Restaurant) private readonly restaurants: Repository<Restaurant>,
    private readonly otp: OtpService,
    @Optional() private readonly events?: PlatformEventsService,
  ) {}

  private async outlet(slug: string): Promise<Restaurant> {
    const outlet = await this.restaurants.findOne({ where: { slug: slug.trim().toLowerCase() } });
    if (!outlet || outlet.isActive === false) throw new NotFoundException('Restaurant not found');
    return outlet;
  }

  async requestCode(dto: RequestGuestCodeDto) {
    if (dto.consentAccepted !== true) throw new BadRequestException('Please accept the Privacy Notice to continue.');
    const channel = guestVerificationChannel();
    if (!channel) throw new BadRequestException({ message: 'No code is needed to order right now. Please place your order again.', code: 'VERIFICATION_OFF' });
    const outlet = await this.outlet(dto.restaurantSlug);
    if (!phoneCodeLimiter.allow(dto.phone)) throw tooMany(`Too many codes were requested for this mobile number. Try again in an hour. ${STAFF_CAN_HELP}`);
    if (!outletCodeLimiter.allow(outlet.id)) throw tooMany(`Too many codes were requested at this restaurant. Try again in a few minutes. ${STAFF_CAN_HELP}`);

    const sent = await this.otp.issue('ORDER', dto.email.trim().toLowerCase(), null, {
      subject: `Your order code for ${outlet.name}`,
      lead: `Enter this code on the menu page to send your order at ${outlet.name} to the kitchen.`,
    });
    if (!sent) {
      phoneCodeLimiter.forget(dto.phone); // our failure, not the guest's: the outlet's own limit still stops a flood
      // Every guest of every outlet is stuck while this lasts, so the operator must hear about it (once an hour, without guest details)
      if (alertLimiter.allow('undelivered')) {
        await this.events?.emit('GUEST_CODES_FAILING', 'CRITICAL', 'Guests are not receiving their order codes',
          `Guests cannot order until this is fixed. ${this.otp.lastProblem ?? 'The email provider refused an order code.'} "Send a test email" under Settings > Email shows whether it works again. To let guests order meanwhile, switch off "Guests confirm an emailed code before ordering" under Settings > Security.`);
      }
      throw new HttpException({ message: `We could not send the code just now. Please try again in a minute. ${STAFF_CAN_HELP}`, code: 'CODE_NOT_SENT' }, HttpStatus.SERVICE_UNAVAILABLE);
    }
    return { channel, resendAfterSeconds: OTP_RESEND_COOLDOWN_MS / 1000, expiresInMinutes: OTP_TTL_MS / 60_000 };
  }

  async confirm(dto: ConfirmGuestCodeDto) {
    if (dto.consentAccepted !== true) throw new BadRequestException('Please accept the Privacy Notice to continue.');
    const outlet = await this.outlet(dto.restaurantSlug);
    const email = dto.email.trim().toLowerCase();
    if (!(await this.otp.verify('ORDER', email, dto.code))) {
      throw new BadRequestException({ message: 'That code is not right, or it has expired. Check the newest email, or ask for a new code.', code: 'CODE_WRONG' });
    }
    return issueGuestProof({ restaurantId: outlet.id, phone: dto.phone, email });
  }
}
