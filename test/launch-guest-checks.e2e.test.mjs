/**
 * Live: a guest can order only for the table they sit at, and only after confirming who they are. RUNNING API, THROWAWAY database.
 * The order codes really travel: the API sends them by SMTP to a tiny mail server in this file, and the test reads them from there.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { call, must, onboard, db, order as walkIn, sleep, until, run } from './support/launch-live.mjs';

const mails = []; let accept = true;
const smtp = net.createServer((s) => {
  let data = false, buf = '', msg = '';
  s.on('error', () => {}); s.write('220 test\r\n');
  s.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data) { if (line === '.') { data = false; mails.push(msg); msg = ''; s.write('250 ok\r\n'); } else msg += `${line}\n`; continue; }
      if (/^RCPT/i.test(line) && !accept) s.write('550 daily limit reached\r\n');
      else if (/^DATA/i.test(line)) { data = true; s.write('354 go\r\n'); } else if (/^QUIT/i.test(line)) { s.write('221 bye\r\n'); s.end(); } else s.write('250 ok\r\n');
    }
  });
});
const text = (m) => m.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const codeFor = async (email) => {
  const m = await until(() => mails.findLast((x) => x.includes(`To: ${email}`)));
  assert.ok(m, `no email arrived for ${email}`); return /Code: (\d{6})/.exec(text(m))[1];
};
const setting = (key, value) => value === null
  ? db.query('DELETE FROM platform_settings WHERE key = $1', [key])
  : db.query(`INSERT INTO platform_settings (key, value, is_secret, updated_by, updated_at) VALUES ($1, $2::jsonb, false, 'test-harness', now()) ON CONFLICT (key) DO UPDATE SET value = $2::jsonb`, [key, JSON.stringify(value)]);
const verifyMode = async (slug) => (await call('GET', `/menu/public/${slug}`)).data.restaurant.guestChecks.verify;
/** The API re-reads its settings every few seconds, and the public menu is cached for three. */
const waitFor = async (slug, want) => assert.ok(await until(async () => (await verifyMode(slug)) === want, 45_000), `the API did not switch to ${want}`);

let A, B, item, bItem, k1, k2, n = 0;
const phoneOf = (i) => `9${String(800000000 + i)}`;
const post = (body, key = crypto.randomUUID(), o = {}) => call('POST', '/orders', { headers: { 'x-idempotency-key': key }, body, ...o });
const dineIn = (over = {}) => ({ restaurantSlug: A.slug, orderType: 'DINE_IN', tableNumber: 'T01', tableKey: k1, paymentMethod: 'PAY_AT_COUNTER', items: [{ menuItemId: item, quantity: 1 }], ...over });
const ask = (o, slug = A.slug) => call('POST', '/guest-verification/code', { body: { restaurantSlug: slug, consentAccepted: true, ...o } });
const confirm = (o, slug = A.slug) => call('POST', '/guest-verification/confirm', { body: { restaurantSlug: slug, consentAccepted: true, ...o } });
async function guest(slug = A.slug) {
  const g = { phone: phoneOf(++n), email: `guest-${run}-${n}@example.com` };
  must(await ask(g, slug), 200, 'code'); const r = must(await confirm({ ...g, code: await codeFor(g.email) }, slug), 200, 'confirm');
  return { ...g, token: r.token };
}
const rows = async (sql, p) => (await db.query(sql, p)).rows;

before(async () => {
  await db.connect();
  await new Promise((ok) => smtp.listen(0, '127.0.0.1', ok));
  A = await onboard('gca'); B = await onboard('gcb');
  const first = async (o) => (await rows('SELECT id FROM menu_items WHERE restaurant_id = $1 AND is_available ORDER BY name LIMIT 1', [o.id]))[0].id;
  item = await first(A); bItem = await first(B);
  const keys = Object.fromEntries((await rows('SELECT table_number, qr_token FROM tables WHERE restaurant_id = $1', [A.id])).map((r) => [r.table_number, r.qr_token]));
  k1 = keys.T01; k2 = keys.T02;
});
after(async () => {
  for (const k of ['email.smtpHost', 'email.smtpPort', 'security.guestOrderOtp']) await setting(k, null);
  await waitFor(A.slug, null); // the suites after this one order without an email provider
  await db.end(); smtp.close();
});

describe('changing the link does not change the table', () => {
  it('the real code opens the table; another table, no code and a made-up code do not', async () => {
    const see = async (q) => (await call('GET', `/menu/public/${A.slug}?${q}`)).data;
    assert.equal((await see(`table=T01&k=${k1}`)).tableNumber, 'T01');
    for (const q of [`table=T02&k=${k1}`, 'table=T02', `table=T01&k=${k2}`, `table=T01&k=${k1}x`]) { const m = await see(q); assert.equal(m.tableNumber, null, q); assert.equal(m.tableCheck, 'WRONG_KEY', q); assert.ok(!JSON.stringify(m).includes(k2)); }
    assert.equal((await see('table=T99&k=x')).tableCheck, 'UNKNOWN_TABLE');
  });
  it('a direct request for someone else’s table is refused and leaves no order', async () => {
    const count = async () => Number((await rows('SELECT count(*) c FROM orders WHERE restaurant_id = $1', [A.id]))[0].c);
    const was = await count();
    for (const over of [{ tableNumber: 'T02' }, { tableNumber: '2' }, { tableNumber: 't02 ' }, { tableKey: undefined }, { tableKey: k2 }, { tableKey: [k1] }, { tableKey: { $ne: '' } }, { orderType: undefined, tableNumber: 'T02' }]) {
      const r = await post(dineIn(over)); assert.ok([400, 403].includes(r.status), JSON.stringify(over)); }
    const other = await post(dineIn({ restaurantSlug: B.slug, items: [{ menuItemId: bItem, quantity: 1 }] }));
    assert.equal(other.code, 'TABLE_KEY_INVALID', 'a table code of restaurant A is worthless at restaurant B');
    assert.equal((await post({ ...dineIn(), orderType: 'TAKEAWAY', customerName: 'X', consentAccepted: true })).status, 400, 'a takeaway cannot name a table');
    assert.equal(await count(), was);
    must(await post(dineIn()), 201, 'the guest at the table');
  });
  it('a renewed code stops the old card at once; only owners and managers can renew or see codes', async () => {
    const t = must(await call('GET', `/tables?restaurantId=${A.id}`, { token: A.token }), 200).find((x) => x.tableNumber === 'T03');
    assert.match(t.qrCodeUrl, new RegExp(`^/r/${A.slug}/t/T03\\?k=${t.qrToken}$`));
    assert.equal((await call('POST', `/tables/${t.id}/new-qr`)).status, 401);
    assert.ok([403, 404].includes((await call('POST', `/tables/${t.id}/new-qr`, { token: B.token })).status), 'another restaurant');
    const fresh = must(await call('POST', `/tables/${t.id}/new-qr`, { token: A.token }), 201);
    assert.notEqual(fresh.qrToken, t.qrToken);
    assert.equal((await post(dineIn({ tableNumber: 'T03', tableKey: t.qrToken }))).code, 'TABLE_KEY_INVALID');
    must(await post(dineIn({ tableNumber: 'T03', tableKey: fresh.qrToken })), 201);
    assert.equal((await rows(`SELECT 1 FROM audit_logs WHERE entity_id = $1 AND action = 'TABLE_QR_RENEWED'`, [t.id])).length, 1);
  });
  it('an outlet that printed cards before this change is told to print new ones, once', async () => {
    const fs = await import('node:fs');
    const sql = fs.readFileSync(new URL('../src/migrations/028_table_keys_and_guest_contact.sql', import.meta.url), 'utf8');
    const O = await onboard('gco'); const qr = async () => must(await call('GET', `/restaurants/${O.id}/readiness`, { token: O.token }), 200).steps.find((x) => x.key === 'qr');
    must(await call('POST', `/restaurants/${O.id}/onboarding/confirm`, { token: O.token, body: { step: 'qrPlaced', done: true } }), [200, 201]); assert.equal((await qr()).status, 'DONE');
    await db.query(sql); assert.equal((await qr()).status, 'DONE', 'cards printed with a code stay good');
    await db.query('UPDATE tables SET qr_token = NULL WHERE restaurant_id = $1', [O.id]); await db.query(sql);
    const q = await qr(); assert.equal(q.status, 'ATTENTION'); assert.match(q.hint, /Print new cards/);
    assert.equal((await rows('SELECT count(DISTINCT qr_token) c, count(*) n FROM tables WHERE restaurant_id = $1 AND length(qr_token) = 32', [O.id]))[0].c, '3', 'every table got its own code');
    must(await call('POST', `/restaurants/${O.id}/onboarding/confirm`, { token: O.token, body: { step: 'qrPlaced', done: true } }), [200, 201]); assert.equal((await qr()).status, 'DONE');
  });
  it('no public answer carries a table code', async () => {
    for (const p of [`/menu/public/${A.slug}`, `/restaurants/${A.slug}`, `/restaurants/${A.id}`]) { const r = await call('GET', p); assert.ok(!JSON.stringify(r.body).includes(k1) && !/qrToken|qr_token/.test(JSON.stringify(r.body)), p); }
  });
});

describe('changing an order link shows nobody else’s order', () => {
  it('an order number alone, a wrong token, and another order’s token are all “not found”', async () => {
    const one = must(await post(dineIn()), 201), two = must(await post(dineIn({ tableNumber: 'T02', tableKey: k2 })), 201);
    must(await call('GET', `/orders/${one.id}?token=${one.trackingToken}`), 200);
    for (const p of [`/orders/${one.id}`, `/orders/${one.id}?token=`, `/orders/${one.id}?token=${'0'.repeat(48)}`, `/orders/${one.id}/bill`, `/orders/${one.id}/bill?token=x`]) assert.equal((await call('GET', p)).status, 404, p);
    // swapping only the order number in your own link must not open the other order
    const swapped = await call('GET', `/orders/${two.id}?token=${one.trackingToken}`);
    assert.notEqual(swapped.data?.id, two.id);
    assert.ok([401, 403, 404].includes((await call('PATCH', `/orders/${two.id}/status`, { body: { status: 'COMPLETED' } })).status));
    assert.ok([400, 404].includes((await call('POST', `/orders/${two.id}/feedback`, { body: { rating: 1, token: one.trackingToken } })).status));
  });
});

describe('no order without a confirmed guest', () => {
  before(async () => { await setting('email.smtpHost', '127.0.0.1'); await setting('email.smtpPort', smtp.address().port); await waitFor(A.slug, 'EMAIL'); });

  it('the order waits for the code, then goes to the kitchen with the guest’s number and email', async () => {
    const key = crypto.randomUUID();
    assert.equal((await post(dineIn(), key)).code, 'VERIFICATION_REQUIRED');
    assert.equal((await rows('SELECT 1 FROM orders WHERE idempotency_key = $1', [key])).length, 0);
    const g = await guest();
    const o = must(await post(dineIn({ verificationToken: g.token }), key), 201);
    const [row] = await rows('SELECT customer_phone, customer_email, contact_channel, contact_verified_at, consent_version FROM orders WHERE id = $1', [o.id]);
    assert.equal(row.customer_phone, g.phone); assert.equal(row.customer_email, g.email); assert.equal(row.contact_channel, 'EMAIL'); assert.ok(row.contact_verified_at && row.consent_version);
    must(await post(dineIn({ verificationToken: g.token })), 201, 'a second round needs no new code');
    const staffView = must(await call('GET', `/orders/${o.id}`, { token: A.token }), 200); assert.equal(staffView.customerEmail, g.email);
    const link = must(await call('GET', `/orders/${o.id}?token=${o.trackingToken}`), 200); assert.ok(!JSON.stringify(link).includes(g.email) && !JSON.stringify(link).includes(g.phone));
  });
  it('the email names the restaurant and never mentions passwords', async () => {
    const g = await guest(); const m = text(mails.findLast((x) => x.includes(g.email)));
    assert.match(m, /Outlet gca/); assert.doesNotMatch(m, /password/i);
  });
  it('takeaway and delivery need it too; the delivery uses the confirmed number', async () => {
    const g = await guest(); const base = { ...dineIn(), tableNumber: undefined, tableKey: undefined, customerName: 'Asha', consentAccepted: true };
    assert.equal((await post({ ...base, orderType: 'TAKEAWAY' })).code, 'VERIFICATION_REQUIRED');
    must(await post({ ...base, orderType: 'TAKEAWAY', verificationToken: g.token }), 201);
    await db.query(`UPDATE restaurants SET operations = COALESCE(operations,'{}'::jsonb) || '{"orderTypes":{"dineIn":true,"takeaway":true,"delivery":true},"payments":{"upi":true,"payAtCounter":true,"cod":true},"delivery":{"feeRupees":0,"minOrderRupees":0}}'::jsonb WHERE id = $1`, [A.id]);
    const d = { ...base, orderType: 'DELIVERY', paymentMethod: 'COD', deliveryAddress: '4 FC Road' };
    assert.equal((await post(d)).code, 'VERIFICATION_REQUIRED');
    assert.equal(must(await post({ ...d, verificationToken: g.token }), 201).customerPhone, g.phone);
  });
  it('a wrong code, a used code, someone else’s code and a sixth guess all fail', async () => {
    const g = { phone: phoneOf(++n), email: `guess-${run}@example.com` }; must(await ask(g), 200);
    const code = await codeFor(g.email), wrong = code === '000000' ? '111111' : '000000';
    assert.equal((await confirm({ ...g, email: `x-${g.email}`, code })).code, 'CODE_WRONG');
    const many = await Promise.all(Array.from({ length: 20 }, () => confirm({ ...g, code: wrong }))); assert.ok(many.every((r) => r.code === 'CODE_WRONG'));
    assert.equal((await confirm({ ...g, code })).code, 'CODE_WRONG', 'dead after five guesses, even with the right code');
    const h = { phone: phoneOf(++n), email: `once-${run}@example.com` }; must(await ask(h), 200); const c2 = await codeFor(h.email);
    const both = await Promise.all([confirm({ ...h, code: c2 }), confirm({ ...h, code: c2 })]);
    assert.equal(both.filter((r) => r.status === 200).length, 1, 'one use');
  });
  it('a proof from restaurant A, or an edited one, opens nothing at B', async () => {
    const g = await guest(); const kb = (await rows(`SELECT qr_token FROM tables WHERE restaurant_id = $1 AND table_number = 'T01'`, [B.id]))[0].qr_token;
    const at = (verificationToken) => post({ ...dineIn(), restaurantSlug: B.slug, tableKey: kb, items: [{ menuItemId: bItem, quantity: 1 }], verificationToken });
    for (const t of [g.token, `${g.token}x`, g.token.split('.')[0], 'x'.repeat(900)]) assert.equal((await at(t)).code, 'VERIFICATION_REQUIRED');
  });
  it('bad details, throwaway mailboxes, no consent and repeat requests send nothing', async () => {
    const was = mails.length; const ok = { phone: phoneOf(++n), email: `bad-${run}@example.com` };
    for (const o of [{ ...ok, phone: '12345' }, { ...ok, phone: '1234567890' }, { ...ok, email: 'nope' }, { ...ok, email: 'a@mailinator.com' }, { ...ok, consentAccepted: false }, { ...ok, extra: 1 }]) assert.equal((await ask(o)).status, 400, JSON.stringify(o));
    assert.equal((await ask(ok, 'no-such-place')).status, 404);
    await sleep(200); assert.equal(mails.length, was);
    must(await ask(ok), 200); assert.equal((await ask(ok)).status, 429, 'one email a minute');
  });
  it('staff take walk-ins without any of it; the kitchen never gets the contact', async () => {
    must(await walkIn(A, [[item, 1]]), 201);
    const pin = must(await call('POST', `/restaurants/${A.id}/kitchen-pin`, { token: A.token, body: { pin: '2468' } }), 201); void pin;
    const kitchen = must(await call('POST', '/auth/kds-pin-login', { body: { pinCode: '2468', outletSlug: A.slug } }), 200).accessToken;
    const seen = JSON.stringify(must(await call('GET', `/orders?restaurantSlug=${A.slug}`, { token: kitchen }), 200)); assert.ok(seen.length > 100); assert.ok(!seen.includes('@example.com') && !/customerPhone|customerEmail/.test(seen));
  });
  it('when the mail provider refuses, the guest is told what to do and the operator is alerted', async () => {
    accept = false; const g = { phone: phoneOf(++n), email: `down-${run}@example.com` };
    try { const r = await ask(g); assert.equal(r.status, 503); assert.equal(r.code, 'CODE_NOT_SENT'); assert.match(r.text, /staff member/); } finally { accept = true; }
    assert.ok((await rows(`SELECT 1 FROM platform_events WHERE type = 'GUEST_CODES_FAILING' AND severity = 'CRITICAL'`)).length >= 1);
    must(await ask(g), 200, 'the same guest can try again at once'); assert.match(await codeFor(g.email), /^\d{6}$/);
  });
  it('erasing a guest by phone number removes the email as well', async () => {
    const g = await guest(); const o = must(await post(dineIn({ tableNumber: 'T02', tableKey: k2, verificationToken: g.token })), 201);
    const { PrivacyService } = await import('../dist/privacy/privacy.service.js');
    const svc = new PrivacyService({ query: async (q, p) => { const r = await db.query(q, p); return /^\s*(UPDATE|DELETE)/.test(q) ? [r.rows, r.rowCount] : r.rows; } }, { record: async () => {} }, {});
    assert.equal((await svc.lookup(g.phone, {})).orders[0].customerEmail, g.email);
    await svc.anonymise(g.phone, {});
    assert.deepEqual((await rows('SELECT customer_phone, customer_email FROM orders WHERE id = $1', [o.id]))[0], { customer_phone: null, customer_email: null });
  });
  it('the platform can switch it off in an emergency, and orders flow again', async () => {
    await setting('security.guestOrderOtp', false); await waitFor(A.slug, null);
    must(await post(dineIn({ tableNumber: 'T02', tableKey: k2 })), 201);
  });
});
