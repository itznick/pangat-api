// ─────────────────────────────────────────────────────────────────────────────
// src/payments/payments.controller.ts
//
//  /payments/...         the OWNER connects / disconnects the restaurant's own Razorpay account
//  /online-payments/...  guests pay an order online; Razorpay's webhook arrives here
// ─────────────────────────────────────────────────────────────────────────────

import { Body, Controller, Delete, Get, Headers, HttpCode, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { StaffRole } from '../common/enums/index.js';
import { withMessage } from '../common/interceptors/response.interceptor.js';
import { PaymentAccountsService } from './payment-accounts.service.js';
import { OnlinePaymentsService } from './online-payments.service.js';

export class PayStartDto {
  @IsString() @IsNotEmpty() @MaxLength(40) orderId: string;
  /** The guest's private tracking token. In the body, never the URL, so it is not written to access logs. */
  @IsString() @IsNotEmpty() @MaxLength(100) token: string;
}

export class PayVerifyDto extends PayStartDto {
  @IsString() @IsNotEmpty() @MaxLength(100) razorpay_order_id: string;
  @IsString() @IsNotEmpty() @MaxLength(100) razorpay_payment_id: string;
  @IsOptional() @IsString() @MaxLength(200) razorpay_signature?: string;
}

/** Where the owner lands after Razorpay's consent page: the web app's online-payments settings. FRONTEND_URL may list several origins; the first is used. */
function settingsUrl(result: string, reason?: string) {
  const base = String(process.env.FRONTEND_URL || 'http://localhost:5173').split(',')[0].trim().replace(/\/+$/, '');
  return `${base}/admin/settings?payments=${encodeURIComponent(result)}${reason ? `&reason=${encodeURIComponent(reason)}` : ''}`;
}

@Controller('payments')
export class PaymentsController {
  constructor(private readonly accounts: PaymentAccountsService) {}

  /** Connection status for the settings screen. Never contains a token. */
  @Get('account')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async account(@Req() req: any) {
    return withMessage(await this.accounts.statusView(this.accounts.requireOrg(req.user)), 'Online payment connection');
  }

  /** Step 1: the URL of Razorpay's consent page for this owner. */
  @Post('connect')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  async connect(@Req() req: any) {
    return withMessage(await this.accounts.startConnect(this.accounts.requireOrg(req.user), req.user), 'Continue on Razorpay');
  }

  /**
   * Step 2: Razorpay redirects the owner's browser here. There is no login on this request; the single-use `state` is what proves it
   * belongs to an owner who started a connection. The browser is always sent on to the web app with a plain result.
   */
  @Get('connect/callback')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async callback(@Query() q: { code?: string; state?: string; error?: string }, @Res() res: any) {
    const r = await this.accounts.completeConnect({ code: q.code, state: q.state, error: q.error }).catch(() => ({ ok: false as const, reason: 'unavailable' as const }));
    return res.redirect(302, r.ok ? settingsUrl('connected') : settingsUrl('error', r.reason));
  }

  @Delete('connect')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER)
  async disconnect(@Req() req: any) {
    return withMessage(await this.accounts.disconnect(this.accounts.requireOrg(req.user), req.user), 'Razorpay disconnected');
  }
}

@Controller('online-payments')
export class OnlinePaymentsController {
  constructor(private readonly online: OnlinePaymentsService) {}

  /** A guest starts paying an order. The amount is the stored order's total; nothing about money is read from the request. */
  @Post('create')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  async create(@Body() dto: PayStartDto) {
    return withMessage(await this.online.create(dto.orderId, dto.token), 'Payment ready');
  }

  /** The guest's browser reports a finished payment; we confirm it with Razorpay before the order is marked paid. */
  @Post('verify')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  async verify(@Body() dto: PayVerifyDto) {
    return withMessage(await this.online.verify(dto.orderId, dto.token, dto), 'Payment checked');
  }

  /** Razorpay's webhook (register this URL on the partner application). Signature is checked on the RAW body. */
  @Post('webhook')
  @HttpCode(200)
  async webhook(@Body() payload: any, @Headers('x-razorpay-signature') signature: string, @Headers('x-razorpay-event-id') eventId: string, @Req() req: any) {
    const raw: string = req?.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(payload);
    return withMessage(await this.online.handleWebhook(raw, signature || '', eventId || '', payload), 'Webhook processed');
  }

  /** Recent online payments for the owner's reconciliation. */
  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async list(@Req() req: any, @Query('limit') limit?: string) {
    // the owner sees every outlet; a manager sees only their own
    const only = req.user.role === StaffRole.SUPER_OWNER ? undefined : req.user.restaurantId;
    return withMessage(await this.online.listForOrganization(req.user.organizationId, Number(limit) || 50, only), 'Online payments');
  }
}
