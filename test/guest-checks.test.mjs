import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
process.env.JWT_SECRET = 'x'.repeat(40);
const { OrdersService } = await import('../dist/orders/orders.service.js');
const { MenuController } = await import('../dist/menu/menu.controller.js');
const { Table } = await import('../dist/tables/entities/table.entity.js');
const { newTableKey } = await import('../dist/tables/table-key.js');
const { issueGuestProof, readGuestProof, GUEST_PROOF_TTL_MS } = await import('../dist/guest-verification/guest-proof.js');
const { GuestVerificationService } = await import('../dist/guest-verification/guest-verification.service.js');
const { redactForGuest, redactForKitchen } = await import('../dist/orders/order-redaction.js');
const { PlatformSettingsService } = await import('../dist/platform/settings.service.js');
const { publicMenuCache } = await import('../dist/common/cache/ttl-cache.js');

const settings = (kv) => new PlatformSettingsService({ query: async () => Object.entries(kv).map(([key, value]) => ({ key, value, encrypted: null, is_secret: false })) }).refresh();
const codeOf = async (p) => { try { await p; return 'OK'; } catch (e) { return e.getResponse?.().code ?? `NO CODE: ${e.message}`; } };
const K1 = newTableKey(); const K2 = newTableKey();

let n = 0;
function harness(restaurant = {}) {
  const tag = ++n; // the flood limits are per table and live as long as the process: every harness has tables of its own
  const outlet = { id: 'r1', slug: 'cafe', name: 'Cafe', organizationId: null, gstPercentage: 5, serviceChargePercentage: 0, operations: null, ...restaurant };
  const tables = [{ id: `t1-${tag}`, restaurantId: outlet.id, tableNumber: 'T01', qrToken: K1 }, { id: `t2-${tag}`, restaurantId: outlet.id, tableNumber: 'T02', qrToken: K2 }];
  const saved = []; const emitted = [];
  const dish = { id: 'm1', restaurantId: outlet.id, name: 'Misal Pav', price: 100, isAvailable: true, modifiers: [] };
  const orders = { findOne: async ({ where }) => saved.find((o) => o.idempotencyKey === where.idempotencyKey) ?? null, create: (x) => x, save: async (x) => { saved.push(x); return x; } };
  // like the database: the key only comes back when the query asks for it
  const row = (t, select) => { if (!t) return null; const { qrToken, ...rest } = t; return select?.qrToken ? { ...rest, qrToken } : rest; };
  const tableRepo = {
    findOne: async ({ where, select }) => row(tables.find((t) => (where.id ? t.id === where.id : t.tableNumber === where.tableNumber)), select),
    find: async () => tables.map((t) => row(t)), save: async (t) => t,
  };
  const ds = { transaction: async (cb) => cb({ getRepository: () => orders, query: async () => [] }) };
  const s = new OrdersService(orders, { create: (x) => x }, { findOne: async () => outlet }, tableRepo, { findOne: async () => dish }, {}, { emitNewOrder: (_s, o) => emitted.push(o), emitTableStatus: (_s, t) => emitted.push(t) }, {}, ds);
  return { s, saved, emitted };
}
const dineIn = (over = {}) => ({ restaurantSlug: 'cafe', orderType: 'DINE_IN', tableNumber: 'T01', tableKey: K1, items: [{ menuItemId: 'm1', quantity: 1 }], ...over });
const takeaway = (over = {}) => ({ restaurantSlug: 'cafe', orderType: 'TAKEAWAY', customerName: 'Asha', consentAccepted: true, items: [{ menuItemId: 'm1', quantity: 1 }], ...over });

describe('a guest can only order for the table whose QR code they scanned', () => {
  beforeEach(() => settings({}));
  it('the scanned table works, written either way', async () => {
    const { s, saved } = harness();
    await s.create(dineIn(), 'a'); await s.create(dineIn({ tableNumber: '1' }), 'b');
    assert.deepEqual(saved.map((o) => o.tableNumber), ['T01', 'T01']);
  });
  it('changing T01 to T02 in the link, dropping the key or inventing one is refused, and nothing is stored', async () => {
    const { s, saved } = harness();
    for (const over of [{ tableNumber: 'T02' }, { tableNumber: '2' }, { tableKey: undefined }, { tableKey: '' }, { tableKey: 'x'.repeat(K1.length) }, { tableKey: K1.toLowerCase() + 'a' }]) {
      assert.equal(await codeOf(s.create(dineIn(over), `t-${JSON.stringify(over)}`)), 'TABLE_KEY_INVALID', JSON.stringify(over));
    }
    assert.equal(saved.length, 0);
  });
  it('a table that has no key yet accepts nobody, rather than everybody', async () => {
    const { s } = harness();
    s.tableRepo.findOne = async () => ({ id: 't1', restaurantId: 'r1', tableNumber: 'T01', qrToken: null });
    for (const tableKey of [undefined, '', 'null']) assert.equal(await codeOf(s.create(dineIn({ tableKey }), `n-${tableKey}`)), 'TABLE_KEY_INVALID');
  });
  it('staff of the outlet need no key; staff of another outlet do', async () => {
    const { s, saved } = harness();
    await s.create(dineIn({ tableNumber: 'T02', tableKey: undefined }), 'w', { role: 'CASHIER', restaurantId: 'r1' });
    assert.equal(saved.length, 1);
    assert.equal(await codeOf(s.create(dineIn({ tableKey: undefined }), 'x', { role: 'CASHIER', restaurantId: 'other' })), 'TABLE_KEY_INVALID');
  });
  it('the key never reaches the kitchen or floor screens with the order', async () => {
    const { s, emitted } = harness();
    await s.create(dineIn(), 'a');
    assert.ok(emitted.length >= 2); assert.ok(!JSON.stringify(emitted).includes(K1));
  });
  it('every new table gets its own long random key', () => {
    const keys = new Set(Array.from({ length: 500 }, () => { const t = new Table(); t.fillKey(); return t.qrToken; }));
    assert.equal(keys.size, 500); for (const k of keys) assert.match(k, /^[\w-]{16}$/);
  });
  it('the menu confirms a table only with its key, and never hands out keys', async () => {
    publicMenuCache.clear?.();
    const c = new MenuController({ getPublicMenu: async () => ({ tables: [{ id: 't1', tableNumber: 'T01', qrToken: K1 }, { id: 't2', tableNumber: 'T02', qrToken: K2 }], restaurant: { slug: 'cafe' }, categories: [], items: [] }) });
    const ask = async (t, k) => (await c.getPublicMenu(`cafe-${Math.random()}`, t, k)).data;
    const ok = await ask('t01', K1); assert.equal(ok.tableNumber, 'T01'); assert.equal(ok.tableCheck, 'OK');
    for (const [t, k] of [['T02', K1], ['T01', undefined], ['T01', 'nope']]) { const r = await ask(t, k); assert.equal(r.tableNumber, null); assert.equal(r.tableCheck, 'WRONG_KEY'); }
    const none = await ask('T77', K1); assert.equal(none.tableNumber, null); assert.equal(none.tableCheck, 'UNKNOWN_TABLE');
    assert.ok(!JSON.stringify([ok, none]).includes(K2)); assert.ok(!('tables' in ok));
  });
});

describe('the proof that a guest confirmed their email', () => {
  const who = { restaurantId: 'r1', phone: '9876543210', email: 'asha@example.com' };
  it('reads back for the same outlet only, until it expires', () => {
    const { token, expiresAt } = issueGuestProof(who);
    assert.deepEqual(readGuestProof(token, 'r1'), { phone: who.phone, email: who.email });
    assert.equal(readGuestProof(token, 'r2'), null);
    assert.equal(readGuestProof(token, 'r1', Date.now() + GUEST_PROOF_TTL_MS + 1), null);
    assert.ok(new Date(expiresAt).getTime() > Date.now());
  });
  it('cannot be edited or forged', () => {
    const { token } = issueGuestProof(who); const [body, sig] = token.split('.');
    const edited = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), p: '9000000000' })).toString('base64url');
    for (const bad of [`${edited}.${sig}`, body, `${body}.`, `${body}.${'A'.repeat(sig.length)}`, '', null, undefined, {}, 'a.b.c', '..']) assert.equal(readGuestProof(bad, 'r1'), null, String(bad));
  });
});

describe('no guest order reaches the kitchen before the guest is confirmed', () => {
  const proof = (o = {}) => issueGuestProof({ restaurantId: 'r1', phone: '9876543210', email: 'asha@example.com', ...o }).token;
  beforeEach(() => settings({ 'email.brevoApiKey': 'k' }));
  after(() => settings({}));

  it('asks for the code, stores nothing, and takes the same order once confirmed', async () => {
    const { s, saved } = harness();
    assert.equal(await codeOf(s.create(dineIn(), 'a')), 'VERIFICATION_REQUIRED');
    assert.equal(await codeOf(s.create(takeaway(), 'b')), 'VERIFICATION_REQUIRED');
    assert.equal(saved.length, 0);
    await s.create(dineIn({ verificationToken: proof() }), 'a');
    assert.equal(saved[0].customerPhone, '9876543210'); assert.equal(saved[0].customerEmail, 'asha@example.com');
    assert.equal(saved[0].contactChannel, 'EMAIL'); assert.ok(saved[0].contactVerifiedAt instanceof Date); assert.ok(saved[0].consentVersion);
  });
  it('the order carries the confirmed contact, never one typed into the request', async () => {
    const { s, saved } = harness();
    await s.create(takeaway({ verificationToken: proof(), customerPhone: '9000000000' }), 'a');
    assert.equal(saved[0].customerPhone, '9876543210');
  });
  it('a proof from another restaurant, or a made-up one, is not accepted', async () => {
    const { s } = harness();
    for (const verificationToken of [proof({ restaurantId: 'r2' }), 'x.y', '']) assert.equal(await codeOf(s.create(dineIn({ verificationToken }), 'a')), 'VERIFICATION_REQUIRED');
  });
  it('everything else is checked first, so nobody waits for a code only to be refused', async () => {
    const { s } = harness();
    assert.equal(await codeOf(s.create(dineIn({ tableNumber: 'T02' }), 'a')), 'TABLE_KEY_INVALID');
    assert.equal(await codeOf(s.create(dineIn({ expectedTotal: 5 }), 'b')), 'PRICE_CHANGED');
  });
  it('attempts without a confirmed guest never use up the allowance of the table', async () => {
    const { s, saved } = harness({ id: 'r-allow' });
    for (let i = 0; i < 20; i++) assert.equal(await codeOf(s.create(dineIn(), `p${i}`)), 'VERIFICATION_REQUIRED');
    await s.create(dineIn({ verificationToken: proof({ restaurantId: 'r-allow' }) }), 'real');
    assert.equal(saved.length, 1);
  });
  it('one confirmed guest cannot flood the kitchen with takeaway orders', async () => {
    const { s, saved } = harness({ id: 'r-flood' });
    const verificationToken = proof({ restaurantId: 'r-flood' });
    for (let i = 0; i < 12; i++) await s.create(takeaway({ verificationToken }), `f${i}`).catch((e) => assert.equal(e.getStatus(), 429));
    assert.equal(saved.length, 6);
  });
  it('a retry with a newer proof is still the same order', async () => {
    const { s, saved } = harness();
    const first = await s.create(dineIn({ verificationToken: proof() }), 'same');
    assert.equal(await s.create(dineIn({ verificationToken: proof({ email: 'b@example.com' }) }), 'same'), first);
    assert.equal(await s.create(dineIn(), 'same'), first);
    assert.equal(saved.length, 1);
  });
  it('staff at the counter are not asked', async () => {
    const { s, saved } = harness();
    await s.create(dineIn({ tableKey: undefined }), 'w', { role: 'STEWARD', restaurantId: 'r1' });
    assert.equal(saved.length, 1); assert.equal(saved[0].contactVerifiedAt, null);
  });
  it('is off only when the platform switches it off or no email can be sent at all', async () => {
    for (const kv of [{ 'email.brevoApiKey': 'k', 'security.guestOrderOtp': false }, {}]) {
      await settings(kv); const { s, saved } = harness();
      await s.create(dineIn(), 'a'); assert.equal(saved.length, 1);
    }
  });
  it('the contact is shown to neither the kitchen nor someone holding the tracking link', () => {
    const o = { id: 'o', customerPhone: '9876543210', customerEmail: 'asha@example.com', contactVerifiedAt: new Date(), contactChannel: 'EMAIL', items: [] };
    for (const f of [redactForGuest, redactForKitchen]) for (const k of ['customerPhone', 'customerEmail', 'contactVerifiedAt', 'contactChannel']) assert.equal(k in f(o), false, `${f.name} ${k}`);
  });
});

describe('asking for a code', () => {
  let sent, okCode, delivered;
  const make = (outlet = { id: 'r1', slug: 'cafe', name: 'Cafe One', isActive: true }) => {
    sent = []; okCode = '123456'; delivered = true; const events = [];
    const otp = { issue: async (...a) => { sent.push(a); return delivered; }, verify: async (_p, _e, c) => c === okCode };
    return { svc: new GuestVerificationService({ findOne: async () => outlet }, otp, { emit: async (...a) => events.push(a) }), events };
  };
  const body = (o = {}) => ({ restaurantSlug: 'cafe', phone: '9876543210', email: ' Asha@Example.com ', consentAccepted: true, ...o });
  beforeEach(() => settings({ 'email.brevoApiKey': 'k' }));
  after(() => settings({}));

  it('sends to the guest, naming the restaurant, and exchanges the right code for a proof', async () => {
    const { svc } = make();
    const r = await svc.requestCode(body());
    assert.equal(r.channel, 'EMAIL'); assert.equal(r.resendAfterSeconds, 60);
    assert.deepEqual(sent[0].slice(0, 2), ['ORDER', 'asha@example.com']); assert.match(JSON.stringify(sent[0]), /Cafe One/);
    assert.equal(await codeOf(svc.confirm({ ...body(), code: '000000' })), 'CODE_WRONG');
    const p = await svc.confirm({ ...body(), code: '123456' });
    assert.deepEqual(readGuestProof(p.token, 'r1'), { phone: '9876543210', email: 'asha@example.com' });
  });
  it('needs the guest to agree first, and an outlet that exists', async () => {
    await assert.rejects(() => make().svc.requestCode(body({ consentAccepted: false })), /Privacy Notice/);
    await assert.rejects(() => make(null).svc.requestCode(body()), /not found/i);
    assert.equal(sent.length, 0);
  });
  it('says so, and tells the operator, when the email provider refuses', async () => {
    const { svc, events } = make(); delivered = false;
    assert.equal(await codeOf(svc.requestCode(body())), 'CODE_NOT_SENT');
    await codeOf(svc.requestCode(body({ email: 'other@example.com' })));
    assert.equal(events.length, 1, 'once, not once per guest'); assert.equal(events[0][1], 'CRITICAL');
    assert.ok(!JSON.stringify(events).includes('example.com'), 'no guest address in the alert');
  });
  it('one outlet cannot be used to send emails without end', async () => {
    const { svc } = make({ id: 'r-spam', slug: 'cafe', name: 'C', isActive: true });
    let refused = 0;
    for (let i = 0; i < 80; i++) await svc.requestCode(body({ email: `g${i}@example.com`, phone: `98${String(10000000 + i)}` })).catch((e) => { assert.equal(e.getStatus(), 429); refused++; });
    assert.ok(refused > 0); assert.ok(sent.length <= 40);
  });
  it('one mobile number cannot collect codes for many addresses', async () => {
    const { svc } = make({ id: 'r-phone', slug: 'cafe', name: 'C', isActive: true });
    for (let i = 0; i < 12; i++) await svc.requestCode(body({ email: `p${i}@example.com`, phone: '9811111111' })).catch((e) => assert.equal(e.getStatus(), 429));
    assert.ok(sent.length <= 5);
  });
});

describe('a switch that needs email says so while it cannot work', () => {
  const list = async (kv) => { const s = new PlatformSettingsService({ query: async () => Object.entries(kv).map(([key, value]) => ({ key, value, encrypted: null, is_secret: false })) }); return Object.fromEntries((await s.list()).settings.map((x) => [x.key, x])); };
  it('order codes: a warning without a provider, none with one or when switched off', async () => {
    assert.match((await list({}))['security.guestOrderOtp'].warning, /not working yet/);
    assert.equal((await list({ 'email.smtpHost': 'mail.test' }))['security.guestOrderOtp'].warning, undefined);
    assert.equal((await list({ 'security.guestOrderOtp': false }))['security.guestOrderOtp'].warning, undefined);
    assert.equal((await list({}))['security.lockoutMinutes'].warning, undefined);
    await settings({});
  });
});
