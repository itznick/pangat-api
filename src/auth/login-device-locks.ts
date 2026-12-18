import { AttemptLimiter } from '../common/security/attempt-limiter.js';

/**
 * Per account + device sign-in locks (T-021). Wrong passwords from one address lock that address out of that account, so a
 * stranger cannot lock the owner out of every device. The locks live in this process's memory, so they are shared here by
 * every service that must see or clear them: sign-in, Super Admin's Users list and Unlock, and every password reset (T-075).
 * With more than one API instance each keeps its own locks; Unlock and a reset clear them on the instance that handles them.
 */
let current: { key: string; limiter: AttemptLimiter } | undefined;

export function loginDeviceLimiter(maxFailures: number, lockMinutes: number): AttemptLimiter {
  const key = `${maxFailures}|${lockMinutes}`;
  if (current?.key !== key) {
    const ms = lockMinutes * 60_000;
    current = { key, limiter: new AttemptLimiter(maxFailures, ms, ms) };
  }
  return current.limiter;
}

export function loginDeviceKey(staffId: string, ip: string | null | undefined): string {
  return `${staffId}|${ip || 'unknown'}`;
}

/** Clears every device lock on one account (admin Unlock, a password reset or change). */
export function clearLoginDeviceLocks(staffId: string): number {
  return current ? current.limiter.clearPrefix(`${staffId}|`) : 0;
}

/** Accounts with at least one locked device right now, with the latest time any of their locks ends. */
export function deviceLockedAccounts(now = Date.now()): Map<string, Date> {
  const out = new Map<string, Date>();
  for (const { key, lockedUntil } of current?.limiter.lockedKeys(now) ?? []) {
    const staffId = key.slice(0, key.indexOf('|'));
    const prev = out.get(staffId);
    if (!prev || prev.getTime() < lockedUntil) out.set(staffId, new Date(lockedUntil));
  }
  return out;
}

/** Adds the device lock to a user row: `device_locked_until`, and `locked_until` shows whichever lock ends later (T-075). */
export function withDeviceLock<T extends { id: string; locked_until?: Date | string | null }>(u: T, locks: Map<string, Date>): T & { device_locked_until: Date | null } {
  const device = locks.get(u.id) ?? null;
  const db = u.locked_until ? new Date(u.locked_until) : null;
  const effective = device && (!db || device > db) ? device : u.locked_until ?? null;
  return { ...u, locked_until: effective, device_locked_until: device };
}
