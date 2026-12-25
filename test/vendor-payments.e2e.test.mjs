/**
 * Restaurants taking online payments into THEIR OWN Razorpay account (Technology Partner / OAuth), live:
 * boots the real API on a THROWAWAY database and points it at a FAKE Razorpay started by this file. Nothing here talks to Razorpay.
 *
 *   DATABASE_URL=postgres://postgres:pg@localhost:5432/pangat_scratch npm run build && npm run test:vendor-payments
 *
 * The fake follows Razorpay's documented partner behaviour: authorize -> code -> token (access ~90 days, refresh ~180 days, a refresh
 * ROTATES the refresh token), Bearer-token merchant APIs (orders, payments, capture, refunds with X-Refund-Idempotency), a merchant
 * token that stops working, and signed webhooks with x-razorpay-event-id.
 *
 * Proves: the owner connects through a single-use state (forged/replayed/denied callbacks do nothing), tokens are stored encrypted and
 * never returned, one Razorpay account can serve only one organisation; guests can pay only when the outlet offers it; the amount is
 * the stored order's, never the browser's; the order is marked paid only after Razorpay confirms the payment (forged, wrong-order,
 * wrong-amount, failed and not-yet-captured payments change nothing); browser + webhook for one payment mark paid once; money that
 * arrives for a cancelled / already-paid order is refunded automatically; refunds through Razorpay are idempotent and issue one credit
 * note; token refresh is lazy, rotates safely under concurrency and recovers from a 401; revocation switches online payment off.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB = process.env.DATABASE_URL;
if (!DB) throw new Error('DATABASE_URL (a throwaway database) is required');
if (/neon\.tech|amazonaws|render\.com|supabase|railway/i.test(DB)) throw new Error('Refusing to run against a hosted database');

const API_PORT = Number(process.env.VP_TEST_API_PORT || 4320);
const FAKE_PORT = Number(process.env.VP_TEST_FAKE_PORT || 4321);
const API = `http://localhost:${API_PORT}/api/v1`;
const CLIENT_ID = 'PartnerClientAbc123';
const CLIENT_SECRET = 'partner_client_secret_for_tests';
const WH_SECRET = 'partner_whsec_for_tests';
const REDIRECT = `http://localhost:${API_PORT}/api/v1/payments/connect/callback`;
const run = crypto.randomBytes(3).toString('hex');
const PW = 'Str0ng-pass-1';
const db = new pg.Client({ connectionString: DB });

// ── fake Razorpay: auth server + merchant API ────────────────────────────────
const fake = {
  n: 0, codes: new Map(), access: new Map(), refresh: new Map(), orders: new Map(), payments: new Map(), refunds: new Map(), idem: new Map(),
  calls: [], expiresIn: 7862400, rejectNextOrder: false,
  reset() { this.calls.length = 0; },
  callsTo(method, re) { return this.calls.filter((c) => c.method === method && re.test(c.path)); },
  issue(account) {
    const id = ++this.n;
    const t = { access_token: `at_${run}_${id}`, refresh_token: `rt_${run}_${id}`, public_token: `rzp_test_oauth_${run}${id}`, token_type: 'Bearer', expires_in: this.expiresIn, razorpay_account_id: account };
    this.access.set(t.access_token, { account, expired: false });
    this.refresh.set(t.refresh_token, { account, used: false });
    return t;
  },
  /** a connect code the "owner" would get from Razorpay's consent page */
  code(account) { const c = `code_${run}_${++this.n}`; this.codes.set(c, { account }); return c; },
  /** a payment the guest made in Checkout */
  pay(razorpayOrderId, { status = 'captured', amount, method = 'upi', account } = {}) {
    const o = this.orders.get(razorpayOrderId);
    const id = `pay_${run}${++this.n}`;
    const p = { id, entity: 'payment', order_id: razorpayOrderId, amount: amount ?? o.amount, currency: 'INR', status, method, account: account ?? o.account };
    this.payments.set(id, p);
    return p;
  },
};
const fakeServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const j = body ? JSON.parse(body) : {};
    const p = new URL(req.url, 'http://x').pathname;
    fake.calls.push({ method: req.method, path: p, body: j, auth: req.headers.authorization, idem: req.headers['x-refund-idempotency'] });
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    // ── OAuth server (auth.razorpay.com) ──
    if (req.method === 'POST' && p === '/token') {
      if (j.client_id !== CLIENT_ID || j.client_secret !== CLIENT_SECRET) return send(401, { error: 'invalid_client', message: 'Client authentication failed' });
      if (j.grant_type === 'authorization_code') {
        const c = fake.codes.get(j.code);
        if (!c) return send(400, { error: 'invalid_grant', message: 'Cannot decrypt the authorization code' });
        if (j.redirect_uri !== REDIRECT) return send(400, { error: 'invalid_client', message: 'Invalid redirect URI' });
        fake.codes.delete(j.code);
        return send(200, fake.issue(c.account));
      }
      if (j.grant_type === 'refresh_token') {
        const r = fake.refresh.get(j.refresh_token);
        if (!r || r.used) return send(400, { error: 'invalid_request', message: 'Token is not linked to client' });
        r.used = true; // rotation: the old refresh token dies at once
        fake.refreshes = (fake.refreshes || 0) + 1;
        for (const [k, v] of fake.access) if (v.account === r.account) fake.access.delete(k);
        const t = fake.issue(r.account);
        return send(200, { token_type: t.token_type, expires_in: t.expires_in, access_token: t.access_token, refresh_token: t.refresh_token, public_token: t.public_token });
      }
      return send(400, { error: 'unsupported_grant_type' });
    }
    if (req.method === 'POST' && p === '/revoke') { fake.access.delete(j.token); fake.refresh.delete(j.token); return send(200, { message: 'Token Revoked' }); }
    // ── Merchant API (api.razorpay.com/v1), Bearer token ──
    const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
    const who = fake.access.get(tok);
    if (!who || who.expired) return send(401, { error: { code: 'BAD_REQUEST_ERROR', description: 'The api key provided is invalid' } });
    let m;
    if (req.method === 'POST' && p === '/v1/orders') {
      if (fake.rejectNextOrder) { fake.rejectNextOrder = false; return send(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'Merchant is not activated for payments' } }); }
      const id = `order_${run}${++fake.n}`;
      fake.orders.set(id, { id, amount: j.amount, currency: j.currency, receipt: j.receipt, notes: j.notes, account: who.account });
      return send(200, { id, entity: 'order', amount: j.amount, currency: j.currency, status: 'created' });
    }
    if (req.method === 'GET' && (m = p.match(/^\/v1\/payments\/([^/]+)$/))) {
      const pay = fake.payments.get(m[1]);
      if (!pay || pay.account !== who.account) return send(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } });
      return send(200, pay);
    }
    if (req.method === 'POST' && (m = p.match(/^\/v1\/payments\/([^/]+)\/capture$/))) {
      const pay = fake.payments.get(m[1]);
      if (!pay || pay.account !== who.account) return send(400, { error: { description: 'The id provided does not exist' } });
      pay.status = 'captured';
      return send(200, pay);
    }
    if (req.method === 'POST' && (m = p.match(/^\/v1\/payments\/([^/]+)\/refund$/))) {
      const pay = fake.payments.get(m[1]);
      if (!pay || pay.account !== who.account) return send(400, { error: { description: 'The id provided does not exist' } });
      const key = req.headers['x-refund-idempotency'];
      if (key && fake.idem.has(key)) return send(200, fake.idem.get(key));
      const r = { id: `rfnd_${run}${++fake.n}`, entity: 'refund', payment_id: m[1], amount: j.amount, status: 'processed' };
      fake.refunds.set(r.id, r);
      if (key) fake.idem.set(key, r);
      return send(200, r);
    }
    return send(404, { error: { description: `fake razorpay: no route ${req.method} ${p}` } });
  });
});

// ── helpers ───────────────────────────────────────────────────────────────────
let apiProc;
let apiLog = '';
async function call(method, p, { token, body, headers = {}, raw, redirect } = {}) {
  const res = await fetch(API + p, {
    method,
    redirect: redirect ?? 'follow',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: method === 'GET' ? undefined : (raw ?? (body === undefined ? undefined : JSON.stringify(body))),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty / redirect */ }
  if (Array.isArray(json?.message)) json.message = json.message.join(' ');
  return { status: res.status, body: json, data: json?.data, code: json?.code ?? json?.error?.code, location: res.headers.get('location') };
}
const login = (email, password = PW) => call('POST', '/auth/login', { body: { email, password } });
const idem = () => `idem-${crypto.randomBytes(8).toString('hex')}`;
const whSig = (raw) => crypto.createHmac('sha256', WH_SECRET).update(raw).digest('hex');
const webhook = (payload, eventId = `evt_${crypto.randomBytes(6).toString('hex')}`, sig) => {
  const raw = JSON.stringify(payload);
  return call('POST', '/online-payments/webhook', { raw, headers: { 'x-razorpay-signature': sig ?? whSig(raw), 'x-razorpay-event-id': eventId } });
};
const paymentEvent = (event, p) => ({ entity: 'event', account_id: p.account, event, contains: ['payment'], payload: { payment: { entity: { id: p.id, order_id: p.order_id, amount: p.amount, currency: p.currency, status: p.status, method: p.method } } } });
let ADMIN;
const onboard = async (tag) => {
  const r = await call('POST', '/auth/onboard', { body: { brandName: `Brand ${tag}`, ownerFullName: `Owner ${tag}`, mobileNumber: '9876500001', email: `o-${tag}-${run}@example.com`, password: PW, outletName: `Outlet ${tag}`, slug: `vp-${tag}-${run}`, upiVpa: 'shop@upi', gstPercentage: 5, menuPreset: 'pune_cafe', teamMode: 'solo', kitchenPin: '2468', indoorTableCount: 1, outdoorTableCount: 0 } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { token: r.data.accessToken, orgId: r.data.organization.id, outlet: r.data.outlet, slug: `vp-${tag}-${run}` };
};
const accountId = () => `acc_${run}${++fake.n}`;
const stateOf = (authorizeUrl) => new URL(authorizeUrl).searchParams.get('state');
/** The whole connect round trip: owner presses Connect, "Razorpay" redirects back with a code. Returns the callback's redirect. */
async function connect(o, account = accountId()) {
  const start = await call('POST', '/payments/connect', { token: o.token });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const cb = await call('GET', `/payments/connect/callback?code=${encodeURIComponent(fake.code(account))}&state=${stateOf(start.data.authorizeUrl)}`, { redirect: 'manual' });
  return { account, start, cb };
}
const setOnline = (o, on = true) => call('PATCH', `/restaurants/${o.slug}/settings`, { token: o.token, body: { operations: { payments: { online: on } } } });
/** An owner with a connected account and online payment switched on at the outlet. */
async function ready(tag) {
  const o = await onboard(tag);
  const c = await connect(o);
  assert.match(c.cb.location, /payments=connected/, JSON.stringify(c.cb));
  assert.equal((await setOnline(o)).status, 200);
  return { ...o, account: c.account };
}
const firstItem = async (slug) => { const i = (await call('GET', `/menu/public/${slug}`)).data.items[0]; return { menuItemId: i.id, name: i.name, price: Number(i.price), quantity: 1 }; };
const placeOrder = async (o, paymentMethod = 'ONLINE') => {
  const r = await call('POST', '/orders', { headers: { 'x-idempotency-key': idem() }, body: { restaurantSlug: o.slug, orderType: 'TAKEAWAY', customerName: 'Guest', consentAccepted: true, paymentMethod, items: [await firstItem(o.slug)] } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { id: r.data.id, token: r.data.trackingToken, total: Number(r.data.totalAmount) };
};
const startPay = (ord) => call('POST', '/online-payments/create', { body: { orderId: ord.id, token: ord.token } });
const verifyPay = (ord, rzpOrderId, p, sig = 'x'.repeat(64)) => call('POST', '/online-payments/verify', { body: { orderId: ord.id, token: ord.token, razorpay_order_id: rzpOrderId, razorpay_payment_id: p.id, razorpay_signature: sig } });
const orderRow = async (id) => (await db.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
const opRows = async (orderId) => (await db.query('SELECT * FROM order_payments WHERE order_id = $1 ORDER BY created_at', [orderId])).rows;
const accountRow = async (orgId) => (await db.query('SELECT * FROM restaurant_payment_accounts WHERE organization_id = $1', [orgId])).rows[0];
const onlineFlag = async (slug) => (await call('GET', `/menu/public/${slug}`)).data.restaurant.operations.payments.online;

before(async () => {
  await new Promise((r) => fakeServer.listen(FAKE_PORT, r));
  await db.connect();
  apiProc = spawn('node', [path.join(__dirname, '../dist/main.js')], {
    env: {
      ...process.env, DATABASE_URL: DB, NODE_ENV: 'development', PORT: String(API_PORT), THROTTLE_DISABLED: 'true', PLATFORM_BOOTSTRAP_SECRET: 'bootstrapsecret1234567', JOBS_DISABLED: 'true',
      RAZORPAY_WEBHOOK_SECRET: 'unused_subscription_secret', FRONTEND_URL: 'http://localhost:5173',
      RAZORPAY_PARTNER_CLIENT_ID: CLIENT_ID, RAZORPAY_PARTNER_CLIENT_SECRET: CLIENT_SECRET, RAZORPAY_PARTNER_REDIRECT_URI: REDIRECT, RAZORPAY_PARTNER_WEBHOOK_SECRET: WH_SECRET, RAZORPAY_PARTNER_MODE: 'test',
      RAZORPAY_AUTH_BASE: `http://localhost:${FAKE_PORT}`, RAZORPAY_API_BASE: `http://localhost:${FAKE_PORT}/v1`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  apiProc.stdout.on('data', (d) => (apiLog += d));
  apiProc.stderr.on('data', (d) => (apiLog += d));
  let up = false;
  for (let i = 0; i < 90 && !up; i++) { up = await fetch(`http://localhost:${API_PORT}/health`).then((r) => r.ok).catch(() => false); if (!up) await new Promise((r) => setTimeout(r, 1000)); }
  assert.ok(up, `API did not boot:\n${apiLog.slice(-3000)}`);
  await db.query(`INSERT INTO platform_settings (key, value, is_secret, updated_by, updated_at) VALUES ('general.selfSignupEnabled', 'true'::jsonb, false, 'test-harness', now()) ON CONFLICT (key) DO UPDATE SET value = 'true'::jsonb`);
  for (let i = 0; i < 40; i++) { const r = await fetch(`${API}/platform/config`).then((x) => x.json()).catch(() => null); if (r?.data?.selfSignupEnabled === true) break; await new Promise((r2) => setTimeout(r2, 1000)); }
  const email = `root-vp-${run}@pangat.test`;
  const { default: bcrypt } = await import('bcrypt');
  await db.query(`INSERT INTO staff (name, email, password_hash, role, is_platform_admin, platform_role) VALUES ('Root VP', $1, $2, 'PLATFORM_SUPER_ADMIN', true, 'OWNER')`, [email, await bcrypt.hash(PW, 10)]);
  ADMIN = { email, token: (await login(email)).data.accessToken };
});
after(async () => {
  apiProc?.kill();
  await new Promise((r) => fakeServer.close(r));
  await db.end();
});

describe('Connecting a restaurant\'s own Razorpay account (OAuth)', () => {
  it('starts not connected; only the owner can connect; the consent URL carries the documented parameters and a fresh state', async () => {
    const o = await onboard('c1');
    const s0 = await call('GET', '/payments/account', { token: o.token });
    assert.equal(s0.status, 200);
    assert.equal(s0.data.connected, false);
    assert.equal(s0.data.platformReady, true);
    assert.equal(s0.data.usable, false);
    const mgr = await call('POST', `/restaurants/${o.outlet.id}/staff`, { token: o.token, body: { name: 'Mgr', email: `mgr-vp-${run}@example.com`, password: PW, role: 'STORE_MANAGER' } });
    assert.equal(mgr.status, 201, JSON.stringify(mgr.body));
    // a new staff member must set their own password before their token works
    const first = await login(`mgr-vp-${run}@example.com`);
    const mt = (await call('POST', '/auth/change-password', { token: first.data.accessToken, body: { currentPassword: PW, newPassword: `${PW}-2` } })).data.accessToken;
    assert.ok(mt, 'the manager is signed in');
    assert.equal((await call('POST', '/payments/connect', { token: mt })).status, 403, 'a manager cannot connect the owner\'s money');
    assert.equal((await call('GET', '/payments/account', { token: mt })).status, 200, 'a manager may see the status');
    assert.equal((await call('POST', '/payments/connect', {})).status, 401);
    const a = await call('POST', '/payments/connect', { token: o.token });
    const u = new URL(a.data.authorizeUrl);
    assert.equal(`${u.origin}${u.pathname}`, `http://localhost:${FAKE_PORT}/authorize`);
    assert.equal(u.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(u.searchParams.get('response_type'), 'code');
    assert.equal(u.searchParams.get('scope'), 'read_write');
    assert.equal(u.searchParams.get('redirect_uri'), REDIRECT);
    assert.match(u.searchParams.get('state'), /^[a-f0-9]{64}$/);
    const b = await call('POST', '/payments/connect', { token: o.token });
    assert.notEqual(stateOf(a.data.authorizeUrl), stateOf(b.data.authorizeUrl));
    const stored = (await db.query('SELECT state_hash FROM payment_oauth_states WHERE organization_id = $1', [o.orgId])).rows;
    assert.ok(stored.every((r) => r.state_hash !== stateOf(a.data.authorizeUrl)), 'only a hash of the state is stored');
  });

  it('a forged, unknown, replayed or denied callback connects nothing', async () => {
    const o = await onboard('c2');
    const bad = await call('GET', `/payments/connect/callback?code=whatever&state=${'0'.repeat(64)}`, { redirect: 'manual' });
    assert.equal(bad.status, 302);
    assert.match(bad.location, /payments=error&reason=invalid_state/);
    assert.equal((await call('GET', '/payments/connect/callback', { redirect: 'manual' })).status, 302, 'no parameters at all is still a clean redirect');
    const s = await call('POST', '/payments/connect', { token: o.token });
    const denied = await call('GET', `/payments/connect/callback?error=access_denied&state=${stateOf(s.data.authorizeUrl)}`, { redirect: 'manual' });
    assert.match(denied.location, /reason=denied/);
    const replay = await call('GET', `/payments/connect/callback?code=${fake.code(accountId())}&state=${stateOf(s.data.authorizeUrl)}`, { redirect: 'manual' });
    assert.match(replay.location, /reason=invalid_state/, 'a state works once, even if the first use was a refusal');
    assert.equal(await accountRow(o.orgId), undefined);
    // an expired state
    const s2 = await call('POST', '/payments/connect', { token: o.token });
    await db.query(`UPDATE payment_oauth_states SET expires_at = now() - interval '1 minute' WHERE state_hash = encode(sha256($1::bytea), 'hex')`, [stateOf(s2.data.authorizeUrl)]);
    const late = await call('GET', `/payments/connect/callback?code=${fake.code(accountId())}&state=${stateOf(s2.data.authorizeUrl)}`, { redirect: 'manual' });
    assert.match(late.location, /reason=invalid_state/);
    // Razorpay refusing the code (it was never issued)
    const s3 = await call('POST', '/payments/connect', { token: o.token });
    const nocode = await call('GET', `/payments/connect/callback?code=not-a-real-code&state=${stateOf(s3.data.authorizeUrl)}`, { redirect: 'manual' });
    assert.match(nocode.location, /reason=token_exchange_failed/);
    assert.equal(await accountRow(o.orgId), undefined);
  });

  it('a successful connection stores tokens ENCRYPTED, never returns them, and records who connected', async () => {
    const o = await onboard('c3');
    const { account, cb } = await connect(o);
    assert.equal(cb.status, 302);
    assert.equal(cb.location, 'http://localhost:5173/admin/settings?payments=connected');
    const row = await accountRow(o.orgId);
    assert.equal(row.razorpay_account_id, account);
    assert.equal(row.status, 'CONNECTED');
    assert.equal(row.mode, 'test');
    assert.equal(row.activation_status, 'unknown');
    assert.ok(row.access_token_enc && !row.access_token_enc.includes('at_') && !row.access_token_enc.includes(run), 'the access token is encrypted at rest');
    assert.ok(row.refresh_token_enc && !row.refresh_token_enc.includes('rt_'), 'the refresh token is encrypted at rest');
    assert.match(row.public_token, /^rzp_test_oauth_/);
    assert.ok(new Date(row.access_expires_at) > new Date(Date.now() + 80 * 86400e3), 'about 90 days');
    const st = await call('GET', '/payments/account', { token: o.token });
    assert.equal(st.data.connected, true);
    assert.equal(st.data.usable, true);
    assert.match(st.data.accountId, /^acc_….{4}$/, 'the account id is masked');
    const text = JSON.stringify(st.body);
    for (const secret of [row.public_token, 'at_', 'rt_', CLIENT_SECRET]) assert.ok(!text.includes(secret), `the status never exposes ${secret}`);
    assert.ok((await db.query(`SELECT 1 FROM audit_logs WHERE action = 'PAYMENT_ACCOUNT_CONNECTED' AND entity_id = $1`, [row.id])).rows.length === 1, 'recorded in the activity log');
  });

  it('one Razorpay account can serve only one organisation, and the second attempt gives the tokens back', async () => {
    const a = await onboard('c4a');
    const b = await onboard('c4b');
    const { account } = await connect(a);
    fake.reset();
    const r = await connect(b, account);
    assert.match(r.cb.location, /payments=error&reason=account_in_use/);
    assert.equal(await accountRow(b.orgId), undefined);
    assert.equal(fake.callsTo('POST', /^\/revoke$/).length, 1, 'the new tokens are revoked at Razorpay');
  });

  it('another organisation cannot see or disconnect this restaurant\'s connection', async () => {
    const a = await onboard('c5a');
    const b = await onboard('c5b');
    await connect(a);
    assert.equal((await call('GET', '/payments/account', { token: b.token })).data.connected, false);
    assert.equal((await call('DELETE', '/payments/connect', { token: b.token })).status, 404);
    assert.equal((await accountRow(a.orgId)).status, 'CONNECTED');
  });
});

describe('Who may pay online: outlet switch, connection and the public menu agree', () => {
  it('online payment is OFF until the owner connects AND switches it on for the outlet', async () => {
    const o = await onboard('o1');
    assert.equal(await onlineFlag(o.slug), false);
    await connect(o);
    assert.equal(await onlineFlag(o.slug), false, 'connected but the outlet switch is off');
    const refused = await call('POST', '/orders', { headers: { 'x-idempotency-key': idem() }, body: { restaurantSlug: o.slug, orderType: 'TAKEAWAY', customerName: 'G', consentAccepted: true, paymentMethod: 'ONLINE', items: [await firstItem(o.slug)] } });
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /not available/i);
    assert.equal((await setOnline(o)).status, 200);
    assert.equal(await onlineFlag(o.slug), true);
    const ord = await placeOrder(o);
    assert.equal((await orderRow(ord.id)).payment_method, 'ONLINE');
    assert.equal((await orderRow(ord.id)).payment_status, 'PENDING', 'choosing online does not pay anything');
    assert.equal((await setOnline(o, false)).status, 200);
    assert.equal(await onlineFlag(o.slug), false);
  });
});

describe('Paying an order online', () => {
  it('the amount is the stored order\'s total in paise, the guest gets the restaurant\'s PUBLIC token, and reopening reuses the Razorpay order', async () => {
    const o = await ready('p1');
    const ord = await placeOrder(o);
    const pub = (await accountRow(o.orgId)).public_token;
    fake.reset();
    // a browser that tries to name its own price: the extra fields are ignored or the request refused, never obeyed
    const sneaky = await call('POST', '/online-payments/create', { body: { orderId: ord.id, token: ord.token, amount: 1, amountPaise: 1, totalAmount: 1 } });
    assert.ok(sneaky.status === 200 || sneaky.status === 400, `got ${sneaky.status}`);
    for (const c of fake.callsTo('POST', /^\/v1\/orders$/)) assert.equal(c.body.amount, Math.round(ord.total * 100), 'Razorpay was only ever asked for the real total');
    fake.reset();
    const s = await startPay(ord);
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.data.keyId, pub);
    assert.equal(s.data.amountPaise, Math.round(ord.total * 100));
    const created = fake.callsTo('POST', /^\/v1\/orders$/);
    assert.ok(created.length <= 1, 'the order from the first call is reused');
    assert.equal(fake.orders.get(s.data.razorpayOrderId).amount, Math.round(ord.total * 100));
    const placed = fake.orders.get(s.data.razorpayOrderId);
    assert.equal(placed.currency, 'INR');
    assert.equal(placed.receipt, ord.id);
    assert.equal(placed.account, o.account, 'the Razorpay order lives on the RESTAURANT\'s account');
    assert.ok(!JSON.stringify(s.body).includes('at_'), 'the private access token never reaches the browser');
    const again = await startPay(ord);
    assert.equal(again.data.razorpayOrderId, s.data.razorpayOrderId);
    assert.equal(fake.orders.size, fake.orders.size);
    assert.equal([...fake.orders.values()].filter((x) => x.receipt === ord.id).length, 1, 'no second Razorpay order for the same order');
  });

  it('needs the order id AND its private tracking token; every other combination is the same 404', async () => {
    const o = await ready('p2');
    const ord = await placeOrder(o);
    const other = await placeOrder(o);
    for (const body of [{ orderId: ord.id, token: 'wrong' }, { orderId: ord.id, token: other.token }, { orderId: 'ORD-NOPE', token: ord.token }, { orderId: ord.id, token: '' }]) {
      const r = await call('POST', '/online-payments/create', { body });
      assert.ok([400, 404].includes(r.status), `${JSON.stringify(body)} -> ${r.status}`);
      assert.notEqual(r.status, 200);
    }
    assert.equal((await opRows(ord.id)).length, 0);
  });

  it('a confirmed payment marks the order paid ONCE: bill number, ONLINE method, audit; browser and webhook repeats add nothing', async () => {
    const o = await ready('p3');
    const ord = await placeOrder(o);
    const s = (await startPay(ord)).data;
    const pay = fake.pay(s.razorpayOrderId);
    const v = await verifyPay(ord, s.razorpayOrderId, pay);
    assert.equal(v.status, 200, JSON.stringify(v.body));
    assert.equal(v.data.paid, true);
    const row = await orderRow(ord.id);
    assert.equal(row.payment_status, 'PAID');
    assert.equal(row.payment_method, 'ONLINE');
    assert.ok(row.bill_number, 'a GST bill number was issued');
    assert.ok(row.settled_at);
    const [op] = await opRows(ord.id);
    assert.equal(op.status, 'CAPTURED');
    assert.equal(op.razorpay_payment_id, pay.id);
    assert.equal(op.method, 'upi');
    assert.equal(op.signature_valid, false, 'the browser signature did not check out against the client secret, which is recorded but is not what the decision rests on');
    // the same payment again, three ways
    assert.equal((await verifyPay(ord, s.razorpayOrderId, pay)).data.paid, true);
    const w = await webhook(paymentEvent('payment.captured', pay));
    assert.equal(w.status, 200);
    const w2 = await webhook(paymentEvent('order.paid', pay));
    assert.equal(w2.status, 200);
    assert.equal(Number((await db.query(`SELECT COUNT(*) FROM tax_documents WHERE order_id = $1 AND kind = 'BILL'`, [ord.id])).rows[0].count), 1, 'one bill');
    assert.equal(Number((await db.query(`SELECT COUNT(*) FROM audit_logs WHERE entity_id = $1 AND action = 'PAYMENT_MARKED_PAID'`, [ord.id])).rows[0].count), 1, 'one "marked paid" record');
    assert.equal((await opRows(ord.id)).length, 1);
    // the guest's tracking page no longer offers to pay
    const view = await call('GET', `/orders/${ord.id}?token=${ord.token}`);
    assert.equal(view.data.paymentStatus, 'PAID');
    assert.equal(view.data.onlinePayment.available, false);
  });

  it('the guest\'s tracking page offers online payment while the order is open and unpaid', async () => {
    const o = await ready('p4');
    const ord = await placeOrder(o, 'PAY_AT_COUNTER');
    const view = await call('GET', `/orders/${ord.id}?token=${ord.token}`);
    assert.equal(view.data.onlinePayment.available, true, 'a counter order can still be paid online');
    const s = (await startPay(ord)).data;
    await verifyPay(ord, s.razorpayOrderId, fake.pay(s.razorpayOrderId));
    assert.equal((await orderRow(ord.id)).payment_method, 'ONLINE', 'the order records how it was actually paid');
    assert.equal((await orderRow(ord.id)).payment_status, 'PAID');
  });

  it('forged or wrong confirmations change nothing: unknown payment, someone else\'s payment, wrong amount, failed, not captured yet', async () => {
    const o = await ready('p5');
    const ord = await placeOrder(o);
    const s = (await startPay(ord)).data;
    const unchanged = async (why) => { assert.equal((await orderRow(ord.id)).payment_status, 'PENDING', why); assert.equal((await opRows(ord.id))[0].status, 'CREATED', why); };
    assert.equal((await verifyPay(ord, s.razorpayOrderId, { id: 'pay_doesnotexist1' })).status, 400, 'Razorpay has no such payment');
    await unchanged('unknown payment id');
    assert.equal((await verifyPay(ord, s.razorpayOrderId, { id: 'nonsense' })).status, 400);
    // a real captured payment, but for a DIFFERENT Razorpay order of the same merchant
    const otherOrd = await placeOrder(o);
    const other = (await startPay(otherOrd)).data;
    const theirs = fake.pay(other.razorpayOrderId);
    assert.equal((await verifyPay(ord, s.razorpayOrderId, theirs)).status, 400);
    await unchanged('payment of another order');
    assert.equal((await orderRow(otherOrd.id)).payment_status, 'PENDING');
    // right order, wrong amount
    const wrong = fake.pay(s.razorpayOrderId, { amount: 100 });
    const r = await verifyPay(ord, s.razorpayOrderId, wrong);
    assert.equal(r.data.paid, false);
    await unchanged('wrong amount');
    assert.ok((await db.query(`SELECT 1 FROM platform_events WHERE organization_id = $1 AND severity = 'CRITICAL'`, [o.orgId])).rows.length >= 1, 'an operator is told about an amount mismatch');
    // a failed attempt leaves the Razorpay order open for another try
    const failed = fake.pay(s.razorpayOrderId, { status: 'failed' });
    const f = await verifyPay(ord, s.razorpayOrderId, failed);
    assert.equal(f.data.paid, false);
    await unchanged('failed attempt');
    // not captured yet: pending
    const pending = fake.pay(s.razorpayOrderId, { status: 'created' });
    assert.equal((await verifyPay(ord, s.razorpayOrderId, pending)).data.pending, true);
    await unchanged('not captured yet');
    // an authorized payment is captured by us, then marks the order paid
    const auth = fake.pay(s.razorpayOrderId, { status: 'authorized' });
    fake.reset();
    const a = await verifyPay(ord, s.razorpayOrderId, auth);
    assert.equal(fake.callsTo('POST', /capture$/).length, 1);
    assert.equal(a.data.paid, true);
    assert.equal((await orderRow(ord.id)).payment_status, 'PAID');
  });

  it('Razorpay refusing the order (e.g. account not activated) is a plain message, not a crash, and leaves the order alone', async () => {
    const o = await ready('p6');
    const ord = await placeOrder(o);
    fake.rejectNextOrder = true;
    const r = await startPay(ord);
    assert.equal(r.status, 502);
    assert.match(r.body.message, /not available right now/i);
    assert.ok(!/activated/.test(JSON.stringify(r.body)), 'the gateway\'s wording stays in the log');
    assert.equal((await orderRow(ord.id)).payment_status, 'PENDING');
    assert.equal((await startPay(ord)).status, 200, 'and the next try works');
  });
});

describe('Webhooks from Razorpay', () => {
  it('an unsigned or wrongly signed webhook is rejected; a genuine one for a guest who closed the tab marks the order paid; a repeat is a no-op', async () => {
    const o = await ready('w1');
    const ord = await placeOrder(o);
    const s = (await startPay(ord)).data;
    const pay = fake.pay(s.razorpayOrderId);
    const ev = paymentEvent('payment.captured', pay);
    assert.equal((await webhook(ev, 'evt_bad', 'a'.repeat(64))).status, 401);
    assert.equal((await webhook(ev, 'evt_bad2', '')).status, 401);
    assert.equal((await orderRow(ord.id)).payment_status, 'PENDING');
    const id = `evt_${crypto.randomBytes(5).toString('hex')}`;
    assert.equal((await webhook(ev, id)).status, 200);
    assert.equal((await orderRow(ord.id)).payment_status, 'PAID');
    const dup = await webhook(ev, id);
    assert.equal(dup.status, 200);
    assert.equal(dup.data.status, 'duplicate');
    assert.equal(Number((await db.query(`SELECT COUNT(*) FROM audit_logs WHERE entity_id = $1 AND action = 'PAYMENT_MARKED_PAID'`, [ord.id])).rows[0].count), 1);
    const ledger = (await db.query(`SELECT status FROM webhook_events WHERE provider = 'razorpay_partner' AND event_id = $1`, [id])).rows.map((r) => r.status);
    assert.ok(ledger.includes('PROCESSED'));
  });

  it('a payment that did not start in Pangat, or names another merchant\'s account, is ignored', async () => {
    const o = await ready('w2');
    const ord = await placeOrder(o);
    const s = (await startPay(ord)).data;
    const pay = fake.pay(s.razorpayOrderId);
    const wrongAccount = { ...paymentEvent('payment.captured', pay), account_id: 'acc_someoneelse01' };
    assert.equal((await webhook(wrongAccount)).data.status, 'ignored_wrong_account');
    assert.equal((await orderRow(ord.id)).payment_status, 'PENDING');
    const stranger = paymentEvent('payment.captured', { id: 'pay_notours00001', order_id: 'order_notours00001', amount: 100, currency: 'INR', status: 'captured', method: 'upi', account: o.account });
    assert.equal((await webhook(stranger)).data.status, 'ignored_not_ours');
  });

  it('a payment.failed webhook records why but never marks anything paid', async () => {
    const o = await ready('w3');
    const ord = await placeOrder(o);
    const s = (await startPay(ord)).data;
    const p = fake.pay(s.razorpayOrderId, { status: 'failed' });
    const ev = paymentEvent('payment.failed', p);
    ev.payload.payment.entity.error_description = 'Payment processing cancelled by user';
    assert.equal((await webhook(ev)).status, 200);
    const [op] = await opRows(ord.id);
    assert.equal(op.status, 'CREATED');
    assert.match(op.failure_reason, /cancelled by user/);
    assert.equal((await orderRow(ord.id)).payment_status, 'PENDING');
  });
});

describe('Money that arrives when the order can no longer take it is sent back automatically', () => {
  it('a payment captured after the order was cancelled is refunded, the order stays cancelled and unpaid, and an operator hears about it', async () => {
    const o = await ready('r1');
    const ord = await placeOrder(o);
    const s = (await startPay(ord)).data; // the guest has the payment window open...
    assert.equal((await call('POST', `/orders/${ord.id}/cancel`, { token: o.token, body: { reason: 'kitchen is out of stock' } })).status, 201);
    const pay = fake.pay(s.razorpayOrderId); // ...and pays anyway
    fake.reset();
    const v = await verifyPay(ord, s.razorpayOrderId, pay);
    assert.equal(v.data.paid, false);
    assert.equal((await orderRow(ord.id)).payment_status, 'FAILED', 'the cancelled order was never marked paid');
    const refunds = fake.callsTo('POST', /refund$/);
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].body.amount, Math.round(ord.total * 100));
    assert.match(refunds[0].idem, /^[A-Za-z0-9_-]{10,}$/, 'Razorpay\'s idempotency header is a valid key');
    const [op] = await opRows(ord.id);
    assert.equal(op.status, 'REFUNDED');
    assert.equal(Number(op.refunded_paise), Math.round(ord.total * 100));
    assert.ok((await db.query(`SELECT 1 FROM platform_events WHERE organization_id = $1 AND title LIKE '%refunded automatically%'`, [o.orgId])).rows.length === 1);
    // the same payment arriving again (webhook) does not refund twice
    await webhook(paymentEvent('payment.captured', pay));
    assert.equal(fake.callsTo('POST', /refund$/).length, 1);
  });

  it('a second payment for an order that is already paid (counter or online) is refunded, never kept', async () => {
    const o = await ready('r2');
    const ord = await placeOrder(o);
    const s = (await startPay(ord)).data;
    assert.equal((await call('PATCH', `/orders/${ord.id}/mark-paid`, { token: o.token })).status, 200, 'the cashier takes cash first');
    const pay = fake.pay(s.razorpayOrderId);
    fake.reset();
    const v = await verifyPay(ord, s.razorpayOrderId, pay);
    assert.equal(v.data.paid, false);
    assert.equal(fake.callsTo('POST', /refund$/).length, 1);
    assert.equal((await orderRow(ord.id)).payment_status, 'PAID');
    assert.equal((await orderRow(ord.id)).payment_method, 'PAY_AT_COUNTER', 'cash is recorded as cash, whatever the guest first chose, and the late online payment does not overwrite it');
    assert.equal((await opRows(ord.id))[0].status, 'REFUNDED');
    assert.equal(Number((await db.query(`SELECT COUNT(*) FROM tax_documents WHERE order_id = $1 AND kind = 'BILL'`, [ord.id])).rows[0].count), 1);
  });
});

describe('Refunding an online payment through Razorpay', () => {
  async function paidOnline(tag) {
    const o = await ready(tag);
    const ord = await placeOrder(o);
    const s = (await startPay(ord)).data;
    const pay = fake.pay(s.razorpayOrderId);
    await verifyPay(ord, s.razorpayOrderId, pay);
    assert.equal((await orderRow(ord.id)).payment_status, 'PAID');
    return { o, ord, pay };
  }
  const cancel = (o, ord) => call('POST', `/orders/${ord.id}/cancel`, { token: o.token, body: { reason: 'customer left' } });
  const refund = (o, ord, body) => call('POST', `/orders/${ord.id}/refund`, { token: o.token, body: { refundMethod: 'RAZORPAY', reason: 'order refunded', idempotencyKey: idem(), ...body } });

  it('refunds to the customer through the restaurant\'s Razorpay, issues one credit note, and a retry with the same key is the same refund', async () => {
    const { o, ord } = await paidOnline('f1');
    await cancel(o, ord);
    assert.equal((await orderRow(ord.id)).payment_status, 'REFUND_PENDING');
    const key = idem();
    fake.reset();
    const r1 = await refund(o, ord, { idempotencyKey: key });
    assert.equal(r1.status, 201, JSON.stringify(r1.body));
    assert.equal((await orderRow(ord.id)).payment_status, 'REFUNDED');
    assert.equal(fake.callsTo('POST', /refund$/).length, 1);
    assert.equal(fake.callsTo('POST', /refund$/)[0].body.amount, Math.round(ord.total * 100));
    const r2 = await refund(o, ord, { idempotencyKey: key });
    assert.equal(r2.status, 201, 'a retry is accepted');
    assert.equal(Number((await db.query('SELECT COUNT(*) FROM order_refunds WHERE order_id = $1', [ord.id])).rows[0].count), 1, 'one refund');
    assert.equal(Number((await db.query(`SELECT COUNT(*) FROM tax_documents WHERE order_id = $1 AND kind = 'CREDIT_NOTE'`, [ord.id])).rows[0].count), 1, 'one credit note');
    const row = (await db.query('SELECT method, provider_reference FROM order_refunds WHERE order_id = $1', [ord.id])).rows[0];
    assert.equal(row.method, 'RAZORPAY');
    assert.match(row.provider_reference, /^rfnd_/);
    const [op] = await opRows(ord.id);
    assert.equal(op.status, 'REFUNDED');
    assert.equal(Number(op.refunded_paise), Math.round(ord.total * 100));
    assert.equal(Number((await db.query('SELECT COUNT(*) FROM order_payment_refunds WHERE order_payment_id = $1', [op.id])).rows[0].count), 1);
  });

  it('a partial refund works, cannot exceed what is left, and an order paid another way cannot be refunded through Razorpay', async () => {
    const { o, ord } = await paidOnline('f2');
    await cancel(o, ord);
    const total = Math.round(ord.total * 100) / 100;
    const half = Math.floor(total * 50) / 100;
    const p1 = await refund(o, ord, { amount: half });
    assert.equal(p1.status, 201, JSON.stringify(p1.body));
    assert.equal((await orderRow(ord.id)).payment_status, 'PARTIALLY_REFUNDED');
    assert.equal((await refund(o, ord, { amount: total })).status, 400, 'more than what is left');
    const rest = await refund(o, ord, { amount: Math.round((total - half) * 100) / 100 });
    assert.equal(rest.status, 201, JSON.stringify(rest.body));
    assert.equal((await orderRow(ord.id)).payment_status, 'REFUNDED');
    // paid at the counter: no online payment exists
    const cash = await placeOrder(o, 'PAY_AT_COUNTER');
    await call('PATCH', `/orders/${cash.id}/mark-paid`, { token: o.token });
    await cancel(o, cash);
    const bad = await refund(o, cash, {});
    assert.equal(bad.status, 400);
    assert.match(bad.body.message, /not paid online/i);
    assert.equal(Number((await db.query('SELECT COUNT(*) FROM order_refunds WHERE order_id = $1', [cash.id])).rows[0].count), 0);
  });

  it('a refund made in the restaurant\'s own Razorpay dashboard is noticed and the order is flagged so the credit note can be recorded', async () => {
    const { o, ord, pay } = await paidOnline('f3');
    const ev = { entity: 'event', account_id: o.account, event: 'refund.processed', contains: ['refund'], payload: { refund: { entity: { id: `rfnd_dash_${run}`, payment_id: pay.id, amount: Math.round(ord.total * 100), status: 'processed' } } } };
    assert.equal((await webhook(ev)).status, 200);
    assert.equal((await orderRow(ord.id)).payment_status, 'REFUND_PENDING');
    assert.ok((await db.query(`SELECT 1 FROM audit_logs WHERE entity_id = $1 AND action = 'ONLINE_REFUND_DETECTED'`, [ord.id])).rows.length === 1);
    assert.equal((await webhook(ev)).status, 200, 'the same refund announced again');
    assert.equal(Number((await db.query('SELECT COUNT(*) FROM order_payment_refunds WHERE razorpay_refund_id = $1', [`rfnd_dash_${run}`])).rows[0].count), 1, 'counted once');
    // the owner then records it (GATEWAY_VERIFIED) and the credit note is issued
    const rec = await call('POST', `/orders/${ord.id}/refund`, { token: o.token, body: { refundMethod: 'GATEWAY_VERIFIED', reason: 'refunded in Razorpay dashboard', idempotencyKey: idem(), providerReference: `rfnd_dash_${run}` } });
    assert.equal(rec.status, 201, JSON.stringify(rec.body));
    assert.equal((await orderRow(ord.id)).payment_status, 'REFUNDED');
  });
});

describe('Tokens: refresh, rotation, expiry and revocation', () => {
  it('a token that is about to expire is refreshed before use; the rotated pair is stored; concurrent payments refresh exactly once', async () => {
    const o = await ready('t1');
    const before = await accountRow(o.orgId);
    await db.query(`UPDATE restaurant_payment_accounts SET access_expires_at = now() + interval '3 days' WHERE organization_id = $1`, [o.orgId]);
    const orders = [await placeOrder(o), await placeOrder(o), await placeOrder(o)];
    fake.refreshes = 0;
    const res = await Promise.all(orders.map(startPay));
    assert.ok(res.every((r) => r.status === 200), JSON.stringify(res.map((r) => r.body)));
    assert.equal(fake.refreshes, 1, 'three simultaneous payments, one refresh (a second would have used a dead refresh token)');
    const after = await accountRow(o.orgId);
    assert.notEqual(after.access_token_enc, before.access_token_enc);
    assert.notEqual(after.refresh_token_enc, before.refresh_token_enc);
    assert.ok(new Date(after.access_expires_at) > new Date(Date.now() + 80 * 86400e3));
    assert.equal(after.status, 'CONNECTED');
  });

  it('when Razorpay rejects the access token (401) the call refreshes once and succeeds', async () => {
    const o = await ready('t2');
    const row = await accountRow(o.orgId);
    for (const [k, v] of fake.access) if (v.account === o.account) v.expired = true; // Razorpay now says "invalid"
    const ord = await placeOrder(o);
    fake.refreshes = 0;
    const r = await startPay(ord);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(fake.refreshes, 1);
    assert.notEqual((await accountRow(o.orgId)).access_token_enc, row.access_token_enc);
  });

  it('when the refresh token is dead the restaurant is asked to reconnect, nothing is charged, ordering is unaffected', async () => {
    const o = await ready('t3');
    for (const [k, v] of fake.refresh) if (v.account === o.account) v.used = true; // revoked / expired at Razorpay
    for (const [k, v] of fake.access) if (v.account === o.account) v.expired = true;
    const ord = await placeOrder(o);
    const r = await startPay(ord);
    assert.equal(r.status, 409);
    assert.equal(r.code ?? r.body?.code, 'ONLINE_RECONNECT_REQUIRED');
    const st = (await call('GET', '/payments/account', { token: o.token })).data;
    assert.equal(st.status, 'ERROR');
    assert.equal(st.needsReconnect, true);
    assert.equal(st.usable, false);
    assert.equal(await onlineFlag(o.slug), false, 'guests are no longer offered online payment');
    assert.equal((await orderRow(ord.id)).payment_status, 'PENDING');
    assert.equal((await placeOrder(o, 'PAY_AT_COUNTER')).total > 0, true, 'counter ordering carries on');
    // reconnecting fixes it
    const again = await connect(o, o.account);
    assert.match(again.cb.location, /payments=connected/);
    assert.equal((await call('GET', '/payments/account', { token: o.token })).data.usable, true);
    assert.equal(await onlineFlag(o.slug), true);
  });

  it('disconnecting revokes the tokens at Razorpay, wipes them here and switches online payment off', async () => {
    const o = await ready('t4');
    fake.reset();
    const d = await call('DELETE', '/payments/connect', { token: o.token });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal(fake.callsTo('POST', /^\/revoke$/).length, 2, 'access and refresh token');
    const row = await accountRow(o.orgId);
    assert.equal(row.status, 'REVOKED');
    assert.equal(row.access_token_enc, null);
    assert.equal(row.refresh_token_enc, null);
    assert.equal(row.public_token, null);
    assert.equal(await onlineFlag(o.slug), false);
    const ord = await placeOrder(o, 'PAY_AT_COUNTER');
    assert.equal((await startPay(ord)).status, 400);
    assert.equal((await call('DELETE', '/payments/connect', { token: o.token })).status, 404, 'already disconnected');
  });

  it('the restaurant removing Pangat from its Razorpay dashboard (a webhook) switches online payment off, with a platform alert', async () => {
    const o = await ready('t5');
    const ev = { entity: 'event', account_id: o.account, event: 'account.app.authorization_revoked', contains: [], created_at: Math.floor(Date.now() / 1000) };
    assert.equal((await webhook(ev)).status, 200);
    const row = await accountRow(o.orgId);
    assert.equal(row.status, 'REVOKED');
    assert.equal(row.access_token_enc, null);
    assert.equal(await onlineFlag(o.slug), false);
    assert.ok((await db.query(`SELECT 1 FROM platform_events WHERE organization_id = $1 AND title LIKE '%disconnected%'`, [o.orgId])).rows.length === 1);
    assert.equal((await webhook({ ...ev, account_id: 'acc_unknownacct001' })).data.status, 'unknown_account');
  });

  it('Razorpay\'s account status webhooks are recorded; suspended and rejected raise an alert', async () => {
    const o = await ready('t6');
    for (const [event, expected] of [['account.under_review', 'under_review'], ['account.needs_clarification', 'needs_clarification'], ['account.activated', 'activated'], ['account.suspended', 'suspended']]) {
      assert.equal((await webhook({ entity: 'event', account_id: o.account, event, contains: ['account'], payload: {} })).status, 200);
      assert.equal((await accountRow(o.orgId)).activation_status, expected);
    }
    assert.ok((await db.query(`SELECT 1 FROM platform_events WHERE organization_id = $1 AND title LIKE '%suspended%'`, [o.orgId])).rows.length === 1);
    assert.equal((await webhook({ entity: 'event', account_id: o.account, event: 'product.payment_gateway.activated', contains: ['merchant_product'], payload: {} })).status, 200);
    assert.equal((await accountRow(o.orgId)).activation_status, 'activated');
  });
});

describe('Platform controls', () => {
  it('the platform kill switch turns online payment off everywhere at once', async () => {
    const o = await ready('k1');
    assert.equal(await onlineFlag(o.slug), true);
    const put = (v) => call('PUT', '/admin/settings', { token: ADMIN.token, body: { changes: { 'payments.onlineEnabled': v } } });
    assert.equal((await put(false)).status, 200);
    try {
      for (let i = 0; i < 40 && (await onlineFlag(o.slug)); i++) await new Promise((r) => setTimeout(r, 500));
      assert.equal(await onlineFlag(o.slug), false);
      const ord = await placeOrder(o, 'PAY_AT_COUNTER');
      assert.equal((await startPay(ord)).status, 400);
      assert.equal((await call('POST', '/payments/connect', { token: o.token })).status, 503, 'no new connections either');
    } finally {
      assert.equal((await put(null)).status, 200);
    }
  });

  it('the partner credentials are Super Admin settings, and secrets are stored encrypted and never listed', async () => {
    const list = await call('GET', '/admin/settings', { token: ADMIN.token });
    assert.equal(list.status, 200);
    const text = JSON.stringify(list.body);
    for (const key of ['gateway.partnerClientId', 'gateway.partnerClientSecret', 'gateway.partnerRedirectUri', 'gateway.partnerWebhookSecret', 'gateway.partnerMode', 'payments.onlineEnabled']) assert.ok(text.includes(key), key);
    assert.ok(!text.includes(CLIENT_SECRET) && !text.includes(WH_SECRET), 'secrets from the environment are never echoed');
  });

  it('the owner can list recent online payments, only their own', async () => {
    const o = await ready('k2');
    const ord = await placeOrder(o);
    const s = (await startPay(ord)).data;
    await verifyPay(ord, s.razorpayOrderId, fake.pay(s.razorpayOrderId));
    const mine = await call('GET', '/online-payments', { token: o.token });
    assert.equal(mine.status, 200);
    assert.equal(mine.data.length, 1);
    assert.equal(mine.data[0].orderId, ord.id);
    assert.equal(mine.data[0].status, 'CAPTURED');
    // a manager sees their own outlet's payments (and only that outlet's: the query is filtered by their outlet)
    const hire = await call('POST', `/restaurants/${o.outlet.id}/staff`, { token: o.token, body: { name: 'Mgr', email: `mgr2-vp-${run}@example.com`, password: PW, role: 'STORE_MANAGER' } });
    assert.equal(hire.status, 201, JSON.stringify(hire.body));
    const first = await login(`mgr2-vp-${run}@example.com`);
    const mt = (await call('POST', '/auth/change-password', { token: first.data.accessToken, body: { currentPassword: PW, newPassword: `${PW}-2` } })).data.accessToken;
    const mgrList = await call('GET', '/online-payments', { token: mt });
    assert.equal(mgrList.status, 200, JSON.stringify(mgrList.body));
    assert.equal(mgrList.data.length, 1);
    // the same outlet's payment seen with an outlet filter that matches nothing returns nothing: prove the filter really applies
    const [{ id: fakeOutlet }] = (await db.query('SELECT gen_random_uuid() AS id')).rows;
    await db.query('UPDATE order_payments SET restaurant_id = $2 WHERE order_id = $1', [ord.id, fakeOutlet]);
    assert.equal((await call('GET', '/online-payments', { token: mt })).data.length, 0, 'a manager does not see another outlet\'s payments');
    assert.equal((await call('GET', '/online-payments', { token: o.token })).data.length, 0, 'the owner query joins outlets, so an orphaned row is not listed either');
    await db.query('UPDATE order_payments SET restaurant_id = $2 WHERE order_id = $1', [ord.id, o.outlet.id]);
    assert.equal((await call('GET', '/online-payments', { token: o.token })).data.length, 1);
    const other = await onboard('k2b');
    assert.equal((await call('GET', '/online-payments', { token: other.token })).data.length, 0);
    assert.equal((await call('GET', '/online-payments', {})).status, 401);
  });
});
