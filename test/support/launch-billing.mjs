/**
 * A real API process pointed at a FAKE Razorpay started here (nothing ever talks to Razorpay), for test/launch-billing*.e2e.test.mjs.
 * Deliveries are shaped like the real ones: the subscription and payment entities carry the notes we set, the body has NO event id
 * (Razorpay sends it in the x-razorpay-event-id header) and `created_at` says when the event happened.
 */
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
const API_PORT = Number(process.env.RZP_TEST_API_PORT || 4310);
const FAKE_PORT = Number(process.env.RZP_TEST_FAKE_PORT || 4311);
const API = `http://localhost:${API_PORT}/api/v1`;
const KEY_ID = 'rzp_test_AbCd1234EfGh56';
const KEY_SECRET = 'fake_key_secret_for_tests_only';
const WH_SECRET = 'whsec_checkout_test';
export const run = crypto.randomBytes(3).toString('hex');
export const PW = 'Str0ng-pass-1';
export const db = new pg.Client({ connectionString: DB });

// ── A fake Razorpay: just enough of plans, subscriptions and payments, recording every call it gets ──────────
export const fake = {
  plans: new Map(), subs: new Map(), payments: new Map(), calls: [], n: 0, failNext: null,
  /** Subscriptions Razorpay refuses to cancel for now */
  refuseCancel: new Set(),
  refusal: [500, 'We are facing some trouble completing your request at the moment'],
  reset() { this.calls.length = 0; },
  callsTo(method, re) { return this.calls.filter((c) => c.method === method && re.test(c.path)); },
};
const fakeServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const json = body ? JSON.parse(body) : {};
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.replace(/^\/v1/, '');
    fake.calls.push({ method: req.method, path: p, body: json, auth: req.headers.authorization });
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const expectAuth = 'Basic ' + Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64');
    if (req.headers.authorization !== expectAuth) return send(401, { error: { description: 'Authentication failed' } });
    if (fake.failNext) { const f = fake.failNext; fake.failNext = null; return send(f, { error: { description: 'Injected failure' } }); }
    let m;
    if (req.method === 'POST' && p === '/plans') {
      const id = `plan_f${run}_${++fake.n}`;
      fake.plans.set(id, { id, period: json.period, interval: json.interval, item: json.item, notes: json.notes });
      return send(200, fake.plans.get(id));
    }
    if (req.method === 'GET' && (m = p.match(/^\/plans\/(.+)$/))) return fake.plans.has(m[1]) ? send(200, fake.plans.get(m[1])) : send(400, { error: { description: 'The id provided does not exist' } });
    if (req.method === 'POST' && p === '/subscriptions') {
      if (!fake.plans.has(json.plan_id)) return send(400, { error: { description: 'The requested URL was not found on the server' } });
      const id = `sub_f${run}_${++fake.n}`;
      fake.subs.set(id, { id, plan_id: json.plan_id, status: 'created', notes: json.notes, start_at: json.start_at ?? null, total_count: json.total_count });
      return send(200, { id, status: 'created', short_url: `https://rzp.io/i/${id}` });
    }
    if (req.method === 'GET' && (m = p.match(/^\/subscriptions\/([^/]+)$/))) {
      const s = fake.subs.get(m[1]);
      if (!s) return send(400, { error: { description: 'not found' } });
      const now = Math.floor(Date.now() / 1000);
      return send(200, { ...s, status: s.status === 'cancelled' ? 'cancelled' : 'active', paid_count: 1, current_start: now, current_end: now + 30 * 86400 });
    }
    if (req.method === 'POST' && (m = p.match(/^\/subscriptions\/([^/]+)\/cancel$/))) {
      if (fake.refuseCancel.has(m[1])) return send(fake.refusal[0], { error: { description: fake.refusal[1] } });
      if (fake.subs.get(m[1])?.status === 'cancelled') return send(400, { error: { description: 'Subscription is not cancellable in cancelled status.' } });
      if (fake.subs.get(m[1])) fake.subs.get(m[1]).status = 'cancelled';
      return send(200, { id: m[1], status: 'cancelled' });
    }
    if (req.method === 'PATCH' && (m = p.match(/^\/subscriptions\/([^/]+)$/))) { const s = fake.subs.get(m[1]); if (s) s.plan_id = json.plan_id; return send(200, { id: m[1], plan_id: json.plan_id }); }
    if (req.method === 'GET' && (m = p.match(/^\/payments\/(.+)$/))) {
      const pay = fake.payments.get(m[1]);
      if (!pay) return send(400, { error: { description: 'payment not found' } });
      const sub = fake.subs.get(pay.sub);
      return send(200, { id: m[1], status: pay.status ?? 'captured', method: 'upi', amount: pay.amount ?? fake.plans.get(sub.plan_id).item.amount, currency: 'INR' });
    }
    return send(404, { error: { description: `fake razorpay: no route ${req.method} ${p}` } });
  });
});

let apiProc;
let apiLog = '';
export async function call(method, p, { token, body, headers = {}, raw } = {}) {
  const res = await fetch(API + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: method === 'GET' ? undefined : (raw ?? (body === undefined ? undefined : JSON.stringify(body))),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  if (Array.isArray(json?.message)) json.message = json.message.join(' '); // the API lists validation messages
  return { status: res.status, body: json, data: json?.data, code: json?.code ?? json?.error?.code };
}
export const login = (email, password = PW) => call('POST', '/auth/login', { body: { email, password } });
export let ADMIN;
export const onboard = async (tag) => {
  const r = await call('POST', '/auth/onboard', { body: { brandName: `Brand ${tag}`, ownerFullName: `Owner ${tag}`, mobileNumber: '9876500001', email: `o-${tag}-${run}@example.com`, password: PW, outletName: `Outlet ${tag}`, slug: `rz-${tag}-${run}`, upiVpa: 'shop@upi', gstPercentage: 5, menuPreset: 'pune_cafe', teamMode: 'solo', kitchenPin: '2468', indoorTableCount: 1, outdoorTableCount: 0 } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { token: r.data.accessToken, orgId: r.data.organization.id, outlet: r.data.outlet, slug: `rz-${tag}-${run}` };
};
/** Put an organisation on a plan in a given state, with a period ending `days` from now. */
export const setSub = (orgId, planCode, { status = 'ACTIVE', days = 30, gateway = null } = {}) =>
  db.query(
    `UPDATE organization_subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE code = $2), status = $3, current_period_start = now() - interval '1 day',
            current_period_end = now() + ($4 || ' days')::interval, grace_period_ends_at = NULL, cancel_at_period_end = false, trial_ends_at = NULL,
            razorpay_subscription_id = $5, source = $6 WHERE organization_id = $1`,
    [orgId, planCode, status, String(days), gateway, gateway ? 'GATEWAY' : 'MANUAL'],
  );
export const subRow = async (orgId) => (await db.query('SELECT s.*, p.code AS plan_code FROM organization_subscriptions s JOIN subscription_plans p ON p.id = s.plan_id WHERE organization_id = $1 ORDER BY s.created_at DESC LIMIT 1', [orgId])).rows[0];
export const invoices = async (orgId) => (await db.query('SELECT * FROM subscription_invoices WHERE organization_id = $1 ORDER BY created_at', [orgId])).rows;
export const mine = async (o) => (await call('GET', '/subscriptions/my-subscription', { token: o.token })).data;
export const makePlan = async (code, price, extra = {}) => {
  const r = await call('POST', '/subscriptions/admin/plans', { token: ADMIN.token, body: { code, name: `Test ${code}`, billingInterval: 'MONTHLY', basePrice: price, features: ['QR_ORDERING', 'KDS'], maxOutlets: 1, maxTablesPerOutlet: 10, maxStaffPerOutlet: 3, ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
};
export const makeCoupon = async (code, extra = {}) => {
  const r = await call('POST', '/subscriptions/admin/coupons', { token: ADMIN.token, body: { code, discountType: 'PERCENT', discountValue: 25, duration: 'ONCE', ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
};
export const startCheckout = (o, planCode, couponCode) => call('POST', '/subscriptions/checkout', { token: o.token, body: { planCode, ...(couponCode ? { couponCode } : {}) } });
const checkoutSig = (pay, sub) => crypto.createHmac('sha256', KEY_SECRET).update(`${pay}|${sub}`).digest('hex');
/** A successful payment in the Razorpay window: what the browser gets back. */
export const pay = (co, { amount, status } = {}) => {
  const payId = `pay_f${run}_${++fake.n}`;
  fake.payments.set(payId, { sub: co.razorpaySubscriptionId, amount, status });
  return { razorpay_payment_id: payId, razorpay_subscription_id: co.razorpaySubscriptionId, razorpay_signature: checkoutSig(payId, co.razorpaySubscriptionId) };
};
export const verify = (o, body) => call('POST', '/subscriptions/checkout/verify', { token: o.token, body });

const secs = (d) => Math.floor(new Date(d).getTime() / 1000);
/** Build a delivery exactly as Razorpay does. `at` = when the event happened. */
export function delivery(event, subId, { payId, amount, start = new Date(), days = 30, at = new Date(), refund } = {}) {
  const s = fake.subs.get(subId);
  const notes = s?.notes ?? {};
  const payload = {};
  if (subId) payload.subscription = { entity: { id: subId, entity: 'subscription', plan_id: s?.plan_id, status: event.split('.')[1], current_start: secs(start), current_end: secs(start) + days * 86400, notes } };
  if (payId) payload.payment = { entity: { id: payId, entity: 'payment', amount: amount ?? fake.plans.get(s.plan_id).item.amount, currency: 'INR', method: 'upi', notes: {} } };
  if (refund) payload.refund = { entity: refund };
  return { raw: JSON.stringify({ entity: 'event', account_id: 'acc_test', event, contains: Object.keys(payload), payload, created_at: secs(at) }), id: `ev${crypto.randomBytes(7).toString('hex')}` };
}
export const send = (d, { signature, id = d.id } = {}) =>
  call('POST', '/subscriptions/webhook/razorpay', { raw: d.raw, headers: { 'x-razorpay-signature': signature ?? crypto.createHmac('sha256', WH_SECRET).update(d.raw).digest('hex'), ...(id ? { 'x-razorpay-event-id': id } : {}) } });

export async function start() {
  await new Promise((r) => fakeServer.listen(FAKE_PORT, r));
  await db.connect();
  apiProc = spawn('node', [path.join(__dirname, '../../dist/main.js')], {
    env: { ...process.env, DATABASE_URL: DB, NODE_ENV: 'development', PORT: String(API_PORT), THROTTLE_DISABLED: 'true', PLATFORM_BOOTSTRAP_SECRET: 'bootstrapsecret1234567', RAZORPAY_WEBHOOK_SECRET: WH_SECRET, RAZORPAY_KEY_ID: KEY_ID, RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_API_BASE: `http://localhost:${FAKE_PORT}/v1`, JOBS_DISABLED: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  apiProc.stdout.on('data', (d) => (apiLog += d));
  apiProc.stderr.on('data', (d) => (apiLog += d));
  let up = false;
  for (let i = 0; i < 90 && !up; i++) { up = await fetch(`http://localhost:${API_PORT}/health`).then((r) => r.ok).catch(() => false); if (!up) await new Promise((r) => setTimeout(r, 1000)); }
  assert.ok(up, `API did not boot:\n${apiLog.slice(-3000)}`);
  // A re-run on the same throwaway database: Razorpay plans made by an earlier run only exist in THAT run's fake Razorpay
  await db.query('DELETE FROM razorpay_plan_variants');
  await db.query("UPDATE subscription_plans SET razorpay_plan_id = NULL WHERE razorpay_plan_id LIKE 'plan_f%'");
  await db.query(`INSERT INTO platform_settings (key, value, is_secret, updated_by, updated_at) VALUES ('general.selfSignupEnabled', 'true'::jsonb, false, 'test-harness', now()) ON CONFLICT (key) DO UPDATE SET value = 'true'::jsonb`);
  for (let i = 0; i < 40; i++) { const r = await fetch(`${API}/platform/config`).then((x) => x.json()).catch(() => null); if (r?.data?.selfSignupEnabled === true) break; await new Promise((r2) => setTimeout(r2, 1000)); }
  const email = `root-rz-${run}@pangat.test`;
  const { default: bcrypt } = await import('bcrypt');
  await db.query(`INSERT INTO staff (name, email, password_hash, role, is_platform_admin, platform_role) VALUES ('Root RZ', $1, $2, 'PLATFORM_SUPER_ADMIN', true, 'OWNER')`, [email, await bcrypt.hash(PW, 10)]);
  ADMIN = { email, token: (await login(email)).data.accessToken };
  assert.ok(ADMIN.token, 'platform admin signed in');
}
export async function stop() {
  apiProc?.kill();
  await new Promise((r) => fakeServer.close(r));
  await db.end();
}
