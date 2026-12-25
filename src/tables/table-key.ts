import * as crypto from 'crypto';

/** 12 random bytes (96 bits) as 16 URL-safe characters: short enough for a QR code that scans from a table card, far too many to guess. */
export function newTableKey(): string {
  return crypto.randomBytes(12).toString('base64url');
}

/** The path printed in a table's QR code. Without the key the page still shows the menu, but takes no order for the table. */
export function tableLink(slug: string, tableNumber: string, key: string | null): string {
  const path = `/r/${slug}/t/${encodeURIComponent(tableNumber)}`;
  return key ? `${path}?k=${key}` : path;
}
