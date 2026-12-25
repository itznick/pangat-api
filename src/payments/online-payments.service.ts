// ─────────────────────────────────────────────────────────────────────────────
// src/payments/online-payments.service.ts
//
// A guest pays their order online; the money goes to the RESTAURANT's own Razorpay account (Technology Partner / OAuth).
//
//   create  → the amount is recomputed from the stored order (never from the browser); a Razorpay order is created with the
//             restaurant's token; the browser opens Checkout with the restaurant's public token
//   verify  → the browser reports the payment; we FETCH it from Razorpay with the restaurant's token and check order id, amount and
//             status. The browser's signature is a soft extra check; the fetch is what we trust
//   webhook → the same confirmation arrives from Razorpay (covers a guest who closes the tab after paying). Duplicates are harmless
//   paid    → the order is marked paid through the EXISTING atomic path (OrdersService.markPaid: lock, bill number, audit, socket event)
//
// Money safety: if a payment is captured but the order can no longer take it (cancelled, already paid another way, a second payment for
// the same order) it is refunded automatically and an operator is told. Nothing here ever marks an order paid by any other route.
// ─────────────────────────────────────────────────────────────────────────────

import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleInit, Optional, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import * as crypto from 'crypto';
import { OrderPayment } from './entities/order-payment.entity.js';
import { Order } from '../orders/entities/order.entity.js';
import { OrdersService, type OnlineRefunder } from '../orders/orders.service.js';
import { PaymentAccountsService } from './payment-accounts.service.js';
import { PartnerApiError, PartnerClient } from './partner.client.js';
import { onlineOffered } from './online-offered.js';
import { rowsOf } from './db.js';
import { AuditService } from '../audit/audit.service.js';
import { OrderStatus, PaymentStatus } from '../common/enums/index.js';
import { PlatformEventsService } from '../platform/events.service.js';

/** The automated "staff member" behind a payment that Razorpay confirmed. */
const SYSTEM_ACTOR = { id: undefined as string | undefined, name: 'Razorpay (online payment)', role: 'SYSTEM', email: undefined as string | undefined };

const ACTIVATION_EVENTS: Record<string, 'activated' | 'under_review' | 'needs_clarification' | 'suspended' | 'rejected'> = {
  activated: 'activated', under_review: 'under_review', needs_clarification: 'needs_clarification', suspended: 'suspended', rejected: 'rejected',
};

export interface PaymentResult {
  paid: boolean;
  /** True while Razorpay has not confirmed yet (try again shortly) */
  pending: boolean;
  orderPaymentStatus: string;
  paymentStatus: string;
  message?: string;
}

@Injectable()
export class OnlinePaymentsService implements OnModuleInit, OnlineRefunder {
  private readonly logger = new Logger(OnlinePaymentsService.name);

  constructor(
    @InjectRepository(OrderPayment) private readonly repo: Repository<OrderPayment>,
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    private readonly partner: PartnerClient,
    private readonly accounts: PaymentAccountsService,
    private readonly orders: OrdersService,
    private readonly ds: DataSource,
    private readonly audit: AuditService,
    @Optional() private readonly events?: PlatformEventsService,
  ) {}

  onModuleInit() {
    this.orders.setOnlinePayments(this);
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  /** The guest's order, by id AND its private tracking token (constant-time). Anything else is the same 404, so ids cannot be probed. */
  private async orderForGuest(orderId: string, token: string): Promise<Order> {
    const order = await this.orderRepo.findOne({ where: { id: String(orderId || '').trim() }, relations: { restaurant: true } });
    const given = Buffer.from(String(token || ''));
    const want = Buffer.from(order?.trackingToken ?? '');
    if (!order || !order.trackingToken || given.length !== want.length || !crypto.timingSafeEqual(given, want)) throw new NotFoundException('Order not found');
    return order;
  }

  /** A Razorpay refusal becomes a short, safe message; the detail goes to the log only. */
  private gatewayError(e: unknown, what: string): never {
    if (e instanceof PartnerApiError) {
      this.logger.warn(`${what}: ${e.status} ${e.message}`);
      throw new BadGatewayException('Online payment is not available right now. Please pay at the counter or try again in a moment.');
    }
    throw e;
  }

  private view(op: OrderPayment, order: Pick<Order, 'paymentStatus'>, pending = false, message?: string): PaymentResult {
    // Paid means THIS payment settled the order. Money that had to be sent back automatically (the order was cancelled, or already paid)
    // carries a failure reason and is never "paid", even though it was captured for a moment.
    const settled = op.status === 'CAPTURED' || ((op.status === 'PARTIALLY_REFUNDED' || op.status === 'REFUNDED') && !op.failureReason);
    return { paid: settled, pending, orderPaymentStatus: op.status, paymentStatus: order.paymentStatus, message };
  }

  // ── 1. start a payment ───────────────────────────────────────────────────

  async create(orderId: string, token: string) {
    const order = await this.orderForGuest(orderId, token);
    const restaurant = order.restaurant;
    if (order.orderStatus === OrderStatus.CANCELLED) throw new BadRequestException('This order was cancelled.');
    if (order.paymentStatus === PaymentStatus.PAID) throw new ConflictException({ message: 'This order is already paid.', code: 'ALREADY_PAID' });
    if (order.paymentStatus !== PaymentStatus.PENDING) throw new BadRequestException('This order can no longer be paid.');
    if (!restaurant?.organizationId || !(await onlineOffered(this.ds, restaurant))) {
      throw new BadRequestException({ message: 'Online payment is not available at this outlet right now. Please pay at the counter.', code: 'ONLINE_NOT_AVAILABLE' });
    }
    const amountPaise = Math.round(Number(order.totalAmount) * 100); // always from the stored order
    if (!Number.isInteger(amountPaise) || amountPaise < 100) throw new BadRequestException('This order is too small to pay online (minimum ₹1).');

    try {
      const { op, publicToken, mode } = await this.accounts.withAccessToken(restaurant.organizationId, async (accessToken, acc) => {
        // the guest reopened the payment window: reuse the Razorpay order that is still open for this exact amount
        const open = await this.repo.findOne({ where: { orderId: order.id, status: 'CREATED' as const, amountPaise, paymentAccountId: acc.id, mode: acc.mode }, order: { createdAt: 'DESC' } });
        if (open) return { op: open, publicToken: acc.publicToken, mode: acc.mode };
        const ro = await this.partner.createOrder(accessToken, { amountPaise, receipt: order.id, notes: { orderId: order.id, restaurantId: order.restaurantId, source: 'pangat' } });
        if (!ro?.id) throw new PartnerApiError('Razorpay did not return an order id', 502, false);
        const saved = await this.repo.save(
          this.repo.create({
            orderId: order.id, restaurantId: order.restaurantId, organizationId: restaurant.organizationId!, paymentAccountId: acc.id, razorpayAccountId: acc.razorpayAccountId,
            mode: acc.mode, razorpayOrderId: String(ro.id), amountPaise, currency: 'INR', status: 'CREATED',
          }),
        );
        return { op: saved, publicToken: acc.publicToken, mode: acc.mode };
      });
      if (!publicToken) throw new ConflictException({ message: 'The restaurant must reconnect Razorpay.', code: 'ONLINE_RECONNECT_REQUIRED' });
      return {
        keyId: publicToken, // Razorpay's public token for this merchant: the only key the browser ever sees
        razorpayOrderId: op.razorpayOrderId, amountPaise, currency: 'INR', mode,
        name: restaurant.name, description: `Order ${order.id}`,
        prefill: { name: order.customerName ?? undefined, contact: order.customerPhone ?? undefined },
      };
    } catch (e) {
      return this.gatewayError(e, 'create order');
    }
  }

  // ── 2. the browser says it paid ──────────────────────────────────────────

  async verify(orderId: string, token: string, body: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature?: string }): Promise<PaymentResult> {
    const order = await this.orderForGuest(orderId, token);
    const op = await this.repo.findOne({ where: { orderId: order.id, razorpayOrderId: String(body.razorpay_order_id || '') } });
    if (!op) throw new NotFoundException('Payment not found');
    const paymentId = String(body.razorpay_payment_id || '');
    if (!/^pay_[A-Za-z0-9]{6,40}$/.test(paymentId)) throw new BadRequestException('Invalid payment reference');
    if (['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(op.status)) return this.view(op, order);
    op.signatureValid = body.razorpay_signature ? this.partner.checkoutSignatureLooksValid(op.razorpayOrderId, paymentId, body.razorpay_signature) : null;
    try {
      // The truth comes from Razorpay, fetched with the restaurant's own token
      const payment = await this.accounts.withAccessToken(op.organizationId, (t) => this.partner.fetchPayment(t, paymentId));
      return await this.confirm(op, payment);
    } catch (e) {
      // Razorpay saying "no such payment on this account" is a bad reference from the browser, not an outage
      if (e instanceof PartnerApiError && !e.auth && (e.status === 400 || e.status === 404)) throw new BadRequestException('That payment could not be found.');
      return this.gatewayError(e, 'verify payment');
    }
  }

  // ── 3. confirm (from the browser path or a webhook) ──────────────────────

  async confirm(op: OrderPayment, payment: any): Promise<PaymentResult> {
    const order = await this.orderRepo.findOne({ where: { id: op.orderId } });
    if (!order) throw new NotFoundException('Order not found');
    if (!payment || String(payment.order_id || '') !== op.razorpayOrderId) {
      // a real payment, but for some other Razorpay order: never apply it here
      this.logger.warn(`Payment ${payment?.id} does not belong to Razorpay order ${op.razorpayOrderId}`);
      throw new BadRequestException('That payment does not belong to this order.');
    }
    if (Number(payment.amount) !== Number(op.amountPaise) || String(payment.currency || 'INR') !== 'INR') {
      await this.problem(op, 'AMOUNT_MISMATCH', `Razorpay reports ${payment.amount} ${payment.currency} but the order expected ${op.amountPaise} paise`);
      return this.view(op, order, false, 'The amount did not match. Please contact the restaurant.');
    }
    op.method = payment.method ? String(payment.method).slice(0, 30) : op.method;

    switch (String(payment.status)) {
      case 'captured':
        return this.finalize(op, String(payment.id));
      case 'authorized': {
        // "authorized" is often old news: Razorpay sends the event next to "captured", in any order, and the browser and the webhook arrive
        // together. A payment we already hold is only finished off, never captured again (Razorpay refuses that).
        if (!['CREATED', 'FAILED'].includes(op.status)) return this.finalize(op, String(payment.id));
        // Razorpay accounts that do not auto-capture leave the money authorized until we capture it
        const captured = await this.accounts.withAccessToken(op.organizationId, (t) =>
          this.partner.capturePayment(t, String(payment.id), Number(op.amountPaise)).catch(async (e) => {
            if (!(e instanceof PartnerApiError) || e.auth || e.status !== 400) throw e;
            // Refused: usually because the other path captured it a moment ago. Razorpay's own record decides.
            const now = await this.partner.fetchPayment(t, String(payment.id));
            if (now?.status !== 'captured') throw e;
            return now;
          }));
        return captured?.status === 'captured' ? this.finalize(op, String(payment.id)) : this.view(op, order, true);
      }
      case 'failed': {
        // A failed attempt (wrong OTP, declined card) leaves the Razorpay order open: the guest may try again on the SAME order, so the row stays CREATED
        const why = String(payment.error_description || 'Payment failed').slice(0, 300);
        await this.repo.update({ id: op.id, status: 'CREATED' as const }, { failureReason: why, method: op.method });
        return this.view(op, order, false, 'That payment did not go through. You have not been charged. Please try again.');
      }
      default:
        return this.view(op, order, true); // created / pending at the bank: Razorpay will tell us
    }
  }

  /**
   * The money is captured. Claim the payment exactly once, then mark the order paid through the one existing path.
   * Called by the browser path, the webhook and retries: whoever arrives second finds it already done.
   */
  private async finalize(op: OrderPayment, paymentId: string): Promise<PaymentResult> {
    const claimed = rowsOf(
      await this.ds.query(
        `UPDATE order_payments SET status = 'CAPTURED', razorpay_payment_id = $2, method = COALESCE($3, method), signature_valid = COALESCE($4, signature_valid), verified_at = now(), failure_reason = NULL, updated_at = now()
          WHERE id = $1 AND status IN ('CREATED','FAILED') RETURNING id`,
        [op.id, paymentId, op.method ?? null, op.signatureValid ?? null],
      ),
    );
    const fresh = (await this.repo.findOne({ where: { id: op.id } })) ?? op;
    const order = await this.orderRepo.findOne({ where: { id: op.orderId } });
    if (!order) throw new NotFoundException('Order not found');

    if (claimed.length === 0) {
      // Already handled. If an earlier attempt claimed the payment but stopped before the order was marked paid, finish that now.
      if (fresh.status === 'CAPTURED' && order.paymentStatus === PaymentStatus.PENDING && order.orderStatus !== OrderStatus.CANCELLED) {
        await this.settleOrRefund(fresh, order);
      }
      return this.view((await this.repo.findOne({ where: { id: op.id } })) ?? fresh, (await this.orderRepo.findOne({ where: { id: op.orderId } })) ?? order);
    }

    // Is this money still wanted? Another payment already settled the order, it was paid at the counter, or it was cancelled.
    const other = rowsOf(await this.ds.query(`SELECT 1 FROM order_payments WHERE order_id = $1 AND id <> $2 AND status IN ('CAPTURED','PARTIALLY_REFUNDED','REFUNDED') AND failure_reason IS NULL LIMIT 1`, [op.orderId, op.id])); // one with a reason was sent back by us and settled nothing
    // Staff may have changed the items after the guest opened the payment window: a payment for an old total must never settle the bill
    const totalChanged = Math.round(Number(order.totalAmount) * 100) !== Number(fresh.amountPaise);
    if (order.orderStatus === OrderStatus.CANCELLED || order.paymentStatus !== PaymentStatus.PENDING || other.length > 0 || totalChanged) {
      const why = order.orderStatus === OrderStatus.CANCELLED
        ? 'the order was cancelled'
        : totalChanged && order.paymentStatus === PaymentStatus.PENDING && other.length === 0
          ? 'the order total changed after payment started; please pay the new total'
          : 'the order was already paid';
      await this.refundUnwanted(fresh, `Payment arrived but ${why}`);
      return this.view((await this.repo.findOne({ where: { id: op.id } })) ?? fresh, order, false, `This order could not take the payment (${why}). It is being refunded.`);
    }
    const refusal = await this.settleOrRefund(fresh, order);
    const done = (await this.repo.findOne({ where: { id: op.id } })) ?? fresh;
    return this.view(done, (await this.orderRepo.findOne({ where: { id: op.orderId } })) ?? order, false, refusal ? `This order could not take the payment (${refusal}). It is being refunded.` : undefined);
  }

  /** Mark the order paid with this payment, or send the money back when the order, looked at under its lock, can no longer take it. Returns why. */
  private async settleOrRefund(op: OrderPayment, order: Order): Promise<string | null> {
    try {
      await this.markOrderPaid(op, order);
      return null;
    } catch (e) {
      // anything else is transient: the claim stays CAPTURED, and the webhook retry or the guest's next check completes the order
      if (!(e instanceof BadRequestException || e instanceof ConflictException)) throw e;
      await this.refundUnwanted(op, `Payment arrived but ${(e as Error).message}`);
      return (e as Error).message;
    }
  }

  private async markOrderPaid(op: OrderPayment, order: Order) {
    await this.orders.markPaid(order.id, undefined, SYSTEM_ACTOR, { paymentId: String(op.razorpayPaymentId), amountPaise: Number(op.amountPaise) });
    await this.audit.record({
      restaurantId: order.restaurantId, entityType: 'ORDER', entityId: order.id, action: 'ONLINE_PAYMENT_CAPTURED',
      staffName: SYSTEM_ACTOR.name, staffRole: SYSTEM_ACTOR.role, metadata: { razorpayPaymentId: op.razorpayPaymentId, amountPaise: Number(op.amountPaise), method: op.method },
    }).catch((e) => this.logger.warn(`Audit for online payment failed: ${(e as Error).message}`));
  }

  // ── money that cannot be kept ────────────────────────────────────────────

  private async problem(op: OrderPayment, code: string, detail: string) {
    await this.repo.update({ id: op.id }, { failureReason: `${code}: ${detail}`.slice(0, 300) });
    await this.audit.record({ restaurantId: op.restaurantId, entityType: 'ORDER', entityId: op.orderId, action: `ONLINE_PAYMENT_${code}`, metadata: { detail, razorpayOrderId: op.razorpayOrderId } }).catch(() => undefined);
    await this.events?.emit('PAYMENT_FAILED', 'CRITICAL', `Online payment problem (${code})`, `Order ${op.orderId}: ${detail}. Nothing was applied.`, { organizationId: op.organizationId }).catch(() => undefined);
  }

  /** Captured money the order cannot take: send it back automatically and tell an operator either way. */
  private async refundUnwanted(op: OrderPayment, reason: string) {
    // Only the first report of the payment sends it back; a second one arriving late must not reopen a refund that is already done
    const mine = await this.repo.update({ id: op.id, status: 'CAPTURED' }, { status: 'NEEDS_REFUND', failureReason: reason.slice(0, 300) });
    if (mine.affected === 0) return;
    try {
      const refundId = await this.refundPayment(op, Number(op.amountPaise), `auto-${op.id}`);
      await this.events?.emit('PAYMENT_FAILED', 'WARNING', 'An online payment was refunded automatically', `Order ${op.orderId}: ${reason}. Refund ${refundId} was issued to the customer.`, { organizationId: op.organizationId }).catch(() => undefined);
    } catch (e) {
      await this.events?.emit('PAYMENT_FAILED', 'CRITICAL', 'An online payment could not be refunded automatically', `Order ${op.orderId}, payment ${op.razorpayPaymentId}: ${reason}. Refund it from the restaurant's Razorpay dashboard. (${(e as Error).message})`, { organizationId: op.organizationId }).catch(() => undefined);
    }
  }

  // ── refunds ──────────────────────────────────────────────────────────────

  /** Create the refund at Razorpay (idempotent) and record it once. Returns the Razorpay refund id. */
  private async refundPayment(op: OrderPayment, amountPaise: number, idemSeed: string): Promise<string> {
    if (!op.razorpayPaymentId) throw new BadRequestException('There is no captured payment to refund.');
    const key = `pg-${op.id.slice(0, 8)}-${crypto.createHash('sha256').update(idemSeed).digest('hex').slice(0, 24)}`; // 10+ chars, letters/digits/-/_ only
    try {
      const refund = await this.accounts.withAccessToken(op.organizationId, (t) => this.partner.refundPayment(t, op.razorpayPaymentId!, { amountPaise, idempotencyKey: key, notes: { orderId: op.orderId, source: 'pangat' } }));
      if (!refund?.id) throw new PartnerApiError('Razorpay did not return a refund id', 502, false);
      await this.recordRefund(op.id, String(refund.id), amountPaise, 'PANGAT');
      return String(refund.id);
    } catch (e) {
      return this.gatewayError(e, 'refund');
    }
  }

  /** Refund requested from Pangat for an order paid online (see OrdersService.processRefund, method RAZORPAY). */
  async refundForOrder(orderId: string, amountRupees: number, idempotencyKey: string): Promise<string> {
    // Razorpay may already have made this refund: an earlier attempt that failed on our side afterwards, or the owner in Razorpay's own
    // dashboard. While more has gone back at Razorpay than the order has on record, record that refund instead of sending the money again.
    const made = rowsOf(
      await this.ds.query(
        `SELECT r.razorpay_refund_id AS id FROM order_payment_refunds r JOIN order_payments p ON p.id = r.order_payment_id
          WHERE p.order_id = $1 AND p.failure_reason IS NULL AND r.amount_paise = $2
            AND NOT EXISTS (SELECT 1 FROM order_refunds o WHERE o.order_id = $1 AND o.provider_reference = r.razorpay_refund_id)
            AND (SELECT COALESCE(SUM(x.refunded_paise), 0) FROM order_payments x WHERE x.order_id = $1 AND x.failure_reason IS NULL)
                - (SELECT COALESCE(SUM(o.amount), 0) * 100 FROM order_refunds o WHERE o.order_id = $1 AND o.method IN ('RAZORPAY','GATEWAY_VERIFIED')) >= $2
          ORDER BY r.created_at LIMIT 1`,
        [orderId, Math.round(amountRupees * 100)],
      ),
    )[0];
    if (made) return String(made.id);
    const op = await this.repo.findOne({ where: [{ orderId, status: 'CAPTURED' as const }, { orderId, status: 'PARTIALLY_REFUNDED' as const }], order: { createdAt: 'DESC' } });
    if (!op) throw new BadRequestException('This order was not paid online, so it cannot be refunded through Razorpay.');
    const amountPaise = Math.round(amountRupees * 100);
    if (amountPaise <= 0 || amountPaise > Number(op.amountPaise) - Number(op.refundedPaise)) throw new BadRequestException('That is more than what is left to refund on this online payment.');
    return this.refundPayment(op, amountPaise, idempotencyKey);
  }

  /** One row per Razorpay refund id. Returns true only the first time it is seen, so counts never double. */
  private async recordRefund(orderPaymentId: string, refundId: string, amountPaise: number, source: 'PANGAT' | 'RAZORPAY'): Promise<boolean> {
    return this.ds.transaction(async (em) => {
      const ins = rowsOf(await em.query(`INSERT INTO order_payment_refunds (razorpay_refund_id, order_payment_id, amount_paise, source) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING razorpay_refund_id`, [refundId, orderPaymentId, amountPaise, source]));
      if (ins.length === 0) return false;
      await em.query(
        `UPDATE order_payments SET refunded_paise = LEAST(amount_paise, refunded_paise + $2),
                status = CASE WHEN refunded_paise + $2 >= amount_paise THEN 'REFUNDED' ELSE 'PARTIALLY_REFUNDED' END, updated_at = now() WHERE id = $1`,
        [orderPaymentId, amountPaise],
      );
      return true;
    });
  }

  // ── webhooks from Razorpay ───────────────────────────────────────────────

  async handleWebhook(rawBody: string, signature: string, eventId: string, payload: any) {
    const started = Date.now();
    const ledger = (status: string, extra: { http: number; error?: string; sig: boolean | null; account?: string | null; payment?: string | null; note?: string }) =>
      this.ds.query(
        `INSERT INTO webhook_events (provider, event_id, event_type, status, http_status, error, payment_id, signature_valid, summary, processing_ms)
         VALUES ('razorpay_partner',$1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
        [eventId?.slice(0, 150) || null, String(payload?.event || '').slice(0, 100) || null, status, extra.http, extra.error?.slice(0, 500) ?? null, extra.payment ?? null, extra.sig, JSON.stringify({ account: extra.account ?? null, note: extra.note ?? null }), Date.now() - started],
      ).catch((e) => this.logger.warn(`Could not write webhook ledger row: ${(e as Error).message}`));

    if (!this.partner.config().webhookSecret) {
      await ledger('REJECTED', { http: 503, error: 'Partner webhook secret is not configured', sig: null });
      throw new ServiceUnavailableException('Webhook receiver is not configured');
    }
    if (!this.partner.verifyWebhookSignature(rawBody, signature)) {
      await ledger('REJECTED', { http: 401, error: 'Invalid signature', sig: false });
      await this.events?.emit('WEBHOOK_FAILURE', 'WARNING', 'Partner webhook rejected: invalid signature', 'A request to the online-payments webhook failed signature verification.').catch(() => undefined);
      throw new UnauthorizedException('Invalid webhook signature');
    }
    // Razorpay may deliver the same event more than once; x-razorpay-event-id is unique per event
    if (eventId) {
      const seen = rowsOf(await this.ds.query(`SELECT 1 FROM webhook_events WHERE provider = 'razorpay_partner' AND event_id = $1 AND status IN ('PROCESSED','IGNORED') LIMIT 1`, [eventId]));
      if (seen.length) return { status: 'duplicate' };
    }
    const event = String(payload?.event || '');
    const accountId = String(payload?.account_id || '');
    const entity = payload?.payload?.payment?.entity;
    try {
      const result = await this.dispatch(event, accountId, payload);
      await ledger(result === 'processed' ? 'PROCESSED' : 'IGNORED', { http: 200, sig: true, account: accountId || null, payment: entity?.id ?? null, note: result });
      return { status: result };
    } catch (e) {
      await ledger('FAILED', { http: (e as any)?.status || 500, error: (e as Error).message, sig: true, account: accountId || null, payment: entity?.id ?? null });
      throw e; // a 5xx makes Razorpay retry later
    }
  }

  private async dispatch(event: string, accountId: string, payload: any): Promise<string> {
    if (event === 'account.app.authorization_revoked') return (await this.accounts.markRevokedByAccount(accountId)) ? 'processed' : 'unknown_account';
    const activation = event.match(/^(?:account|product\.payment_gateway)\.([a-z_]+)$/)?.[1];
    if (activation && ACTIVATION_EVENTS[activation]) return (await this.accounts.setActivation(accountId, ACTIVATION_EVENTS[activation])) ? 'processed' : 'unknown_account';

    if (event === 'payment.captured' || event === 'payment.authorized' || event === 'order.paid' || event === 'payment.failed') {
      const payment = payload?.payload?.payment?.entity;
      if (!payment?.order_id) return 'ignored_no_order';
      const op = await this.repo.findOne({ where: { razorpayOrderId: String(payment.order_id) } });
      if (!op) return 'ignored_not_ours'; // a payment on the merchant's account that did not start in Pangat
      if (accountId && op.razorpayAccountId !== accountId) return 'ignored_wrong_account';
      if (event === 'payment.failed') {
        await this.repo.update({ id: op.id, status: 'CREATED' as const }, { failureReason: String(payment.error_description || 'Payment failed').slice(0, 300) });
        return 'processed';
      }
      await this.confirm(op, payment);
      return 'processed';
    }

    if (event === 'refund.processed') {
      const refund = payload?.payload?.refund?.entity;
      if (!refund?.id || !refund?.payment_id) return 'ignored_no_refund';
      const op = await this.repo.findOne({ where: { razorpayPaymentId: String(refund.payment_id) } });
      if (!op) return 'ignored_not_ours';
      const isNew = await this.recordRefund(op.id, String(refund.id), Number(refund.amount), 'RAZORPAY');
      if (isNew) {
        // A refund Pangat did not make (done in the restaurant's Razorpay dashboard): flag the order so the owner records it and a credit note is issued.
        // Never for a payment that settled nothing and is being sent back by us (it has a failure reason): Razorpay can report that refund
        // before it answers our request, and flagging the order would invite a second refund of the money that DID pay the bill.
        const flagged = op.failureReason ? [] : rowsOf(await this.ds.query(`UPDATE orders SET payment_status = 'REFUND_PENDING' WHERE id = $1 AND payment_status = 'PAID' RETURNING id`, [op.orderId]));
        await this.audit.record({ restaurantId: op.restaurantId, entityType: 'ORDER', entityId: op.orderId, action: 'ONLINE_REFUND_DETECTED', metadata: { razorpayRefundId: String(refund.id), amountPaise: Number(refund.amount), flaggedForCreditNote: flagged.length > 0 } }).catch(() => undefined);
      }
      return 'processed';
    }
    return 'ignored_event';
  }

  // ── for the owner ────────────────────────────────────────────────────────

  async listForOrganization(organizationId: string, limit = 50, onlyRestaurantId?: string | null) {
    const rows = await this.ds.query(
      `SELECT p.id, p.order_id AS "orderId", p.status, p.method, p.amount_paise AS "amountPaise", p.refunded_paise AS "refundedPaise", p.mode, p.failure_reason AS "failureReason", p.created_at AS "createdAt", p.verified_at AS "verifiedAt", r.name AS "outletName"
         FROM order_payments p JOIN restaurants r ON r.id = p.restaurant_id
        WHERE p.organization_id = $1 AND ($3::uuid IS NULL OR p.restaurant_id = $3::uuid) ORDER BY p.created_at DESC LIMIT $2`,
      [organizationId, Math.min(200, Math.max(1, Math.trunc(limit) || 50)), onlyRestaurantId ?? null],
    );
    return rows.map((r: any) => ({ ...r, amountPaise: Number(r.amountPaise), refundedPaise: Number(r.refundedPaise) }));
  }
}
