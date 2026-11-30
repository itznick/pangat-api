// ─────────────────────────────────────────────────────────────────────────────
// src/subscriptions/razorpay.client.ts
//
// A thin, dependency-free client for the parts of the Razorpay REST API that Pangat's OWN subscription billing uses
// (plans, subscriptions, payments). It never logs credentials or full responses, enforces a timeout, and turns gateway errors
// into short messages that are safe to show an owner.
//
// Credentials come from the platform settings screen (stored encrypted) or the environment. With neither set,
// `isConfigured()` is false and every checkout endpoint says so: nothing here can charge anyone by accident.
// `RAZORPAY_API_BASE` exists only so tests can point the client at a fake server.
// ─────────────────────────────────────────────────────────────────────────────

import { BadGatewayException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as crypto from 'crypto';
import { getSetting } from '../platform/settings.service.js';

export interface RazorpayPlanInput {
  period: 'monthly' | 'yearly';
  interval: number;
  name: string;
  description?: string;
  amountPaise: number;
  currency: string;
  notes?: Record<string, string>;
}

export interface RazorpaySubscriptionInput {
  planId: string;
  totalCount: number;
  /** Unix seconds. Omit to start right away. */
  startAt?: number;
  notes?: Record<string, string>;
  customerNotify?: boolean;
}

@Injectable()
export class RazorpayClient {
  private readonly logger = new Logger(RazorpayClient.name);

  private keyId(): string {
    return String(getSetting('gateway.razorpayKeyId') || process.env.RAZORPAY_KEY_ID || '').trim();
  }
  private keySecret(): string {
    return String(getSetting('gateway.razorpayKeySecret') || process.env.RAZORPAY_KEY_SECRET || '').trim();
  }
  private base(): string {
    return (process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com/v1').replace(/\/+$/, '');
  }

  /** Keys exist AND look like Razorpay keys (placeholders such as rzp_test_xxxx are not accepted). */
  isConfigured(): boolean {
    const id = this.keyId();
    const secret = this.keySecret();
    if (!/^rzp_(test|live)_[A-Za-z0-9]{6,}$/.test(id) || secret.length < 8) return false;
    if (/^x+$/i.test(id.slice(9)) || /placeholder|changeme|your/i.test(`${id}${secret}`)) return false;
    return true;
  }

  /** Which Razorpay environment the keys belong to. A plan id created in one mode does not exist in the other. */
  mode(): 'test' | 'live' {
    return this.keyId().startsWith('rzp_live_') ? 'live' : 'test';
  }

  /** The public key the browser needs to open Razorpay's payment window. Never the secret. */
  publicKeyId(): string {
    return this.keyId();
  }

  /** Razorpay's signature for a completed subscription payment: HMAC-SHA256(payment_id + "|" + subscription_id, key_secret). */
  verifySubscriptionSignature(paymentId: string, subscriptionId: string, signature: string): boolean {
    if (!this.isConfigured() || !paymentId || !subscriptionId || !signature) return false;
    const want = crypto.createHmac('sha256', this.keySecret()).update(`${paymentId}|${subscriptionId}`).digest('hex');
    const given = Buffer.from(String(signature), 'utf8');
    const expected = Buffer.from(want, 'utf8');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  }

  private async call<T = any>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<T> {
    if (!this.isConfigured()) throw new ServiceUnavailableException('Online payment is not set up yet');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20_000);
    try {
      const res = await fetch(`${this.base()}${path}`, {
        method,
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.keyId()}:${this.keySecret()}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json: any = {};
      try { json = text ? JSON.parse(text) : {}; } catch { /* non-JSON error page */ }
      if (!res.ok) {
        const desc = String(json?.error?.description || json?.error?.reason || `HTTP ${res.status}`).slice(0, 300);
        this.logger.warn(`Razorpay ${method} ${path.replace(/\/[A-Za-z0-9_]{10,}/g, '/:id')} failed: ${res.status} ${desc}`);
        // 4xx = our request was wrong (surface the reason); 5xx/network = gateway trouble (ask the owner to retry)
        throw new BadGatewayException(res.status >= 500 ? 'The payment provider is not responding. Please try again in a minute.' : `The payment provider refused the request: ${desc}`);
      }
      return json as T;
    } catch (err: any) {
      if (err?.getStatus) throw err;
      this.logger.warn(`Razorpay ${method} ${path.replace(/\/[A-Za-z0-9_]{10,}/g, '/:id')} did not complete: ${err?.name === 'AbortError' ? 'timed out' : err?.message}`);
      throw new BadGatewayException('The payment provider is not responding. Please try again in a minute.');
    } finally {
      clearTimeout(timer);
    }
  }

  createPlan(p: RazorpayPlanInput) {
    return this.call<{ id: string; item?: { amount: number } }>('POST', '/plans', {
      period: p.period,
      interval: p.interval,
      item: { name: p.name.slice(0, 100), description: p.description?.slice(0, 250), amount: p.amountPaise, currency: p.currency },
      notes: p.notes,
    });
  }

  fetchPlan(id: string) {
    return this.call<{ id: string; period: string; interval: number; item?: { amount: number; currency: string } }>('GET', `/plans/${encodeURIComponent(id)}`);
  }

  createSubscription(s: RazorpaySubscriptionInput) {
    return this.call<{ id: string; status: string; short_url?: string }>('POST', '/subscriptions', {
      plan_id: s.planId,
      total_count: s.totalCount,
      quantity: 1,
      customer_notify: s.customerNotify === false ? 0 : 1,
      ...(s.startAt ? { start_at: s.startAt } : {}),
      ...(s.notes ? { notes: s.notes } : {}),
    });
  }

  fetchSubscription(id: string) {
    return this.call<any>('GET', `/subscriptions/${encodeURIComponent(id)}`);
  }

  /** atCycleEnd = true keeps the customer subscribed until the end of the period they already paid for. */
  cancelSubscription(id: string, atCycleEnd: boolean) {
    return this.call<any>('POST', `/subscriptions/${encodeURIComponent(id)}/cancel`, { cancel_at_cycle_end: atCycleEnd ? 1 : 0 });
  }

  /** Move a live subscription to another plan, effective at the end of the current cycle. */
  switchSubscriptionPlan(id: string, planId: string) {
    return this.call<any>('PATCH', `/subscriptions/${encodeURIComponent(id)}`, { plan_id: planId, schedule_change_at: 'cycle_end' });
  }

  fetchPayment(id: string) {
    return this.call<any>('GET', `/payments/${encodeURIComponent(id)}`);
  }
}
