import * as crypto from 'crypto';

/**
 * Constant-time comparison of a secret someone presented with the stored one. Compares BYTE lengths first: two strings of equal length can
 * differ in bytes ("é"), and timingSafeEqual throws on that, which would surface as a server error.
 */
export function sameSecret(given: unknown, want: string | null | undefined): boolean {
  if (typeof given !== 'string' || !given || !want) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
