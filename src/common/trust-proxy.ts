/**
 * Which proxies Express may believe about the client address (T-032).
 *
 * Render puts more than one internal proxy (10.x addresses) in front of the API, so a fixed hop count of 1 made req.ip the
 * proxy's address: every visitor shared one IP, which broke per-IP rate limits and filled the audit log with 10.x addresses.
 * By default we trust only private-network hops: Express walks X-Forwarded-For from the right, skips our own load balancers
 * and stops at the first public address, which is the visitor. Nobody on the internet can connect from a private address, so
 * a client cannot spoof its way past this. TRUST_PROXY_HOPS (a whole number) still overrides it for other hosting.
 */
export function trustProxySetting(env: string | undefined): number | string {
  const raw = String(env ?? '').trim();
  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
  return 'loopback, linklocal, uniquelocal';
}
