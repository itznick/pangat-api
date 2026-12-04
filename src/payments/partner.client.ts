// ─────────────────────────────────────────────────────────────────────────────
// src/payments/partner.client.ts
//
// Razorpay Technology Partner (OAuth) client. Pangat registers ONE application with Razorpay; each restaurant authorises that
// application on Razorpay's own page and Razorpay hands back tokens that act on THAT restaurant's account only.
//
//   authorize  : https://auth.razorpay.com/authorize?client_id&response_type=code&redirect_uri&scope=read_write&state
//   token      : POST https://auth.razorpay.com/token  (authorization_code | refresh_token)   access token ~90 days, refresh ~180 days
//   revoke     : POST https://auth.razorpay.com/revoke
//   API        : https://api.razorpay.com/v1/...  with  Authorization: Bearer <merchant access token>
//   checkout   : the merchant's `public_token` replaces key_id in Razorpay Checkout
//
// (Razorpay docs: partners/technology-partners/onboard-businesses/integrate-oauth.) Credentials are never logged. Base URLs can be
// overridden with RAZORPAY_AUTH_BASE / RAZORPAY_API_BASE so tests can point at a fake server.
// ─────────────────────────────────────────────────────────────────────────────

import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import { getSetting } from '../platform/settings.service.js';

export interface PartnerConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  webhookSecret: string;
  mode: 'test' | 'live';
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  publicToken: string | null;
  expiresInSeconds: number;
  accountId: string | null;
}

/** A refusal from Razorpay. `auth` = the token is no longer valid (expired, revoked): refresh it or ask the owner to reconnect. */
export class PartnerApiError extends Error {
  constructor(message: string, readonly status: number, readonly auth: boolean, readonly code?: string) {
    super(message);
  }
}

const str = (v: unknown) => String(v ?? '').trim();

/** Partner-app credentials from Super Admin > Settings (stored encrypted) or the environment. */
export function readPartnerConfig(): PartnerConfig {
  const mode = str(getSetting('gateway.partnerMode') || process.env.RAZORPAY_PARTNER_MODE || 'test').toLowerCase() === 'live' ? 'live' : 'test';
  return {
    clientId: str(getSetting('gateway.partnerClientId') || process.env.RAZORPAY_PARTNER_CLIENT_ID),
    clientSecret: str(getSetting('gateway.partnerClientSecret') || process.env.RAZORPAY_PARTNER_CLIENT_SECRET),
    redirectUri: str(getSetting('gateway.partnerRedirectUri') || process.env.RAZORPAY_PARTNER_REDIRECT_URI),
    webhookSecret: str(getSetting('gateway.partnerWebhookSecret') || process.env.RAZORPAY_PARTNER_WEBHOOK_SECRET),
    mode,
  };
}

/** Credentials exist and are not the placeholders from .env.example. */
export function isPartnerConfigured(c: PartnerConfig = readPartnerConfig()): boolean {
  if (c.clientId.length < 6 || c.clientSecret.length < 8 || !c.redirectUri) return false;
  if (/placeholder|changeme|your|replace|x{6,}/i.test(`${c.clientId}${c.clientSecret}`)) return false;
  // a live client may only use HTTPS redirects; http is allowed for local development
  return /^https:\/\//i.test(c.redirectUri) || /^http:\/\/localhost[:/]/i.test(c.redirectUri);
}

@Injectable()
export class PartnerClient {
  private readonly logger = new Logger(PartnerClient.name);

  config(): PartnerConfig { return readPartnerConfig(); }

  isConfigured(): boolean { return isPartnerConfigured(); }

  private authBase() { return (process.env.RAZORPAY_AUTH_BASE || 'https://auth.razorpay.com').replace(/\/+$/, ''); }
  private apiBase() { return (process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com/v1').replace(/\/+$/, ''); }

  authorizeUrl(state: string): string {
    const c = this.config();
    const q = new URLSearchParams({ client_id: c.clientId, response_type: 'code', redirect_uri: c.redirectUri, scope: 'read_write', state });
    return `${this.authBase()}/authorize?${q.toString()}`;
  }

  /** HMAC-SHA256 of the raw webhook body with the partner webhook secret, compared in constant time. */
  verifyWebhookSignature(rawBody: string, signature: string): boolean {
    const secret = this.config().webhookSecret;
    if (!secret || !signature) return false;
    const want = Buffer.from(crypto.createHmac('sha256', secret).update(rawBody).digest('hex'), 'utf8');
    const given = Buffer.from(String(signature), 'utf8');
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  }

  /** The signature Checkout returns for an order payment. Razorpay documents HMAC-SHA256(order_id|payment_id, secret); used as a soft check only (the payment is always fetched from Razorpay). */
  checkoutSignatureLooksValid(orderId: string, paymentId: string, signature: string): boolean {
    const secret = this.config().clientSecret;
    if (!secret || !signature) return false;
    const want = Buffer.from(crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex'), 'utf8');
    const given = Buffer.from(String(signature), 'utf8');
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  }

  // ── Token endpoints ───────────────────────────────────────────────────────
  private async tokenCall(path: '/token' | '/revoke', body: Record<string, unknown>): Promise<any> {
    return this.http('POST', `${this.authBase()}${path}`, body, undefined, path);
  }

  private tokens(j: any): TokenSet {
    if (!j?.access_token || !j?.refresh_token) throw new PartnerApiError('Razorpay did not return tokens', 502, false);
    return { accessToken: String(j.access_token), refreshToken: String(j.refresh_token), publicToken: j.public_token ? String(j.public_token) : null, expiresInSeconds: Number(j.expires_in) || 90 * 86400, accountId: j.razorpay_account_id ? String(j.razorpay_account_id) : null };
  }

  async exchangeCode(code: string, mode: 'test' | 'live'): Promise<TokenSet> {
    const c = this.config();
    // Razorpay sends the code URL-encoded; the token call needs it decoded
    let decoded = code;
    try { decoded = decodeURIComponent(code); } catch { /* already plain */ }
    return this.tokens(await this.tokenCall('/token', { client_id: c.clientId, client_secret: c.clientSecret, grant_type: 'authorization_code', redirect_uri: c.redirectUri, code: decoded, mode }));
  }

  /** The new refresh token replaces the old one: the old one stops working at once, so the caller must store the result atomically. */
  async refresh(refreshToken: string): Promise<TokenSet> {
    const c = this.config();
    return this.tokens(await this.tokenCall('/token', { client_id: c.clientId, client_secret: c.clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken }));
  }

  async revoke(token: string, hint: 'access_token' | 'refresh_token'): Promise<void> {
    const c = this.config();
    await this.tokenCall('/revoke', { client_id: c.clientId, client_secret: c.clientSecret, token_type_hint: hint, token });
  }

  // ── Merchant API (Bearer access token) ────────────────────────────────────
  private api(method: 'GET' | 'POST', path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
    return this.http(method, `${this.apiBase()}${path}`, body, { Authorization: `Bearer ${token}`, ...headers }, path);
  }

  createOrder(token: string, o: { amountPaise: number; receipt: string; notes?: Record<string, string> }) {
    return this.api('POST', '/orders', token, { amount: o.amountPaise, currency: 'INR', receipt: o.receipt.slice(0, 40), notes: o.notes });
  }
  fetchPayment(token: string, id: string) { return this.api('GET', `/payments/${encodeURIComponent(id)}`, token); }
  capturePayment(token: string, id: string, amountPaise: number) { return this.api('POST', `/payments/${encodeURIComponent(id)}/capture`, token, { amount: amountPaise, currency: 'INR' }); }
  /** `idempotencyKey` (10+ chars of letters, digits, - and _) makes a retried refund safe: Razorpay returns the first one. */
  refundPayment(token: string, id: string, o: { amountPaise: number; idempotencyKey: string; notes?: Record<string, string> }) {
    return this.api('POST', `/payments/${encodeURIComponent(id)}/refund`, token, { amount: o.amountPaise, speed: 'normal', notes: o.notes }, { 'X-Refund-Idempotency': o.idempotencyKey });
  }

  private async http(method: string, url: string, body: unknown, headers: Record<string, string> | undefined, label: string): Promise<any> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20_000);
    const safe = label.replace(/\/[A-Za-z0-9_]{10,}/g, '/:id');
    try {
      const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json', ...(headers ?? {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal });
      const text = await res.text();
      let j: any = {};
      try { j = text ? JSON.parse(text) : {}; } catch { /* non-JSON error page */ }
      if (!res.ok) {
        const desc = str(j?.error?.description || j?.message || j?.error_description || j?.error || `HTTP ${res.status}`).slice(0, 300);
        // 401 (or an OAuth "token/grant" refusal) means the credentials are no longer good, which is different from a bad request
        const auth = res.status === 401 || (res.status === 400 && /token|grant|revoked|expired|invalid_client/i.test(`${j?.error ?? ''} ${desc}`));
        this.logger.warn(`Razorpay ${method} ${safe} failed: ${res.status} ${desc}`);
        throw new PartnerApiError(desc, res.status, auth, str(j?.error?.code));
      }
      return j;
    } catch (e) {
      if (e instanceof PartnerApiError) throw e;
      this.logger.warn(`Razorpay ${method} ${safe} did not complete: ${(e as any)?.name === 'AbortError' ? 'timed out' : (e as Error).message}`);
      throw new PartnerApiError('The payment provider is not responding', 503, false);
    } finally {
      clearTimeout(timer);
    }
  }
}
