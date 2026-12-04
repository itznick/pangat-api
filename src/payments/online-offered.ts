// ─────────────────────────────────────────────────────────────────────────────
// src/payments/online-offered.ts
//
// "Can a guest at this outlet pay online right now?" One definition, used by the public menu, order creation and the pay endpoint, so
// the screen, the API and the order can never disagree. All of: the platform switch is on, the platform has partner credentials, the
// outlet's own setting is on, and the organisation has a connected Razorpay account that is usable (see accountUsability).
// ─────────────────────────────────────────────────────────────────────────────

import type { DataSource } from 'typeorm';
import { getSetting } from '../platform/settings.service.js';
import { resolveOperations } from '../restaurants/operations.js';
import { isPartnerConfigured, readPartnerConfig, type PartnerConfig } from './partner.client.js';

export interface AccountLike {
  status: string;
  mode: string;
  activationStatus: string;
}

/** Platform-level readiness: kill switch on and partner credentials present. */
export const platformOnlineReady = (cfg: PartnerConfig = readPartnerConfig()) => getSetting('payments.onlineEnabled') !== false && isPartnerConfigured(cfg);

const NOT_READY: Record<string, string> = {
  created: 'Razorpay has not finished setting up your account yet. Complete the steps Razorpay asks for, then online payments switch on by themselves.',
  under_review: 'Razorpay is reviewing your business details (KYC). Online payments switch on by themselves once they approve.',
  needs_clarification: 'Razorpay needs more information to approve your account. Open your Razorpay dashboard and answer their request.',
  suspended: 'Razorpay has suspended this account. Contact Razorpay support.',
  rejected: 'Razorpay could not approve this account. Contact Razorpay support.',
};

/** Pure: may money be taken through this connected account? Test mode skips Razorpay's KYC states because test accounts are never KYC'd. */
export function accountUsability(acc: AccountLike | null | undefined, cfg: PartnerConfig = readPartnerConfig()): { usable: boolean; reason: string | null } {
  if (!platformOnlineReady(cfg)) return { usable: false, reason: 'Online payment is not available yet.' };
  if (!acc) return { usable: false, reason: 'Connect your Razorpay account to accept online payments.' };
  if (acc.status !== 'CONNECTED') return { usable: false, reason: 'Your Razorpay connection needs to be set up again.' };
  if (acc.mode !== cfg.mode) return { usable: false, reason: cfg.mode === 'live' ? 'Reconnect your Razorpay account to start taking live payments.' : 'This connection was made in live mode; reconnect while Pangat is in test mode.' };
  if (cfg.mode === 'live' && NOT_READY[acc.activationStatus]) return { usable: false, reason: NOT_READY[acc.activationStatus] };
  return { usable: true, reason: null };
}

/** The organisation's connection as the pure helper wants it. */
export async function loadAccountLike(ds: DataSource, organizationId: string | null | undefined): Promise<AccountLike | null> {
  if (!organizationId || typeof (ds as any)?.query !== 'function') return null;
  const rows = await ds.query('SELECT status, mode, activation_status FROM restaurant_payment_accounts WHERE organization_id = $1', [organizationId]);
  const r = rows?.[0];
  return r ? { status: r.status, mode: r.mode, activationStatus: r.activation_status } : null;
}

export async function onlineOffered(ds: DataSource, restaurant: { organizationId?: string | null; operations?: unknown }): Promise<boolean> {
  try {
    if (!resolveOperations(restaurant.operations as never).payments.online) return false;
    if (!platformOnlineReady()) return false;
    return accountUsability(await loadAccountLike(ds, restaurant.organizationId)).usable;
  } catch {
    return false; // never block ordering because the payments check failed
  }
}
