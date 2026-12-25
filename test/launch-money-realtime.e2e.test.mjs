/**
 * Launch audit, live: money races, live feeds, guest data and hostile input. Boots the real API on a THROWAWAY database and points it at a
 * FAKE Razorpay started by this file. Nothing here talks to Razorpay.
 *
 *   DATABASE_URL=postgres://postgres:pg@localhost:5432/pangat_scratch npm run build && node --test test/launch-money-realtime.e2e.test.mjs
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcrypt';
import pg from 'pg';
import { io } from 'socket.io-client';
import { tableKey } from './support/table-key.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB = process.env.DATABASE_URL;
if (!DB) throw new Error('DATABASE_URL (a throwaway database) is required');
if (/neon\.tech|amazonaws|render\.com|supabase|railway/i.test(DB)) throw new Error('Refusing to run against a hosted database');

const API_PORT = Number(process.env.LM_TEST_API_PORT || 4330);
const FAKE_PORT = Number(process.env.LM_TEST_FAKE_PORT || 4331);
const API = `http://localhost:${API_PORT}/api/v1`;
const WH_SECRET = 'partner_whsec_for_tests';
const run = crypto.randomBytes(3).toString('hex');
const PW = 'Str0ng-pass-1';
const db = new pg.Pool({ connectionString: DB, max: 5 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const many = (n, f) => Promise.all(Array.from({ length: n }, (_, i) => f(i)));

// ── fake Razorpay. Unlike a lenient fake it refuses to capture twice and to refund more than was paid, as the real one does ──
const fake = { n: 0, refundDelay: 0, webhookFirst: false, codes: new Map(), access: new Map(), orders: new Map(), payments: new Map(), idem: new Map() };
const fakeServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', async () => {
    const j = body ? JSON.parse(body) : {};
    const p = new URL(req.url, 'http://x').pathname;
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (p === '/token') {
      const { account } = fake.codes.get(j.code);
      const t = { access_token: `at_${run}_${++fake.n}`, refresh_token: `rt_${run}_${fake.n}`, public_token: `rzp_test_oauth_${run}${fake.n}`, token_type: 'Bearer', expires_in: 7862400, razorpay_account_id: account };
      fake.access.set(t.access_token, account);
      return send(200, t);
    }
    const account = fake.access.get((req.headers.authorization || '').replace(/^Bearer /, ''));
    if (!account) return send(401, { error: { description: 'The api key provided is invalid' } });
    let m;
    if (p === '/v1/orders') {
      const id = `order_${run}${++fake.n}`;
      fake.orders.set(id, { id, amount: j.amount, account });
      return send(200, { id, amount: j.amount, currency: j.currency, status: 'created' });
    }
    if ((m = p.match(/^\/v1\/payments\/([^/]+)$/))) return send(200, fake.payments.get(m[1]));
    if ((m = p.match(/\/payments\/([^/]+)\/capture$/))) {
      const pay = fake.payments.get(m[1]);
      if (pay.status === 'captured') return send(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'This payment has already been captured' } });
      pay.status = 'captured';
      return send(200, pay);
    }
    if ((m = p.match(/\/payments\/([^/]+)\/refund$/))) {
      const key = req.headers['x-refund-idempotency'];
      if (fake.refundDelay) await sleep(fake.refundDelay);
      if (fake.idem.has(key)) return send(200, fake.idem.get(key));
      const pay = fake.payments.get(m[1]);
      if (pay.refunded + j.amount > pay.amount) return send(400, { error: { description: 'The total refund amount is greater than the refund payment amount' } });
      pay.refunded += j.amount;
      const r = { id: `rfnd_${run}${++fake.n}`, payment_id: m[1], amount: j.amount, status: 'processed' };
      fake.idem.set(key, r);
      if (fake.webhookFirst) await webhook('refund.processed', { account: pay.account }, { refund: { entity: r } });
      return send(200, r);
    }
    return send(404, {});
  });
});
const guestPays = (razorpayOrderId, status = 'captured') => {
  const o = fake.orders.get(razorpayOrderId);
  const p = { id: `pay_${run}${++fake.n}`, order_id: razorpayOrderId, amount: o.amount, currency: 'INR', status, method: 'upi', account: o.account, refunded: 0 };
  fake.payments.set(p.id, p);
  return p;
};

// ── helpers ───────────────────────────────────────────────────────────────────
async function call(method, p, { token, body, headers = {}, raw, redirect } = {}) {
  const res = await fetch(API + p, {
    method, redirect: redirect ?? 'follow',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(method === 'GET' ? {} : { body: raw ?? JSON.stringify(body ?? {}) }),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, data: json?.data, message: [json?.message].flat().join(' '), location: res.headers.get('location') };
}
const idem = () => `idem-${crypto.randomBytes(8).toString('hex')}`;
const onboard = async (tag) => {
  const slug = `lm-${tag}-${run}`;
  const r = await call('POST', '/auth/onboard', { body: { brandName: `Brand ${tag}`, ownerFullName: `Owner ${tag}`, mobileNumber: '9876500001', email: `o-${tag}-${run}@example.com`, password: PW, outletName: `Outlet ${tag}`, slug, upiVpa: 'shop@upi', gstPercentage: 5, menuPreset: 'pune_cafe', teamMode: 'solo', kitchenPin: '2468', indoorTableCount: 2, outdoorTableCount: 0 } });
  assert.equal(r.status, 201, r.message);
  const items = (await call('GET', `/menu/public/${slug}`)).data.items;
  return { token: r.data.accessToken, id: r.data.outlet.id, slug, item: items.find((i) => !(i.modifiers || []).some((g) => g.isRequired)) ?? items[0] };
};
const staff = async (o, role) => {
  const email = `${role.toLowerCase()}-${crypto.randomBytes(3).toString('hex')}@example.com`;
  const r = await call('POST', `/restaurants/${o.id}/staff`, { token: o.token, body: { name: role, email, password: PW, role } });
  assert.equal(r.status, 201, r.message);
  await db.query('UPDATE staff SET must_change_password = false WHERE email = $1', [email]);
  const id = (await db.query('SELECT id FROM staff WHERE email = $1', [email])).rows[0].id;
  return { id, token: (await call('POST', '/auth/login', { body: { email, password: PW } })).data.accessToken };
};
const place = async (o, over = {}) => call('POST', '/orders', { headers: { 'x-idempotency-key': idem() }, body: { restaurantSlug: o.slug, orderType: 'TAKEAWAY', customerName: 'Guest', consentAccepted: true, paymentMethod: 'PAY_AT_COUNTER', items: [{ menuItemId: o.item.id, name: o.item.name, price: 1, quantity: 1 }], ...over } });
const onlineOrder = async (o) => { const r = await place(o, { paymentMethod: 'ONLINE' }); assert.equal(r.status, 201, r.message); return r.data; };
const startPay = async (d) => { const r = await call('POST', '/online-payments/create', { body: { orderId: d.id, token: d.trackingToken } }); assert.equal(r.status, 200, r.message); return r.data.razorpayOrderId; };
const verify = (d, ro, p) => call('POST', '/online-payments/verify', { body: { orderId: d.id, token: d.trackingToken, razorpay_order_id: ro, razorpay_payment_id: p.id, razorpay_signature: 'x'.repeat(64) } });
const webhook = (event, p, payload = { payment: { entity: { ...p } } }) => {
  const raw = JSON.stringify({ entity: 'event', account_id: p.account, event, payload });
  return call('POST', '/online-payments/webhook', { raw, headers: { 'x-razorpay-signature': crypto.createHmac('sha256', WH_SECRET).update(raw).digest('hex'), 'x-razorpay-event-id': `evt_${crypto.randomBytes(6).toString('hex')}` } });
};
const orderRow = async (id) => (await db.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
const payRow = async (id) => (await db.query('SELECT * FROM order_payments WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1', [id])).rows[0];
const cancel = (o, id) => call('POST', `/orders/${id}/cancel`, { token: o.token, body: { reason: 'guest left' } });
const refund = (o, id, refundMethod, key = idem()) => call('POST', `/orders/${id}/refund`, { token: o.token, body: { refundMethod, reason: 'cancelled', idempotencyKey: key } });
const sockets = [];
const connectSocket = (token) => new Promise((resolve, reject) => {
  const s = io(`http://localhost:${API_PORT}`, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
  s.log = [];
  s.onAny((e, d) => s.log.push([e, d]));
  s.on('connect', () => resolve(s)).on('connect_error', reject);
  sockets.push(s);
});
const join = (s, event, data) => new Promise((resolve) => s.timeout(5000).emit(event, data, (err, a) => resolve(err ? 'no answer' : (a?.data ?? a).status)));

let api, P, A;
before(async () => {
  await new Promise((r) => fakeServer.listen(FAKE_PORT, r));
  let log = '';
  api = spawn('node', [path.join(__dirname, '../dist/main.js')], {
    env: {
      ...process.env, DATABASE_URL: DB, NODE_ENV: 'development', PORT: String(API_PORT), THROTTLE_DISABLED: 'true', PLATFORM_BOOTSTRAP_SECRET: 'bootstrapsecret1234567', JOBS_DISABLED: 'true', SOCKET_REVALIDATE_MS: '1000',
      PUBLIC_ORDER_BURST_PER_OUTLET: '100000', PUBLIC_ORDER_BURST_PER_TABLE: '100000', RAZORPAY_WEBHOOK_SECRET: 'unused_subscription_secret', RAZORPAY_PARTNER_CLIENT_ID: 'PartnerClientAbc123', RAZORPAY_PARTNER_CLIENT_SECRET: 'partner_client_secret_for_tests',
      RAZORPAY_PARTNER_REDIRECT_URI: `${API}/payments/connect/callback`, RAZORPAY_PARTNER_WEBHOOK_SECRET: WH_SECRET, RAZORPAY_PARTNER_MODE: 'test', RAZORPAY_AUTH_BASE: `http://localhost:${FAKE_PORT}`, RAZORPAY_API_BASE: `http://localhost:${FAKE_PORT}/v1`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  api.stdout.on('data', (d) => (log += d));
  api.stderr.on('data', (d) => (log += d));
  let up = false;
  for (let i = 0; i < 90 && !up; i++) { up = await fetch(`http://localhost:${API_PORT}/health`).then((r) => r.ok).catch(() => false); if (!up) await sleep(1000); }
  assert.ok(up, `API did not boot:\n${log.slice(-3000)}`);
  await db.query(`INSERT INTO platform_settings (key, value, is_secret, updated_by, updated_at) VALUES ('general.selfSignupEnabled', 'true'::jsonb, false, 'test-harness', now()) ON CONFLICT (key) DO UPDATE SET value = 'true'::jsonb`);
  for (let i = 0; i < 40; i++) { const r = await call('GET', '/platform/config'); if (r.data?.selfSignupEnabled === true) break; await sleep(1000); }
  A = await onboard('a');
  P = await onboard('p');
  const start = await call('POST', '/payments/connect', { token: P.token });
  fake.codes.set('code1', { account: `acc_${run}` });
  const cb = await call('GET', `/payments/connect/callback?code=code1&state=${new URL(start.data.authorizeUrl).searchParams.get('state')}`, { redirect: 'manual' });
  assert.match(cb.location, /payments=connected/);
  const set = await call('PATCH', `/restaurants/${P.slug}/settings`, { token: P.token, body: { serviceChargePercentage: 10, operations: { payments: { online: true } } } });
  assert.equal(set.status, 200, set.message);
});
after(async () => {
  sockets.forEach((s) => s.close());
  api?.kill();
  fakeServer.close();
  await db.end();
});

describe('online payment races', () => {
  it('Razorpay\'s "authorized" event and the browser arrive together: the guest is told it is paid and Razorpay gets its 200', async () => {
    for (let i = 0; i < 6; i++) {
      const d = await onlineOrder(P);
      const ro = await startPay(d);
      const p = guestPays(ro, 'authorized');
      const authorized = { ...p };
      const [v, w] = await Promise.all([verify(d, ro, p), webhook('payment.authorized', authorized)]);
      assert.deepEqual([v.status, w.status], [200, 200], `${v.message} / ${w.message}`);
      assert.equal((await orderRow(d.id)).payment_status, 'PAID');
      assert.equal((await webhook('payment.authorized', authorized)).status, 200, 'an old authorized event after the capture');
      assert.equal(p.refunded, 0);
    }
  });

  it('cash is taken at the counter while the online payment lands: never both kept', async () => {
    for (let i = 0; i < 15; i++) {
      const d = await onlineOrder(P);
      const p = guestPays(await startPay(d));
      await Promise.all([webhook('payment.captured', p), sleep(i).then(() => call('PATCH', `/orders/${d.id}/mark-paid`, { token: P.token }))]);
      const by = (await db.query(`SELECT staff_role FROM audit_logs WHERE entity_id = $1 AND action = 'PAYMENT_MARKED_PAID'`, [d.id])).rows;
      assert.equal(by.length, 1);
      const online = by[0].staff_role === 'SYSTEM';
      const row = await orderRow(d.id);
      assert.equal(p.refunded, online ? 0 : p.amount, online ? 'online settled it' : 'cash settled it: the online money goes back');
      assert.equal(row.payment_status, 'PAID');
    }
  });

  it('the bill changes while the payment lands: a bill is only ever settled by its own total', async () => {
    for (let i = 0; i < 15; i++) {
      const d = await onlineOrder(P);
      const p = guestPays(await startPay(d));
      await Promise.all([webhook('payment.captured', p), sleep(i).then(() => call('PATCH', `/orders/${d.id}/service-charge`, { body: { include: true, token: d.trackingToken } }))]);
      const row = await orderRow(d.id);
      if (row.payment_status === 'PAID') assert.equal(Math.round(Number(row.total_amount) * 100), p.amount);
      else assert.equal(p.refunded, p.amount);
    }
  });

  it('a payment for an old total is refunded once however often it is reported, and paying the new total settles the bill', async () => {
    const d = await onlineOrder(P);
    const old = guestPays(await startPay(d));
    await call('PATCH', `/orders/${d.id}/service-charge`, { body: { include: true, token: d.trackingToken } });
    await many(5, () => webhook('payment.captured', old));
    assert.equal(old.refunded, old.amount);
    assert.equal((await payRow(d.id)).status, 'REFUNDED', 'not left as "needs refund"');
    const ro = await startPay(d);
    const p = guestPays(ro);
    assert.equal((await verify(d, ro, p)).status, 200);
    assert.equal((await orderRow(d.id)).payment_status, 'PAID');
    assert.equal(p.refunded, 0);
  });

  it('Razorpay reports our own automatic refund before answering us: an order settled in cash is not flagged for another refund', async () => {
    const d = await onlineOrder(P);
    const p = guestPays(await startPay(d));
    assert.equal((await call('PATCH', `/orders/${d.id}/mark-paid`, { token: P.token })).status, 200);
    fake.webhookFirst = true;
    try { await webhook('payment.captured', p); } finally { fake.webhookFirst = false; }
    assert.equal(p.refunded, p.amount);
    assert.equal((await payRow(d.id)).status, 'REFUNDED');
    assert.equal((await orderRow(d.id)).payment_status, 'PAID');
  });
});

describe('refunds of an online payment', () => {
  const paidThenCancelled = async () => {
    const d = await onlineOrder(P);
    const ro = await startPay(d);
    const p = guestPays(ro);
    await verify(d, ro, p);
    assert.equal((await cancel(P, d.id)).status, 201);
    return { d, p };
  };

  it('cash and Razorpay refunds pressed at the same moment: the guest gets the money once', async () => {
    for (let i = 0; i < 5; i++) {
      const { d, p } = await paidThenCancelled();
      const [r, c] = await Promise.all([refund(P, d.id, 'RAZORPAY'), refund(P, d.id, 'COUNTER_CASH')]);
      assert.equal([r, c].filter((x) => x.status === 201).length, 1);
      assert.equal(p.refunded, r.status === 201 ? p.amount : 0);
    }
  });

  it('Razorpay refunded but we failed afterwards: trying again completes the record without paying twice', async () => {
    const { d, p } = await paidThenCancelled();
    await db.query(`ALTER TABLE order_refunds ADD CONSTRAINT lm_tmp CHECK (order_id <> '${d.id}')`);
    try { assert.equal((await refund(P, d.id, 'RAZORPAY')).status, 500); } finally { await db.query('ALTER TABLE order_refunds DROP CONSTRAINT lm_tmp'); }
    assert.equal(p.refunded, p.amount);
    const again = await refund(P, d.id, 'RAZORPAY');
    assert.equal(again.status, 201, again.message);
    assert.equal(p.refunded, p.amount);
    assert.equal((await orderRow(d.id)).payment_status, 'REFUNDED');
    assert.equal((await db.query('SELECT 1 FROM order_refunds WHERE order_id = $1 AND credit_note_number IS NOT NULL', [d.id])).rowCount, 1);
  });

  it('twenty refunds at a slow Razorpay do not stop the rest of the API', async () => {
    const list = await many(20, paidThenCancelled);
    fake.refundDelay = 200;
    const refunds = Promise.all(list.map(({ d }) => refund(P, d.id, 'RAZORPAY')));
    await sleep(100);
    const t0 = Date.now();
    assert.equal((await call('GET', `/orders?restaurantSlug=${P.slug}`, { token: P.token })).status, 200);
    assert.ok(Date.now() - t0 < 3000, `another request waited ${Date.now() - t0} ms`);
    assert.ok((await refunds).every((r) => r.status === 201));
    fake.refundDelay = 0;
  });
});

describe('a review never undoes a payment', () => {
  it('rating at the very moment the bill is paid and the food moves on', async () => {
    let bad = 0;
    await many(6, async () => {
      for (let i = 0; i < 15; i++) {
        const { data: d } = await place(A);
        await Promise.all([
          call('PATCH', `/orders/${d.id}/mark-paid`, { token: A.token }),
          call('PATCH', `/orders/${d.id}/status`, { token: A.token, body: { status: 'PREPARING' } }),
          ...[0, 1, 2].map(() => call('POST', `/orders/${d.id}/feedback`, { body: { rating: 5, token: d.trackingToken } })),
        ]);
        const row = await orderRow(d.id);
        if (row.payment_status !== 'PAID' || row.order_status !== 'PREPARING' || !row.feedback) bad++;
      }
    });
    assert.equal(bad, 0);
  });
});

describe('tables', () => {
  const add = (tableNumber) => call('POST', '/tables', { token: A.token, body: { restaurantId: A.id, tableNumber } });
  it('the same table added by several people at once exists once', async () => {
    const rs = await many(6, () => add('DUP'));
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 400, 400, 400, 400, 400]);
  });
  it('a table removed while an order is placed on it: either the order or the removal wins, and a removed table stays removed', async () => {
    for (let i = 0; i < 12; i++) {
      const t = (await add(`Z${i}`)).data;
      const [o, del] = await Promise.all([
        place(A, { orderType: 'DINE_IN', tableNumber: `Z${i}`, tableKey: t.qrToken, customerName: undefined, consentAccepted: undefined }),
        sleep(i).then(() => call('DELETE', `/tables/${t.id}`, { token: A.token })),
      ]);
      await sleep(30);
      const exists = (await db.query('SELECT 1 FROM tables WHERE id = $1', [t.id])).rowCount === 1;
      assert.ok(!(o.status === 201 && del.status === 200), 'order accepted on a removed table');
      assert.equal(exists, del.status !== 200);
      if (o.status === 201) await cancel(A, o.data.id);
      if (exists) await call('DELETE', `/tables/${t.id}`, { token: A.token });
    }
  });
});

describe('live feeds', () => {
  it('guests get their order without the outlet record; a review answers without it too', async () => {
    const { data: d } = await place(A);
    const guest = await connectSocket();
    assert.equal(await join(guest, 'join:order', { orderId: d.id, token: 'é'.repeat(d.trackingToken.length) }), 'denied');
    assert.equal(await join(guest, 'join:order', { orderId: d.id, token: d.trackingToken }), 'joined');
    await call('PATCH', `/orders/${d.id}/items`, { token: A.token, body: { items: [{ menuItemId: A.item.id, quantity: 2 }] } });
    await call('PATCH', `/orders/${d.id}/status`, { token: A.token, body: { status: 'PREPARING' } });
    await call('PATCH', `/orders/${d.id}/mark-paid`, { token: A.token });
    await sleep(300);
    assert.deepEqual([...new Set(guest.log.map((x) => x[0]))].sort(), ['order:paid', 'order:status', 'order:updated']);
    const fb = await call('POST', `/orders/${d.id}/feedback`, { body: { rating: 5, token: d.trackingToken } });
    assert.ok(fb.status < 300, fb.message);
    for (const o of [...guest.log.map((x) => x[1].order), fb.data]) {
      assert.ok(o.id, 'the order itself is there');
      assert.deepEqual(Object.keys(o.restaurant ?? {}).filter((k) => !['name', 'slug'].includes(k)), []);
      assert.equal('idempotencyKey' in o, false);
    }
  });

  it('a dismissed manager, a moved cashier and a manager who became a cook lose the feed on their open tabs', async () => {
    const people = { gone: await staff(A, 'STORE_MANAGER'), moved: await staff(A, 'CASHIER'), cook: await staff(A, 'STORE_MANAGER'), stays: await staff(A, 'CASHIER') };
    const s = {};
    for (const [k, p] of Object.entries(people)) { s[k] = await connectSocket(p.token); assert.equal(await join(s[k], 'join:admin', { restaurantSlug: A.slug }), 'joined'); }
    await call('PATCH', `/restaurants/${A.id}/staff/${people.gone.id}`, { token: A.token, body: { isActive: false } });
    await db.query('UPDATE staff SET restaurant_id = $2 WHERE id = $1', [people.moved.id, P.id]);
    await db.query(`UPDATE staff SET role = 'CHEF' WHERE id = $1`, [people.cook.id]);
    await sleep(2600);
    for (const x of Object.values(s)) x.log.length = 0;
    const { data: d } = await place(A, { customerPhone: '9876543210' });
    await sleep(300);
    assert.deepEqual(Object.fromEntries(Object.entries(s).map(([k, x]) => [k, x.log.some((e) => e[0] === 'order:new')])), { gone: false, moved: false, cook: false, stays: true });
    // and their old token does not get them back in
    for (const k of ['gone', 'moved', 'cook']) {
      const again = await connectSocket(people[k].token);
      assert.equal(await join(again, 'join:admin', { restaurantSlug: A.slug }), 'denied', k);
      assert.equal(await join(again, 'join:order', { orderId: d.id }), 'denied', k);
    }
  });

  it('platform staff without the "open a restaurant" permission do not get its live feed; support does', async () => {
    const { data: d } = await place(A);
    for (const [role, want] of [['FINANCE', 'denied'], ['ANALYST', 'denied'], ['SUPPORT', 'joined']]) {
      const email = `root-lm-${role.toLowerCase()}-${run}@pangat.test`;
      await db.query(`INSERT INTO staff (name, email, password_hash, role, is_platform_admin, platform_role) VALUES ('P', $1, $2, 'PLATFORM_SUPER_ADMIN', true, $3)`, [email, await bcrypt.hash(PW, 4), role]);
      const s = await connectSocket((await call('POST', '/auth/login', { body: { email, password: PW } })).data.accessToken);
      assert.equal(await join(s, 'join:admin', { restaurantSlug: A.slug }), want, role);
      assert.equal(await join(s, 'join:order', { orderId: d.id }), want, role);
    }
  });

  it('a table status set by hand and a refund reach the other screens', async () => {
    const s = await connectSocket(A.token);
    await join(s, 'join:admin', { restaurantSlug: A.slug });
    const table = (await call('GET', `/tables?restaurantId=${A.id}`, { token: A.token })).data[0];
    await call('PATCH', `/tables/${table.id}/status`, { token: A.token, body: { status: 'OCCUPIED' } });
    const { data: d } = await place(A);
    await call('PATCH', `/orders/${d.id}/mark-paid`, { token: A.token });
    await cancel(A, d.id);
    await refund(A, d.id, 'COUNTER_CASH');
    await sleep(300);
    assert.ok(s.log.some(([e, p]) => e === 'table:status' && p.id === table.id && p.status === 'OCCUPIED'));
    assert.ok(s.log.some(([e, p]) => e === 'order:updated' && p.orderId === d.id && p.order.paymentStatus === 'REFUNDED'));
  });
});

describe('the guest\'s own link works in a browser that is signed in to a console', () => {
  it('owner of another restaurant, the outlet\'s owner and its cook all get the guest view and can use it', async () => {
    const { data: d } = await place(P);
    const chef = await staff(P, 'CHEF');
    for (const token of [A.token, P.token, chef.token]) {
      const r = await call('GET', `/orders/${d.trackingToken}?token=${d.trackingToken}`, { token });
      assert.equal(r.status, 200, r.message);
      assert.ok('payee' in r.data, 'the guest view, with who to pay');
      assert.equal((await call('GET', `/orders/${d.id}/bill?token=${d.trackingToken}`, { token })).status, 200);
      assert.equal((await call('PATCH', `/orders/${d.id}/service-charge`, { token, body: { include: true, token: d.trackingToken } })).status, 200);
    }
    // without the tracking token nothing changed
    assert.equal((await call('GET', `/orders/${d.id}`, { token: A.token })).status, 403);
    assert.equal((await call('GET', `/orders/${d.id}/bill`, { token: chef.token })).status, 403);
  });
});

describe('hostile and careless input is a 4xx, never a server error', () => {
  it('ids that are not ids, and values that do not fit', async () => {
    const t = { token: A.token };
    const cat = (await call('GET', `/menu/public/${A.slug}`)).data.categories[0];
    const dish = (over) => ({ body: { restaurantId: A.id, categoryId: cat.id, name: 'Dish', price: 10, isVeg: true, ...over }, ...t });
    const { data: d } = await place(A);
    const uni = 'é'.repeat(d.trackingToken.length);
    const cases = [
      ['PATCH', '/orders/nope/status', { ...t, body: { status: 'PREPARING' } }, 404], ['PATCH', '/orders/nope/mark-paid', t, 404], ['POST', '/orders/nope/cancel', { ...t, body: { reason: 'abc' } }, 404],
      ['PATCH', '/menu/items/nope', { ...t, body: { price: 5 } }, 404], ['PATCH', '/menu/categories/nope', { ...t, body: { name: 'x' } }, 404],
      ['GET', `/orders?restaurantSlug=${A.slug}&page=1e30`, t, 200], ['GET', `/orders?restaurantSlug=${A.slug}&startDate=99999-01-01`, t], ['GET', '/online-payments?limit=1.5', t, 200],
      ['POST', `/orders/${d.id}/feedback`, { body: { rating: 5, token: uni } }], ['POST', `/orders/${d.id}/feedback`, { body: { rating: 5, token: { a: 1 } } }], ['POST', `/restaurants/${A.slug}/feedback`, { body: { orderId: d.id, rating: 5, token: uni } }],
      ['POST', '/menu/items', dish({ name: 'x'.repeat(201) }), 400], ['POST', '/menu/items', dish({ name: '   ' }), 400], ['POST', '/menu/items', dish({ imageUrl: 'x'.repeat(21) }), 400], ['POST', '/menu/items', dish({ categoryId: 'nope' }), 400],
      ['POST', '/menu/categories', { ...t, body: { restaurantId: A.id, name: '  ' } }, 400], ['POST', '/menu/categories', { ...t, body: { restaurantId: A.id, name: 'x'.repeat(101) } }, 400], ['POST', '/menu/categories', { ...t, body: { restaurantId: A.id, name: 'x', sortOrder: 1e12 } }, 400],
      ['POST', '/tables', { ...t, body: { restaurantId: 'nope', tableNumber: 'Q1' } }],
      ['PATCH', `/menu/items/${A.item.id}`, { ...t, body: { name: null, price: null, categoryId: null, isVeg: null, isAvailable: null } }, 200],
    ];
    for (const [m, p, opt, want] of cases) {
      const r = await call(m, p, opt);
      const label = `${m} ${p} ${JSON.stringify(opt.body ?? '').slice(0, 80)} -> ${r.status} ${r.message}`;
      if (want) assert.equal(r.status, want, label);
      else assert.ok(r.status >= 400 && r.status < 500, label);
    }
    assert.equal((await db.query('SELECT name FROM menu_items WHERE id = $1', [A.item.id])).rows[0].name, A.item.name);
  });

  it('a phone number typed with spaces is accepted, a nonsense one is refused', async () => {
    for (const customerPhone of ['+91 987 654 3210', '+91 98 76 54 32 10', '98765 43210']) {
      const r = await place(A, { customerPhone });
      assert.equal(r.status, 201, `${customerPhone}: ${r.message}`);
    }
    assert.equal((await place(A, { customerPhone: '12345678901234567890' })).status, 400);
  });

  it('a menu CSV between 100 and 200 KB (the documented limit) is read', async () => {
    const csv = `name,price,description\n${Array.from({ length: 400 }, (_, i) => `Dish ${i},${10 + i},${'d'.repeat(300)}`).join('\n')}`;
    assert.ok(csv.length > 110_000 && csv.length < 200_000);
    const r = await call('POST', '/menu/import', { token: A.token, body: { restaurantId: A.id, csv, dryRun: true } });
    assert.notEqual(r.status, 413, r.message);
    assert.ok(r.status < 300, `${r.status} ${r.message}`);
  });
});
