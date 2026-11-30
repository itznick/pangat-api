/**
 * Razorpay subscription checkout and coupons, live: boots the real API on a THROWAWAY database and points it at a FAKE Razorpay
 * server started by this file (so nothing here ever talks to Razorpay, and no real key is needed).
 *
 *   DATABASE_URL=postgres://postgres:pg@localhost:5432/pangat_scratch npm run build && npm run test:razorpay
 *
 * What it proves, against the real stack:
 *   - the price is computed on the SERVER from the plan row and the coupon row (a plan created a minute ago is buyable at once);
 *   - a Razorpay plan is created on demand for each distinct amount and reused;
 *   - NOTHING changes for the restaurant until a captured payment is confirmed; a forged confirmation is refused;
 *   - webhook + browser confirmation for one payment make exactly one invoice;
 *   - coupons: percent / flat, once / N payments / forever, validity, caps, per-restaurant limit, plan and interval restriction,
 *     a private coupon for one restaurant; a used-up coupon moves the customer to the full price;
 *   - a free trial is honoured (first payment on the trial end date), a downgrade starts at the end of the paid period,
 *     an upgrade is immediate, and the subscription it replaces is cancelled at Razorpay so nobody is charged twice;
 *   - turning renewal off stops Razorpay charging; only the owner can start a checkout.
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

const API_PORT = Number(process.env.RZP_TEST_API_PORT || 4310);
const FAKE_PORT = Number(process.env.RZP_TEST_FAKE_PORT || 4311);
const API = `http://localhost:${API_PORT}/api/v1`;
const KEY_ID = 'rzp_test_AbCd1234EfGh56';
const KEY_SECRET = 'fake_key_secret_for_tests_only';
const WH_SECRET = 'whsec_checkout_test';
const run = crypto.randomBytes(3).toString('hex');
const PW = 'Str0ng-pass-1';
const db = new pg.Client({ connectionString: DB });

// ── A fake Razorpay: just enough of plans, subscriptions and payments, recording every call it gets ──────────
const fake = {
  plans: new Map(), subs: new Map(), payments: new Map(), calls: [], n: 0, failNext: null,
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
      return send(200, { ...s, status: 'active', paid_count: 1, current_start: now, current_end: now + 30 * 86400 });
    }
    if (req.method === 'POST' && (m = p.match(/^\/subscriptions\/([^/]+)\/cancel$/))) { if (fake.subs.get(m[1])) fake.subs.get(m[1]).status = 'cancelled'; return send(200, { id: m[1], status: 'cancelled' }); }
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

// ── helpers ─────────────────────────────────────────────────────────────────
let apiProc;
let apiLog = '';
async function call(method, p, { token, body, headers = {}, raw } = {}) {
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
const login = (email, password = PW) => call('POST', '/auth/login', { body: { email, password } });
const webhookSig = (raw) => crypto.createHmac('sha256', WH_SECRET).update(raw).digest('hex');
const webhook = (payload) => { const raw = JSON.stringify(payload); return call('POST', '/subscriptions/webhook/razorpay', { raw, headers: { 'x-razorpay-signature': webhookSig(raw) } }); };
const checkoutSig = (pay, sub) => crypto.createHmac('sha256', KEY_SECRET).update(`${pay}|${sub}`).digest('hex');
let ADMIN;
const onboard = async (tag) => {
  const r = await call('POST', '/auth/onboard', { body: { brandName: `Brand ${tag}`, ownerFullName: `Owner ${tag}`, mobileNumber: '9876500001', email: `o-${tag}-${run}@example.com`, password: PW, outletName: `Outlet ${tag}`, slug: `rz-${tag}-${run}`, upiVpa: 'shop@upi', gstPercentage: 5, menuPreset: 'pune_cafe', teamMode: 'solo', kitchenPin: '2468', indoorTableCount: 1, outdoorTableCount: 0 } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { token: r.data.accessToken, orgId: r.data.organization.id, outlet: r.data.outlet, slug: `rz-${tag}-${run}` };
};
/** Put an organisation on a plan in a given state, with a period ending `days` from now. */
const setSub = (orgId, planCode, { status = 'ACTIVE', days = 30, gateway = null } = {}) =>
  db.query(
    `UPDATE organization_subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE code = $2), status = $3, current_period_start = now() - interval '1 day',
            current_period_end = now() + ($4 || ' days')::interval, grace_period_ends_at = NULL, cancel_at_period_end = false, trial_ends_at = NULL,
            razorpay_subscription_id = $5, source = $6 WHERE organization_id = $1`,
    [orgId, planCode, status, String(days), gateway, gateway ? 'GATEWAY' : 'MANUAL'],
  );
const subRow = async (orgId) => (await db.query('SELECT s.*, p.code AS plan_code FROM organization_subscriptions s JOIN subscription_plans p ON p.id = s.plan_id WHERE organization_id = $1 ORDER BY s.created_at DESC LIMIT 1', [orgId])).rows[0];
const invoices = async (orgId) => (await db.query('SELECT * FROM subscription_invoices WHERE organization_id = $1 ORDER BY created_at', [orgId])).rows;
const mine = async (o) => (await call('GET', '/subscriptions/my-subscription', { token: o.token })).data;
const makePlan = async (code, price, extra = {}) => {
  const r = await call('POST', '/subscriptions/admin/plans', { token: ADMIN.token, body: { code, name: `Test ${code}`, billingInterval: 'MONTHLY', basePrice: price, features: ['QR_ORDERING', 'KDS'], maxOutlets: 1, maxTablesPerOutlet: 10, maxStaffPerOutlet: 3, ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
};
const makeCoupon = async (code, extra = {}) => {
  const r = await call('POST', '/subscriptions/admin/coupons', { token: ADMIN.token, body: { code, discountType: 'PERCENT', discountValue: 25, duration: 'ONCE', ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
};
const startCheckout = (o, planCode, couponCode) => call('POST', '/subscriptions/checkout', { token: o.token, body: { planCode, ...(couponCode ? { couponCode } : {}) } });
/** What the Razorpay window does after a successful payment: a payment id exists for the subscription and the browser gets a signature. */
const pay = (co, { amount, status } = {}) => {
  const payId = `pay_f${run}_${++fake.n}`;
  fake.payments.set(payId, { sub: co.razorpaySubscriptionId, amount, status });
  return { razorpay_payment_id: payId, razorpay_subscription_id: co.razorpaySubscriptionId, razorpay_signature: checkoutSig(payId, co.razorpaySubscriptionId) };
};
const verify = (o, body) => call('POST', '/subscriptions/checkout/verify', { token: o.token, body });
const chargedEvent = (co, payId, evt = `evt_${crypto.randomBytes(4).toString('hex')}`) => {
  const now = Math.floor(Date.now() / 1000);
  return { id: evt, event: 'subscription.charged', payload: { subscription: { entity: { id: co.razorpaySubscriptionId, current_start: now, current_end: now + 30 * 86400, notes: {} } }, payment: { entity: { id: payId, method: 'upi', amount: fake.plans.get(fake.subs.get(co.razorpaySubscriptionId).plan_id).item.amount } } } };
};
const variantFor = (planCode, amountPaise) => db.query('SELECT v.* FROM razorpay_plan_variants v JOIN subscription_plans p ON p.id = v.plan_id WHERE p.code = $1 AND v.amount_paise = $2', [planCode, amountPaise]).then((r) => r.rows);

before(async () => {
  await new Promise((r) => fakeServer.listen(FAKE_PORT, r));
  await db.connect();
  apiProc = spawn('node', [path.join(__dirname, '../dist/main.js')], {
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
});
after(async () => {
  apiProc?.kill();
  await new Promise((r) => fakeServer.close(r));
  await db.end();
});

describe('Configuration', () => {
  it('reports online payment as enabled with the PUBLIC key id only', async () => {
    const o = await onboard('cfg');
    const r = await call('GET', '/subscriptions/checkout/config', { token: o.token });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { enabled: true, keyId: KEY_ID, mode: 'test' });
    assert.ok(!JSON.stringify(r.body).includes(KEY_SECRET), 'the secret is never sent to a browser');
  });
  it('needs a signed-in owner for every checkout call', async () => {
    for (const [m, p] of [['GET', '/subscriptions/checkout/config'], ['POST', '/subscriptions/checkout/quote'], ['POST', '/subscriptions/checkout'], ['POST', '/subscriptions/checkout/verify']]) {
      assert.equal((await call(m, p, { body: {} })).status, 401, `${m} ${p}`);
    }
  });
  it('a steward or manager cannot start a checkout; only the owner can', async () => {
    const o = await onboard('role');
    const mgr = await call('POST', `/restaurants/${o.outlet.id}/staff`, { token: o.token, body: { name: 'Mgr', email: `mgr-rz-${run}@example.com`, password: PW, role: 'STORE_MANAGER' } });
    assert.equal(mgr.status, 201, JSON.stringify(mgr.body));
    const t = (await login(`mgr-rz-${run}@example.com`)).data.accessToken;
    assert.equal((await call('POST', '/subscriptions/checkout', { token: t, body: { planCode: 'PANGAT_MINI_M' } })).status, 403);
  });
});

describe('Dynamic plans: price comes from the database, never from the browser', () => {
  it('a plan created a moment ago is buyable immediately; GST is added on the server; a Razorpay plan is created for exactly that amount', async () => {
    const code = `DYN_${run}`.toUpperCase();
    await makePlan(code, 1000);
    const o = await onboard('dyn');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const q = await call('POST', '/subscriptions/checkout/quote', { token: o.token, body: { planCode: code } });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    assert.equal(q.data.listBasePaise, 100000);
    assert.equal(q.data.totalPaise, 118000);
    assert.equal(q.data.chargedNow, true);
    fake.reset();
    const c = await startCheckout(o, code);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.data.amountPaise, 118000);
    assert.equal(c.data.keyId, KEY_ID);
    const planCalls = fake.callsTo('POST', /^\/plans$/);
    assert.equal(planCalls.length, 1);
    assert.equal(planCalls[0].body.item.amount, 118000);
    assert.equal(planCalls[0].body.period, 'monthly');
    assert.equal(fake.callsTo('POST', /^\/subscriptions$/).length, 1);
    assert.equal(fake.plans.get(fake.subs.get(c.data.razorpaySubscriptionId).plan_id).item.amount, 118000);
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_TRIAL', 'nothing changed: no money has moved yet');
  });
  it('the browser cannot name a price: extra fields in the request are ignored or refused, and the amount is still the server one', async () => {
    const o = await onboard('tamper');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const r = await call('POST', '/subscriptions/checkout', { token: o.token, body: { planCode: 'PANGAT_MINI_M', amount: 100, totalPaise: 100, basePrice: 1 } });
    if (r.status === 200) assert.equal(r.data.amountPaise, 82482, '699 + 18% GST');
    else assert.equal(r.status, 400);
  });
  it('editing the price of a plan nobody has bought yet creates a NEW Razorpay plan (Razorpay plans cannot be edited) and reuses it afterwards', async () => {
    const code = `EDIT_${run}`.toUpperCase();
    const plan = await makePlan(code, 500);
    const o = await onboard('edit');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    await startCheckout(o, code);
    assert.equal((await variantFor(code, 59000)).length, 1);
    const upd = await call('PATCH', `/subscriptions/admin/plans/${plan.id}`, { token: ADMIN.token, body: { basePrice: 600 } });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    fake.reset();
    const o2 = await onboard('edit2');
    await setSub(o2.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const c2 = await startCheckout(o2, code);
    assert.equal(c2.data.amountPaise, 70800);
    assert.equal(fake.callsTo('POST', /^\/plans$/).length, 1, 'one new Razorpay plan for the new amount');
    const o3 = await onboard('edit3');
    await setSub(o3.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    fake.reset();
    await startCheckout(o3, code);
    assert.equal(fake.callsTo('POST', /^\/plans$/).length, 0, 'the same amount reuses the Razorpay plan');
  });
  it('the free trial plan, hidden Founding plans and inactive plans cannot be bought', async () => {
    const o = await onboard('nobuy');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    for (const code of ['PANGAT_TRIAL', 'FOUNDING_MINI_M', 'STARTER', 'NOPE_NOT_A_PLAN']) assert.equal((await startCheckout(o, code)).status, 404, code);
  });
});

describe('Nothing changes until money is confirmed', () => {
  it('a forged confirmation is refused and changes nothing; the real one activates the plan, makes one invoice and cannot be replayed into a second', async () => {
    const o = await onboard('pay');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const co = (await startCheckout(o, 'PANGAT_MINI_M')).data;
    const forged = { razorpay_payment_id: 'pay_forged', razorpay_subscription_id: co.razorpaySubscriptionId, razorpay_signature: 'f'.repeat(64) };
    assert.equal((await verify(o, forged)).status, 400);
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_TRIAL');

    // somebody else's subscription id is "not found" for this owner
    const other = await onboard('pay-other');
    assert.equal((await verify(other, pay(co))).status, 404);

    const good = pay(co);
    const v = await verify(o, good);
    assert.equal(v.status, 200, JSON.stringify(v.body));
    assert.equal(v.data.activated, true);
    const sub = await subRow(o.orgId);
    assert.equal(sub.plan_code, 'PANGAT_MINI_M');
    assert.equal(sub.status, 'ACTIVE');
    assert.equal(sub.source, 'GATEWAY');
    assert.equal(sub.razorpay_subscription_id, co.razorpaySubscriptionId);
    const inv = await invoices(o.orgId);
    assert.equal(inv.length, 1);
    assert.equal(Number(inv[0].total_amount_paise), 82482);
    assert.equal(Number(inv[0].discount_amount_paise), 0);
    assert.match(inv[0].invoice_number, /^PGT\/\d{4}\/\d{6}$/);

    // the webhook for the same payment, and the browser calling again, add nothing
    const w = await webhook(chargedEvent(co, good.razorpay_payment_id));
    assert.ok(w.status < 300, `webhook answered ${w.status}`);
    assert.equal((await verify(o, good)).status, 200);
    assert.equal((await invoices(o.orgId)).length, 1);
    assert.equal((await mine(o)).plan.code, 'PANGAT_MINI_M');
  });
  it('an amount that differs from what the checkout expected is NOT activated', async () => {
    const o = await onboard('amt');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const co = (await startCheckout(o, 'PANGAT_MINI_M')).data;
    const v = await verify(o, pay(co, { amount: 100 }));
    assert.equal(v.status, 200);
    assert.equal(v.data.activated, false);
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_TRIAL');
    assert.equal((await invoices(o.orgId)).length, 0);
  });
  it('a payment that is not captured yet is not activated; the webhook later does it', async () => {
    const o = await onboard('late');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const co = (await startCheckout(o, 'PANGAT_MINI_M')).data;
    const p = pay(co, { status: 'authorized' });
    assert.equal((await verify(o, p)).data.activated, false);
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_TRIAL');
    await webhook(chargedEvent(co, p.razorpay_payment_id));
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_MINI_M');
    const st = await call('GET', `/subscriptions/checkout/${co.checkoutId}`, { token: o.token });
    assert.equal(st.data.activated, true);
    assert.equal((await invoices(o.orgId)).length, 1);
  });
  it('a payment that arrives for an abandoned checkout, or with the wrong amount, applies nothing and raises an alert', async () => {
    const o = await onboard('orphan');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const first = (await startCheckout(o, 'PANGAT_MINI_M')).data;
    const second = (await startCheckout(o, 'PANGAT_STARTER_M')).data; // the first attempt is now superseded
    assert.equal((await db.query('SELECT status FROM subscription_checkouts WHERE id = $1', [first.checkoutId])).rows[0].status, 'SUPERSEDED');
    await webhook(chargedEvent(first, `pay_orphan_${run}`));
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_TRIAL', 'nothing applied for the abandoned attempt');
    assert.equal((await invoices(o.orgId)).length, 0);
    const alerts = (await db.query(`SELECT 1 FROM platform_events WHERE organization_id = $1 AND severity = 'CRITICAL'`, [o.orgId])).rows;
    assert.ok(alerts.length >= 1, 'an operator is told');
    // the live attempt, charged a different amount than promised by a webhook, is not applied either
    const bad = chargedEvent(second, `pay_wrongamt_${run}`);
    bad.payload.payment.entity.amount = 100;
    await webhook(bad);
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_TRIAL');
    assert.equal((await invoices(o.orgId)).length, 0);
    // and the right amount still works afterwards
    await webhook(chargedEvent(second, `pay_rightamt_${run}`));
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_STARTER_M');
    assert.equal((await invoices(o.orgId)).length, 1);
  });
  it('a webhook with a bad signature is rejected and cannot activate a plan', async () => {
    const o = await onboard('badsig');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const co = (await startCheckout(o, 'PANGAT_MINI_M')).data;
    const raw = JSON.stringify(chargedEvent(co, 'pay_x'));
    const r = await call('POST', '/subscriptions/webhook/razorpay', { raw, headers: { 'x-razorpay-signature': 'a'.repeat(64) } });
    assert.equal(r.status, 401);
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_TRIAL');
  });
  it('a gateway failure while creating the subscription is reported cleanly and leaves nothing half-made', async () => {
    const o = await onboard('gwfail');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const code = `GWF_${run}`.toUpperCase();
    await makePlan(code, 800);
    fake.failNext = 500; // the plan creation
    const r = await startCheckout(o, code);
    assert.equal(r.status, 502);
    assert.match(String(r.body?.message || r.body?.error?.message || ''), /try again/i);
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_TRIAL');
  });
});

describe('Timing: trial, upgrade, downgrade, and never a double charge', () => {
  it('subscribing during a free trial keeps the trial: the first payment is on the trial end date and the plan does not change yet', async () => {
    const o = await onboard('trial');
    const trialEnd = new Date((await subRow(o.orgId)).trial_ends_at);
    const q = await call('POST', '/subscriptions/checkout/quote', { token: o.token, body: { planCode: 'PANGAT_MINI_M' } });
    assert.equal(q.data.chargedNow, false);
    assert.ok(Math.abs(new Date(q.data.startAt).getTime() - trialEnd.getTime()) < 2000);
    const co = (await startCheckout(o, 'PANGAT_MINI_M')).data;
    assert.equal(fake.subs.get(co.razorpaySubscriptionId).start_at, Math.floor(trialEnd.getTime() / 1000));
    const v = await verify(o, pay(co));
    assert.equal(v.data.scheduled, true);
    assert.equal(v.data.activated, false);
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_TRIAL', 'still on the trial plan until the trial ends');
    const m = await mine(o);
    assert.equal(m.pendingCheckout.planCode, 'PANGAT_MINI_M');
    assert.equal((await invoices(o.orgId)).length, 0);
    // the trial ends: Razorpay takes the first payment and tells us
    await webhook(chargedEvent(co, `pay_trialend_${run}`));
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_MINI_M');
    assert.equal((await invoices(o.orgId)).length, 1);
  });
  it('an upgrade is immediate and the old Razorpay subscription is cancelled at once; the old one ending later does not lock the restaurant out', async () => {
    const o = await onboard('up');
    await setSub(o.orgId, 'PANGAT_MINI_M', { gateway: `sub_old_up_${run}` });
    fake.subs.set(`sub_old_up_${run}`, { id: `sub_old_up_${run}`, plan_id: 'x', status: 'active' });
    fake.reset();
    const co = (await startCheckout(o, 'PANGAT_GROWTH_M')).data;
    assert.equal(fake.subs.get(co.razorpaySubscriptionId).start_at, null, 'immediate');
    assert.equal(fake.callsTo('POST', /cancel$/).length, 0, 'nothing is cancelled before the new payment succeeds');
    await verify(o, pay(co));
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_GROWTH_M');
    const cancels = fake.callsTo('POST', new RegExp(`${`sub_old_up_${run}`}/cancel$`));
    assert.equal(cancels.length, 1);
    assert.equal(cancels[0].body.cancel_at_cycle_end, 0, 'ended immediately');
    // the late "cancelled" notice of the OLD subscription finds no subscription with that id any more and changes nothing
    await webhook({ id: `evt_oldcancel_${run}`, event: 'subscription.cancelled', payload: { subscription: { entity: { id: `sub_old_up_${run}` } } } });
    assert.equal((await subRow(o.orgId)).status, 'ACTIVE');
  });
  it('a downgrade starts when the paid period ends, and the current subscription is told to stop renewing then (not before)', async () => {
    const o = await onboard('down');
    await setSub(o.orgId, 'PANGAT_GROWTH_M', { gateway: `sub_old_down_${run}`, days: 20 });
    fake.subs.set(`sub_old_down_${run}`, { id: `sub_old_down_${run}`, plan_id: 'x', status: 'active' });
    const periodEnd = new Date((await subRow(o.orgId)).current_period_end);
    const q = await call('POST', '/subscriptions/checkout/quote', { token: o.token, body: { planCode: 'PANGAT_MINI_M' } });
    assert.equal(q.data.chargedNow, false);
    fake.reset();
    const co = (await startCheckout(o, 'PANGAT_MINI_M')).data;
    assert.equal(fake.subs.get(co.razorpaySubscriptionId).start_at, Math.floor(periodEnd.getTime() / 1000));
    assert.equal(fake.callsTo('POST', /cancel$/).length, 0, 'not cancelled until the new mandate is registered');
    await verify(o, pay(co));
    const cancels = fake.callsTo('POST', new RegExp(`sub_old_down_${run}/cancel$`));
    assert.equal(cancels.length, 1);
    assert.equal(cancels[0].body.cancel_at_cycle_end, 1, 'ends with the period they already paid for');
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_GROWTH_M', 'they keep Growth until the period ends');
    // when the old subscription ends, with a replacement waiting, the restaurant is NOT cancelled
    await webhook({ id: `evt_down_cancel_${run}`, event: 'subscription.cancelled', payload: { subscription: { entity: { id: `sub_old_down_${run}` } } } });
    assert.notEqual((await subRow(o.orgId)).status, 'CANCELLED');
  });
  it('the same plan, already renewing, is refused (no second subscription)', async () => {
    const o = await onboard('same');
    await setSub(o.orgId, 'PANGAT_MINI_M', { gateway: `sub_same_${run}` });
    const r = await startCheckout(o, 'PANGAT_MINI_M');
    assert.equal(r.status, 409);
  });
  it('turning renewal off cancels at Razorpay at period end; keeping the plan afterwards asks for a fresh checkout instead of silently failing', async () => {
    const o = await onboard('cancel');
    await setSub(o.orgId, 'PANGAT_MINI_M', { gateway: `sub_cancel_${run}` });
    fake.subs.set(`sub_cancel_${run}`, { id: `sub_cancel_${run}`, plan_id: 'x', status: 'active' });
    fake.reset();
    const c = await call('POST', '/subscriptions/cancel', { token: o.token });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const cancels = fake.callsTo('POST', new RegExp(`sub_cancel_${run}/cancel$`));
    assert.equal(cancels.length, 1);
    assert.equal(cancels[0].body.cancel_at_cycle_end, 1);
    assert.equal((await subRow(o.orgId)).cancel_at_period_end, true);
    const back = await call('POST', '/subscriptions/resume', { token: o.token });
    assert.equal(back.status, 400);
    assert.equal(back.code ?? back.body?.code, 'RESUBSCRIBE_REQUIRED');
    // choosing the same plan again is allowed and starts when the paid period ends
    const q = await call('POST', '/subscriptions/checkout/quote', { token: o.token, body: { planCode: 'PANGAT_MINI_M' } });
    assert.equal(q.status, 200);
    assert.equal(q.data.chargedNow, false);
  });
  it('if Razorpay refuses to cancel, renewal is NOT shown as off (the card would still be charged)', async () => {
    const o = await onboard('cancelfail');
    await setSub(o.orgId, 'PANGAT_MINI_M', { gateway: `sub_cf_${run}` });
    fake.failNext = 400;
    const c = await call('POST', '/subscriptions/cancel', { token: o.token });
    assert.ok(c.status >= 400, `got ${c.status}`);
    assert.equal((await subRow(o.orgId)).cancel_at_period_end, false);
  });
  it('a manual grant by Pangat staff ends the Razorpay subscription first, so a restaurant is never granted time AND charged', async () => {
    const o = await onboard('grant');
    await setSub(o.orgId, 'PANGAT_MINI_M', { gateway: `sub_grant_${run}` });
    fake.subs.set(`sub_grant_${run}`, { id: `sub_grant_${run}`, plan_id: 'x', status: 'active' });
    fake.reset();
    const r = await call('POST', `/admin/restaurants/${o.orgId}/subscription/assign`, { token: ADMIN.token, body: { planCode: 'PANGAT_STARTER_M', months: 1, note: 'goodwill grant for the pilot' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(fake.callsTo('POST', new RegExp(`sub_grant_${run}/cancel$`)).length, 1);
    assert.equal((await subRow(o.orgId)).razorpay_subscription_id, null);
    // and the platform cannot quietly change the plan of a restaurant that pays by card
    const p2 = await onboard('grant2');
    await setSub(p2.orgId, 'PANGAT_MINI_M', { gateway: `sub_grant2_${run}` });
    const ch = await call('POST', `/admin/restaurants/${p2.orgId}/subscription/change-plan`, { token: ADMIN.token, body: { planCode: 'PANGAT_STARTER_M', reason: 'trying to change a card-paying restaurant' } });
    assert.equal(ch.status, 400);
  });
});

describe('Coupons are data: create them in Super Admin, no deploy', () => {
  it('only a platform admin with plans.manage can create or change a coupon; an owner cannot', async () => {
    const o = await onboard('cp-auth');
    assert.equal((await call('POST', '/subscriptions/admin/coupons', { token: o.token, body: { code: 'HACK', discountType: 'PERCENT', discountValue: 100 } })).status, 403);
    assert.equal((await call('GET', '/subscriptions/admin/coupons', { token: o.token })).status, 403);
  });

  it('a once-only percentage coupon: discounted price and GST, an invoice that shows list price, discount and taxable value, then FULL PRICE from the next payment', async () => {
    const code = `FIRST25${run}`.toUpperCase();
    await makeCoupon(code, { discountType: 'PERCENT', discountValue: 25, duration: 'ONCE' });
    const o = await onboard('cp1');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const q = await call('POST', '/subscriptions/checkout/quote', { token: o.token, body: { planCode: 'PANGAT_MINI_M', couponCode: code.toLowerCase() } });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    assert.equal(q.data.listBasePaise, 69900);
    assert.equal(q.data.discountPaise, 17475);
    assert.equal(q.data.basePaise, 52425);
    assert.equal(q.data.totalPaise, 61861, '52425 + 9% + 9% GST, each rounded to the paisa');
    const co = (await startCheckout(o, 'PANGAT_MINI_M', code)).data;
    assert.equal(co.amountPaise, 61861);
    assert.equal(fake.plans.get(fake.subs.get(co.razorpaySubscriptionId).plan_id).item.amount, 61861, 'Razorpay charges the discounted amount');
    fake.reset();
    const p = pay(co);
    await verify(o, p);
    const sub = await subRow(o.orgId);
    assert.equal(sub.plan_code, 'PANGAT_MINI_M');
    assert.equal(sub.coupon_code, null, 'a one-payment coupon is used up by this very payment');
    assert.equal(sub.effective_base_paise, null);
    const inv = (await invoices(o.orgId))[0];
    assert.equal(Number(inv.base_amount_paise), 52425, 'taxable value is the discounted price');
    assert.equal(Number(inv.discount_amount_paise), 17475);
    assert.equal(inv.coupon_code, code);
    assert.equal(Number(inv.total_amount_paise), 61861);
    // Razorpay was told to charge the FULL price from the next cycle
    const sw = fake.callsTo('PATCH', new RegExp(`${co.razorpaySubscriptionId}$`));
    assert.equal(sw.length, 1);
    assert.equal(sw[0].body.schedule_change_at, 'cycle_end');
    assert.equal(fake.plans.get(sw[0].body.plan_id).item.amount, 82482);
    assert.equal(Number((await db.query('SELECT redemption_count FROM coupons WHERE code = $1', [code])).rows[0].redemption_count), 1);
    // next month's payment is at the list price
    await webhook(chargedEvent({ razorpaySubscriptionId: co.razorpaySubscriptionId }, `pay_next_${run}`));
    const inv2 = (await invoices(o.orgId))[1];
    assert.equal(Number(inv2.total_amount_paise), 82482);
    assert.equal(Number(inv2.discount_amount_paise), 0);
    assert.equal(inv2.coupon_code, null);
  });

  it('a coupon is used once per restaurant by default; a second try is refused with a clear message', async () => {
    const code = `ONEPER${run}`.toUpperCase();
    await makeCoupon(code, { discountType: 'FLAT', discountValue: 100, duration: 'ONCE' });
    const o = await onboard('cp2');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const co = (await startCheckout(o, 'PANGAT_MINI_M', code)).data;
    await verify(o, pay(co));
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const again = await startCheckout(o, 'PANGAT_MINI_M', code);
    assert.equal(again.status, 400);
    assert.match(String(again.body?.message || ''), /already used/i);
  });

  it('a REPEATING coupon discounts exactly N payments, then the customer moves to the full price; a FOREVER coupon never ends', async () => {
    const rep = `THREE${run}`.toUpperCase();
    await makeCoupon(rep, { discountType: 'FLAT', discountValue: 200, duration: 'REPEATING', durationCycles: 3 });
    const o = await onboard('cp3');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const co = (await startCheckout(o, 'PANGAT_MINI_M', rep)).data;
    fake.reset();
    await verify(o, pay(co));
    assert.equal((await subRow(o.orgId)).coupon_cycles_remaining, 2);
    await webhook(chargedEvent({ razorpaySubscriptionId: co.razorpaySubscriptionId }, `pay_r2_${run}`));
    assert.equal((await subRow(o.orgId)).coupon_cycles_remaining, 1);
    assert.equal(fake.callsTo('PATCH', /subscriptions/).length, 0, 'still discounted: nothing switched yet');
    await webhook(chargedEvent({ razorpaySubscriptionId: co.razorpaySubscriptionId }, `pay_r3_${run}`));
    assert.equal(fake.callsTo('PATCH', /subscriptions/).length, 1, 'after the third discounted payment the plan is switched to full price');
    assert.equal((await subRow(o.orgId)).effective_base_paise, null);
    const all = await invoices(o.orgId);
    assert.deepEqual(all.map((i) => Number(i.discount_amount_paise)), [20000, 20000, 20000]);

    const fv = `FOREVER${run}`.toUpperCase();
    await makeCoupon(fv, { discountType: 'PERCENT', discountValue: 10, duration: 'FOREVER' });
    const o2 = await onboard('cp3b');
    await setSub(o2.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const c2 = (await startCheckout(o2, 'PANGAT_MINI_M', fv)).data;
    fake.reset();
    await verify(o2, pay(c2));
    for (let i = 0; i < 4; i++) await webhook(chargedEvent({ razorpaySubscriptionId: c2.razorpaySubscriptionId }, `pay_f${i}_${run}`));
    assert.equal(fake.callsTo('PATCH', /subscriptions/).length, 0);
    const s2 = await subRow(o2.orgId);
    assert.equal(Number(s2.effective_base_paise), 62910);
    assert.equal((await mine(o2)).discount.couponCode, fv);
  });

  it('validity window, plan and interval restrictions, redemption cap, a private coupon, a switched-off coupon and a too-big discount are all refused', async () => {
    const o = await onboard('cp4');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    const q = (code, plan = 'PANGAT_MINI_M') => call('POST', '/subscriptions/checkout/quote', { token: o.token, body: { planCode: plan, couponCode: code } });
    const expired = `EXP${run}`.toUpperCase();
    await makeCoupon(expired, { validFrom: '2020-01-01T00:00:00Z', validUntil: '2020-02-01T00:00:00Z' });
    assert.match((await q(expired)).body.message, /expired/i);
    const future = `FUT${run}`.toUpperCase();
    await makeCoupon(future, { validFrom: '2099-01-01T00:00:00Z' });
    assert.match((await q(future)).body.message, /not active yet/i);
    const onlyGrowth = `GRO${run}`.toUpperCase();
    await makeCoupon(onlyGrowth, { applicablePlanCodes: ['PANGAT_GROWTH_M'] });
    assert.match((await q(onlyGrowth)).body.message, /does not apply/i);
    assert.equal((await q(onlyGrowth, 'PANGAT_GROWTH_M')).status, 200);
    const yearly = `YR${run}`.toUpperCase();
    await makeCoupon(yearly, { applicableIntervals: ['YEARLY'] });
    assert.match((await q(yearly)).body.message, /yearly/i);
    assert.equal((await q(yearly, 'PANGAT_MINI_A')).status, 200);
    const off = `OFF${run}`.toUpperCase();
    const offC = await makeCoupon(off);
    await call('PATCH', `/subscriptions/admin/coupons/${offC.id}`, { token: ADMIN.token, body: { isActive: false } });
    assert.match((await q(off)).body.message, /not valid/i);
    const big = `BIG${run}`.toUpperCase();
    await makeCoupon(big, { discountType: 'FLAT', discountValue: 699 });
    assert.equal((await q(big)).status, 400, 'a 100% discount would take the price below the minimum Razorpay can charge');
    assert.match((await q('NO-SUCH-CODE')).body.message, /not valid/i);
    // a private coupon works only for the restaurant it was made for
    const priv = `PRIV${run}`.toUpperCase();
    await makeCoupon(priv, { organizationId: o.orgId });
    assert.equal((await q(priv)).status, 200);
    const stranger = await onboard('cp4b');
    await setSub(stranger.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    assert.match((await call('POST', '/subscriptions/checkout/quote', { token: stranger.token, body: { planCode: 'PANGAT_MINI_M', couponCode: priv } })).body.message, /not valid/i);
    // a cap of one redemption: the second restaurant is told it is fully redeemed
    const capped = `CAP${run}`.toUpperCase();
    await makeCoupon(capped, { maxRedemptions: 1 });
    const first = (await startCheckout(o, 'PANGAT_MINI_M', capped)).data;
    assert.ok(first.checkoutId);
    assert.match((await call('POST', '/subscriptions/checkout/quote', { token: stranger.token, body: { planCode: 'PANGAT_MINI_M', couponCode: capped } })).body.message, /fully redeemed/i);
  });

  it('once a coupon has been used its discount can no longer be edited, but it can still be switched off or extended', async () => {
    const code = `LOCK${run}`.toUpperCase();
    const c = await makeCoupon(code, { discountValue: 10 });
    assert.equal((await call('PATCH', `/subscriptions/admin/coupons/${c.id}`, { token: ADMIN.token, body: { discountValue: 15 } })).status, 200, 'unused: still editable');
    const o = await onboard('cp5');
    await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 });
    await verify(o, pay((await startCheckout(o, 'PANGAT_MINI_M', code)).data));
    assert.equal((await call('PATCH', `/subscriptions/admin/coupons/${c.id}`, { token: ADMIN.token, body: { discountValue: 90 } })).status, 409);
    assert.equal((await call('PATCH', `/subscriptions/admin/coupons/${c.id}`, { token: ADMIN.token, body: { validUntil: '2099-12-31T00:00:00Z', isActive: false } })).status, 200);
    const list = (await call('GET', '/subscriptions/admin/coupons', { token: ADMIN.token })).data;
    assert.equal(list.find((x) => x.code === code).redemptionCount, 1);
  });

  it('a duplicate coupon code is refused; codes are case-insensitive', async () => {
    const code = `DUP${run}`.toUpperCase();
    await makeCoupon(code);
    const r = await call('POST', '/subscriptions/admin/coupons', { token: ADMIN.token, body: { code: code.toLowerCase(), discountType: 'PERCENT', discountValue: 5 } });
    assert.equal(r.status, 409);
  });
});
