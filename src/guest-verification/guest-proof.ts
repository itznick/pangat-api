// ─────────────────────────────────────────────────────────────────────────────
// src/guest-verification/guest-proof.ts
//
// Who is ordering? A guest confirms a code before their order reaches the kitchen. What they get for the right code is a signed proof:
// "this mobile number and this email, at this outlet, until this time". The order carries the proof; the server trusts nothing else the
// request says about the guest's contact. Pure functions, no I/O and no table: a proof is checked by its signature.
// ─────────────────────────────────────────────────────────────────────────────
import * as crypto from 'crypto';
import { getSetting } from '../platform/settings.service.js';
import { isEmailConfigured } from '../common/services/email-delivery.service.js';
import { resolveSettingsKey } from '../common/security/secrets.js';
import { sameSecret } from '../common/security/same-secret.js';

/** How a guest is confirmed. Text messages would be a second value here, once a provider and DLT registration exist. */
export type VerificationChannel = 'EMAIL';

/** Long enough that a second round of tea needs no new code, short enough that it is over with the visit. */
export const GUEST_PROOF_TTL_MS = 12 * 60 * 60_000;

/**
 * The check a guest order must pass, or null for none. It needs a way to deliver the code: with no email provider at all nobody could
 * ever order, so (as for sign-in codes) it is only enforced while one is configured.
 */
export function guestVerificationChannel(): VerificationChannel | null {
  return getSetting<boolean>('security.guestOrderOtp') !== false && isEmailConfigured() ? 'EMAIL' : null;
}

export interface GuestContact {
  /** Ten digits, as the guest typed it. Confirmed only when the channel is a text message. */
  phone: string;
  email: string;
}

const sign = (body: string) => crypto.createHmac('sha256', resolveSettingsKey()).update(`guest-proof:v1:${body}`).digest('base64url');

export function issueGuestProof(who: GuestContact & { restaurantId: string }, now = Date.now()): { token: string; expiresAt: string } {
  const exp = now + GUEST_PROOF_TTL_MS;
  const body = Buffer.from(JSON.stringify({ r: who.restaurantId, p: who.phone, e: who.email, x: exp })).toString('base64url');
  return { token: `${body}.${sign(body)}`, expiresAt: new Date(exp).toISOString() };
}

/** The confirmed contact, or null for anything that is not a genuine, unexpired proof for this outlet. Never throws. */
export function readGuestProof(token: unknown, restaurantId: string, now = Date.now()): GuestContact | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !sameSecret(parts[1], sign(parts[0]))) return null;
  try {
    const d = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return d.r === restaurantId && Number(d.x) > now ? { phone: d.p, email: d.e } : null;
  } catch {
    return null;
  }
}
