// ─────────────────────────────────────────────────────────────────────────────
// src/payments/payment-accounts.service.ts
//
// A restaurant brand connects ITS OWN Razorpay account to Pangat (Razorpay Technology Partner, OAuth). Razorpay hosts the sign-in
// and, for a merchant without an account, the sign-up and KYC; Pangat never sees documents, passwords or API secrets, only tokens.
//
//   owner presses "Connect"  → we mint a single-use `state` and send the browser to Razorpay's consent page
//   owner authorises         → Razorpay redirects to our callback with ?code&state
//   callback                 → state is claimed (single use, 10 minutes), code is exchanged server-side, tokens stored ENCRYPTED
//
// Tokens: access ~90 days, refresh ~180 days, and a refresh ROTATES (the old refresh token dies at once), so a refresh runs under a row
// lock and the result is stored before anyone else can read it. Refresh happens lazily before use, on a 401, and in a daily sweep.
// ─────────────────────────────────────────────────────────────────────────────

import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import * as crypto from 'crypto';
import { PaymentAccount } from './entities/payment-account.entity.js';
import { PartnerApiError, PartnerClient, type TokenSet } from './partner.client.js';
import { accountUsability, platformOnlineReady } from './online-offered.js';
import { rowsOf } from './db.js';
import { AuditService } from '../audit/audit.service.js';
import { decryptSecret, encryptSecret } from '../platform/settings.service.js';
import { PlatformEventsService } from '../platform/events.service.js';

const STATE_TTL_MS = 10 * 60 * 1000;
/** Refresh an access token when less than this is left. */
const REFRESH_WINDOW_MS = 14 * 86_400_000;
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const maskAccount = (id: string) => (id.length > 8 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id);

export type ConnectFailure = 'invalid_state' | 'denied' | 'rejected' | 'missing_code' | 'token_exchange_failed' | 'account_in_use' | 'unavailable';

@Injectable()
export class PaymentAccountsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentAccountsService.name);
  private timers: NodeJS.Timeout[] = [];

  constructor(
    @InjectRepository(PaymentAccount) private readonly repo: Repository<PaymentAccount>,
    private readonly partner: PartnerClient,
    private readonly ds: DataSource,
    private readonly audit: AuditService,
    @Optional() private readonly events?: PlatformEventsService,
  ) {}

  /** Daily sweep: refresh any access token that will expire soon, so a restaurant never finds out at the moment of a payment. */
  onModuleInit() {
    if (process.env.JOBS_DISABLED === 'true') return;
    const first = setTimeout(() => {
      void this.refreshExpiring();
      const t = setInterval(() => void this.refreshExpiring(), 24 * 3600_000);
      t.unref();
      this.timers.push(t);
    }, 3 * 60_000);
    first.unref();
    this.timers.push(first);
  }
  onModuleDestroy() {
    this.timers.forEach((t) => clearTimeout(t));
  }

  // ── Views ────────────────────────────────────────────────────────────────

  /** What the owner's settings screen shows. Never contains a token. */
  async statusView(organizationId: string) {
    const cfg = this.partner.config();
    const row = await this.repo.findOne({ where: { organizationId } });
    const u = accountUsability(row, cfg);
    return {
      platformReady: platformOnlineReady(cfg),
      platformMode: cfg.mode,
      connected: row?.status === 'CONNECTED',
      status: row?.status ?? 'NOT_CONNECTED',
      accountId: row ? maskAccount(row.razorpayAccountId) : null,
      mode: row?.mode ?? null,
      activationStatus: row?.activationStatus ?? null,
      usable: u.usable,
      reason: u.reason,
      connectedAt: row?.connectedAt ?? null,
      lastError: row?.status === 'CONNECTED' ? null : row?.lastError ?? null,
      needsReconnect: Boolean(row && (row.status !== 'CONNECTED' || row.mode !== cfg.mode)),
    };
  }

  async findByRazorpayAccount(accountId: string): Promise<PaymentAccount | null> {
    if (!accountId) return null;
    return this.repo.findOne({ where: { razorpayAccountId: accountId, status: 'CONNECTED' as const } });
  }

  // ── Connect ──────────────────────────────────────────────────────────────

  /** Step 1: the URL to send the owner's browser to. The state ties the round trip to this owner and expires in 10 minutes. */
  async startConnect(organizationId: string, staff: { id?: string; restaurantId?: string | null }) {
    if (!platformOnlineReady(this.partner.config())) {
      throw new ServiceUnavailableException({ message: 'Online payments are not available yet. Pangat is still setting up its Razorpay partner account.', code: 'ONLINE_PAYMENTS_UNAVAILABLE' });
    }
    const state = crypto.randomBytes(32).toString('hex');
    await this.ds.query(`DELETE FROM payment_oauth_states WHERE expires_at < now() - interval '1 day'`);
    await this.ds.query(
      `INSERT INTO payment_oauth_states (state_hash, organization_id, staff_id, restaurant_id, mode, expires_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [sha256(state), organizationId, staff.id ?? null, staff.restaurantId ?? null, this.partner.config().mode, new Date(Date.now() + STATE_TTL_MS)],
    );
    return { authorizeUrl: this.partner.authorizeUrl(state), expiresInMinutes: STATE_TTL_MS / 60_000 };
  }

  /** Step 2: Razorpay sent the browser back. Never throws: the caller turns the result into a redirect with a plain reason. */
  async completeConnect(q: { code?: string; state?: string; error?: string }): Promise<{ ok: true } | { ok: false; reason: ConnectFailure }> {
    if (!q.state || typeof q.state !== 'string') return { ok: false, reason: 'invalid_state' };
    // single use: claiming flips used_at, so a replayed or forged callback finds nothing
    const claimed = rowsOf(
      await this.ds.query(
        `UPDATE payment_oauth_states SET used_at = now() WHERE state_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING organization_id, staff_id, restaurant_id, mode`,
        [sha256(q.state)],
      ),
    )[0];
    if (!claimed) return { ok: false, reason: 'invalid_state' };
    if (q.error) return { ok: false, reason: /reject/i.test(q.error) ? 'rejected' : 'denied' };
    if (!q.code) return { ok: false, reason: 'missing_code' };
    if (!platformOnlineReady(this.partner.config())) return { ok: false, reason: 'unavailable' };

    let tokens: TokenSet;
    try {
      tokens = await this.partner.exchangeCode(q.code, claimed.mode);
    } catch (e) {
      this.logger.warn(`OAuth code exchange failed: ${(e as Error).message}`);
      return { ok: false, reason: 'token_exchange_failed' };
    }
    if (!tokens.accountId) return { ok: false, reason: 'token_exchange_failed' };

    // One Razorpay account may serve one Pangat organisation (webhooks are routed by account id). Give the tokens back if it is taken.
    const taken = await this.repo.findOne({ where: { razorpayAccountId: tokens.accountId, status: 'CONNECTED' as const } });
    if (taken && taken.organizationId !== claimed.organization_id) {
      await this.partner.revoke(tokens.accessToken, 'access_token').catch(() => undefined);
      return { ok: false, reason: 'account_in_use' };
    }

    const now = new Date();
    const existing = await this.repo.findOne({ where: { organizationId: claimed.organization_id } });
    const row = existing ?? this.repo.create({ organizationId: claimed.organization_id });
    const sameAccount = existing?.razorpayAccountId === tokens.accountId;
    row.razorpayAccountId = tokens.accountId;
    row.mode = claimed.mode;
    row.status = 'CONNECTED';
    row.activationStatus = sameAccount ? existing!.activationStatus : 'unknown';
    this.applyTokens(row, tokens, now);
    row.scopes = 'read_write';
    row.connectedAt = now;
    row.revokedAt = null;
    row.lastError = null;
    row.connectedBy = claimed.staff_id ?? null;
    const saved = await this.repo.save(row);
    await this.audit.record({
      restaurantId: claimed.restaurant_id,
      organizationId: claimed.organization_id,
      entityType: 'PAYMENT_ACCOUNT',
      entityId: saved.id,
      action: 'PAYMENT_ACCOUNT_CONNECTED',
      staffId: claimed.staff_id,
      metadata: { razorpayAccount: maskAccount(tokens.accountId), mode: claimed.mode },
    });
    return { ok: true };
  }

  async disconnect(organizationId: string, staff: { id?: string; name?: string; role?: string; email?: string; restaurantId?: string | null }) {
    const row = await this.repo.findOne({ where: { organizationId } });
    if (!row || row.status !== 'CONNECTED') throw new NotFoundException('No Razorpay account is connected');
    // Tell Razorpay to forget our access; a failure here must not leave the restaurant "connected" on our side
    for (const [enc, hint] of [[row.accessTokenEnc, 'access_token'], [row.refreshTokenEnc, 'refresh_token']] as const) {
      const t = enc ? decryptSecret(enc) : null;
      if (t) await this.partner.revoke(t, hint).catch((e) => this.logger.warn(`Revoke at Razorpay failed (${hint}): ${(e as Error).message}`));
    }
    this.markDisconnected(row, 'Disconnected by the owner');
    await this.repo.save(row);
    await this.audit.record({
      restaurantId: staff.restaurantId, organizationId, entityType: 'PAYMENT_ACCOUNT', entityId: row.id, action: 'PAYMENT_ACCOUNT_DISCONNECTED',
      staffId: staff.id, staffName: staff.name, staffRole: staff.role, staffEmail: staff.email, metadata: { razorpayAccount: maskAccount(row.razorpayAccountId) },
    });
    return this.statusView(organizationId);
  }

  // ── Razorpay told us something ───────────────────────────────────────────

  /** `account.app.authorization_revoked`: the merchant removed Pangat from their Razorpay dashboard. */
  async markRevokedByAccount(razorpayAccountId: string): Promise<boolean> {
    const row = await this.findByRazorpayAccount(razorpayAccountId);
    if (!row) return false;
    this.markDisconnected(row, 'The restaurant removed Pangat from its Razorpay dashboard');
    await this.repo.save(row);
    await this.audit.record({ organizationId: row.organizationId, entityType: 'PAYMENT_ACCOUNT', entityId: row.id, action: 'PAYMENT_ACCOUNT_REVOKED_BY_MERCHANT', metadata: { razorpayAccount: maskAccount(razorpayAccountId) } }).catch(() => undefined);
    await this.events?.emit('PAYMENT_ACCOUNT', 'WARNING', 'A restaurant disconnected its Razorpay account', `Razorpay account ${maskAccount(razorpayAccountId)} revoked Pangat's access. Online payments are off for that restaurant until it reconnects.`, { organizationId: row.organizationId }).catch(() => undefined);
    return true;
  }

  /** `account.activated | under_review | needs_clarification | suspended | rejected` (and the product.payment_gateway.* twins). */
  async setActivation(razorpayAccountId: string, status: PaymentAccount['activationStatus']): Promise<boolean> {
    const row = await this.findByRazorpayAccount(razorpayAccountId);
    if (!row) return false;
    const before = row.activationStatus;
    row.activationStatus = status;
    await this.repo.save(row);
    if (before !== status) {
      await this.audit.record({ organizationId: row.organizationId, entityType: 'PAYMENT_ACCOUNT', entityId: row.id, action: 'PAYMENT_ACCOUNT_STATUS', metadata: { from: before, to: status } }).catch(() => undefined);
      if (status === 'suspended' || status === 'rejected') {
        await this.events?.emit('PAYMENT_ACCOUNT', 'WARNING', `A restaurant's Razorpay account was ${status}`, `Razorpay account ${maskAccount(razorpayAccountId)} is now ${status}. Online payments cannot be taken until Razorpay resolves it.`, { organizationId: row.organizationId }).catch(() => undefined);
      }
    }
    return true;
  }

  // ── Tokens ───────────────────────────────────────────────────────────────

  private applyTokens(row: PaymentAccount, t: TokenSet, now: Date) {
    row.accessTokenEnc = encryptSecret(t.accessToken);
    row.refreshTokenEnc = encryptSecret(t.refreshToken);
    if (t.publicToken) row.publicToken = t.publicToken;
    row.accessExpiresAt = new Date(now.getTime() + t.expiresInSeconds * 1000);
    row.refreshExpiresAt = new Date(now.getTime() + 180 * 86_400_000); // Razorpay: a refresh token lives 180 days from when it was issued
    row.lastRefreshedAt = now;
  }

  private markDisconnected(row: PaymentAccount, why: string) {
    row.status = 'REVOKED';
    row.revokedAt = new Date();
    row.accessTokenEnc = null;
    row.refreshTokenEnc = null;
    row.publicToken = null;
    row.accessExpiresAt = null;
    row.refreshExpiresAt = null;
    row.lastError = why;
  }

  /** Refresh under a row lock: the rotated refresh token is stored before any other request can read the row. */
  async refreshAccount(accountRowId: string, force = false): Promise<PaymentAccount> {
    let failure: PartnerApiError | null = null;
    const result = await this.ds.transaction(async (em) => {
      await em.query('SELECT 1 FROM restaurant_payment_accounts WHERE id = $1 FOR UPDATE', [accountRowId]);
      const acc = await em.getRepository(PaymentAccount).findOne({ where: { id: accountRowId } });
      if (!acc || acc.status !== 'CONNECTED' || !acc.refreshTokenEnc) throw new ConflictException({ message: 'Connect your Razorpay account first.', code: 'ONLINE_NOT_CONNECTED' });
      // another request refreshed while we waited for the lock
      if (!force && acc.accessExpiresAt && acc.accessExpiresAt.getTime() - Date.now() > REFRESH_WINDOW_MS) return acc;
      const refresh = decryptSecret(acc.refreshTokenEnc);
      if (!refresh) {
        acc.status = 'ERROR';
        acc.lastError = 'The stored connection could not be read; reconnect Razorpay.';
        await em.getRepository(PaymentAccount).save(acc);
        failure = new PartnerApiError(acc.lastError, 409, true);
        return acc;
      }
      try {
        const t = await this.partner.refresh(refresh);
        this.applyTokens(acc, t, new Date());
        acc.lastError = null;
        return await em.getRepository(PaymentAccount).save(acc);
      } catch (e) {
        if (e instanceof PartnerApiError && e.auth) {
          // refresh token expired, revoked or replaced: only the owner reconnecting can fix this. Saved (and the transaction committed) before we throw.
          acc.status = 'ERROR';
          acc.lastError = 'Razorpay no longer accepts this connection; reconnect your account.';
          await em.getRepository(PaymentAccount).save(acc);
          failure = e;
          return acc;
        }
        throw e; // gateway trouble: keep everything, try again later
      }
    });
    if (failure) {
      await this.events?.emit('PAYMENT_ACCOUNT', 'WARNING', 'A restaurant needs to reconnect Razorpay', `Organisation ${result.organizationId}: ${(failure as PartnerApiError).message}`, { organizationId: result.organizationId }).catch(() => undefined);
      throw new ConflictException({ message: 'Your Razorpay connection has expired. Reconnect it in Settings > Online payments.', code: 'ONLINE_RECONNECT_REQUIRED' });
    }
    return result;
  }

  /**
   * Run `fn` with the restaurant's access token, refreshing first when it is close to expiry and once more if Razorpay says it is no
   * longer valid. Throws a plain ConflictException when there is no usable connection.
   */
  async withAccessToken<T>(organizationId: string, fn: (accessToken: string, account: PaymentAccount) => Promise<T>): Promise<T> {
    let acc = await this.repo.findOne({ where: { organizationId } });
    if (!acc || acc.status !== 'CONNECTED' || !acc.accessTokenEnc) throw new ConflictException({ message: 'This restaurant has not connected Razorpay.', code: 'ONLINE_NOT_CONNECTED' });
    if (!acc.accessExpiresAt || acc.accessExpiresAt.getTime() - Date.now() < REFRESH_WINDOW_MS) acc = await this.refreshAccount(acc.id);
    const read = (a: PaymentAccount) => {
      const tok = a.accessTokenEnc ? decryptSecret(a.accessTokenEnc) : null;
      if (!tok) throw new ConflictException({ message: 'Your Razorpay connection could not be read; reconnect it.', code: 'ONLINE_RECONNECT_REQUIRED' });
      return tok;
    };
    try {
      return await fn(read(acc), acc);
    } catch (e) {
      if (e instanceof PartnerApiError && e.auth) {
        acc = await this.refreshAccount(acc.id, true);
        return fn(read(acc), acc);
      }
      throw e;
    }
  }

  async refreshExpiring(): Promise<{ refreshed: number; failed: number }> {
    let refreshed = 0;
    let failed = 0;
    try {
      const due: { id: string }[] = await this.ds.query(`SELECT id FROM restaurant_payment_accounts WHERE status = 'CONNECTED' AND (access_expires_at IS NULL OR access_expires_at < now() + interval '15 days')`);
      for (const d of due) {
        try { await this.refreshAccount(d.id); refreshed++; } catch (e) { failed++; this.logger.warn(`Token refresh failed for ${d.id}: ${(e as Error).message}`); }
      }
    } catch (e) {
      this.logger.warn(`Token refresh sweep failed: ${(e as Error).message}`);
    }
    return { refreshed, failed };
  }

  /** Input check shared by the controller: the owner's organisation must exist on the caller. */
  requireOrg(user: { organizationId?: string }): string {
    if (!user?.organizationId) throw new BadRequestException('Your account does not belong to a restaurant group');
    return user.organizationId;
  }
}
