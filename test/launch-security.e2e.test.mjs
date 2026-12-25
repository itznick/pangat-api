/**
 * Live regression tests for the launch security review. Needs an API on a THROWAWAY database with sign-up enabled:
 *   DATABASE_URL=... THROTTLE_DISABLED=true PORT=4000 node dist/main &   node test/support/enable-signup.mjs
 *   UAT_API=http://localhost:4000/api/v1 DATABASE_URL=... node --test test/launch-security.e2e.test.mjs
 */
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import pg from 'pg'
import { tableKey } from './support/table-key.mjs';

const API = process.env.UAT_API || 'http://localhost:4000/api/v1'
const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
const PW = 'Sturdy-Mango-7731'
const uid = () => crypto.randomBytes(5).toString('hex')

async function call(method, path, { token, body, headers } = {}) {
  const r = await fetch(API + path, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
  const j = await r.json().catch(() => null)
  return { status: r.status, data: j?.data, message: String(j?.message ?? '') }
}
const signup = (o = {}) => {
  const u = uid()
  return call('POST', '/onboarding', { body: { brandName: `Brand ${u}`, ownerFullName: 'Owner', mobileNumber: '9876543210', email: `owner-${u}@example.com`, password: PW, outletName: `Outlet ${u}`, slug: `lsec-${u}`, indoorTableCount: 1, outdoorTableCount: 0, upiVpa: 'victim@okaxis', kitchenPin: '4826', ...o } })
}
async function owner() {
  const r = await signup()
  assert.equal(r.status, 201, r.message)
  return { token: r.data.accessToken, outlet: r.data.outlet, organizationId: r.data.organization.id }
}
async function platformAdmin(permissions) {
  // Only the hash is written here, copied from an owner this file just created, so the password is known without the bootstrap secret
  const o = await owner(), email = `plat-${uid()}@example.com`
  await db.query(`INSERT INTO staff (name, email, password_hash, role, is_platform_admin, platform_role, platform_permissions)
                  SELECT 'Platform', $1, password_hash, 'PLATFORM_SUPER_ADMIN', true, $3, $4 FROM staff WHERE organization_id = $2 AND role = 'SUPER_OWNER'`, [email, o.organizationId, permissions ? 'SUPPORT' : 'OWNER', permissions ? JSON.stringify(permissions) : null])
  const l = await call('POST', '/auth/login', { body: { email, password: PW } })
  assert.equal(l.status, 200, l.message)
  return l.data
}

before(() => db.connect())
after(() => db.end())

describe('an outlet link shaped like another outlet\'s ID', () => {
  it('is refused at sign-up and when adding an outlet', async () => {
    const victim = await owner()
    const s = await signup({ slug: victim.outlet.id })
    assert.equal(s.status, 400); assert.match(s.message, /reserved/)
    assert.equal((await call('POST', '/organizations/outlets', { token: victim.token, body: { name: 'x', slug: crypto.randomUUID() } })).status, 400)
  })
  it('cannot reach the other restaurant\'s UPI ID or reviews even if such an outlet already exists', async () => {
    const victim = await owner(), attacker = await owner()
    await db.query('UPDATE restaurants SET slug = $1 WHERE id = $2', [victim.outlet.id, attacker.outlet.id])
    await call('PATCH', `/restaurants/${victim.outlet.id}/settings`, { token: attacker.token, body: { upiVpa: 'attacker@ybl', name: 'Taken over' } })
    const v = (await db.query('SELECT name, upi_vpa FROM restaurants WHERE id = $1', [victim.outlet.id])).rows[0]
    assert.deepEqual(v, { name: victim.outlet.name, upi_vpa: 'victim@okaxis' })
  })
})

describe('sessions', () => {
  it('a reactivated member must sign in again: tokens from before the deactivation stay dead', async () => {
    const o = await owner(), email = `m-${uid()}@example.com`, path = `/restaurants/${o.outlet.id}/staff`
    const m = await call('POST', path, { token: o.token, body: { name: 'Member', email, password: PW, role: 'CASHIER' } })
    const old = (await call('POST', '/auth/login', { body: { email, password: PW } })).data.accessToken
    await new Promise((r) => setTimeout(r, 1100)) // token times have one-second resolution
    assert.equal((await call('PATCH', `${path}/${m.data.id}`, { token: o.token, body: { isActive: false } })).status, 200)
    assert.equal((await call('PATCH', `${path}/${m.data.id}`, { token: o.token, body: { isActive: true } })).status, 200)
    assert.equal((await call('GET', '/auth/me', { token: old })).status, 401)
    assert.equal((await call('POST', '/auth/login', { body: { email, password: PW } })).status, 200)
  })
})

describe('bad input gets an answer, not "Internal server error"', () => {
  it('simultaneous sign-ups for one link: exactly one wins, the others get 409 or 400 and leave nothing behind', async () => {
    const slug = `race-${uid()}`
    const r = await Promise.all([1, 2, 3].map(() => signup({ slug })))
    assert.equal(r.filter((x) => x.status === 201).length, 1, r.map((x) => x.status).join())
    assert.ok(r.every((x) => [201, 400, 409].includes(x.status)), r.map((x) => x.status).join())
  })
  it('kitchen PIN sign-in and the billing webhook survive any body', async () => {
    for (const body of [undefined, {}, { pinCode: 1234, outletSlug: 'x' }, { pinCode: { a: 1 }, outletSlug: ['x'] }, { pinCode: '1234', outletSlug: 5 }]) {
      assert.equal((await call('POST', '/auth/kds-pin-login', { body })).status, 400, JSON.stringify(body))
    }
    assert.ok((await call('POST', '/subscriptions/webhook/razorpay')).status < 500)
  })
  it('null never blanks a setting or a member', async () => {
    const o = await owner()
    for (const k of ['name', 'upiVpa', 'gstPercentage', 'serviceChargePercentage', 'isVegOnly', 'kdsNewOrderAlert']) {
      assert.equal((await call('PATCH', `/restaurants/${o.outlet.slug}/settings`, { token: o.token, body: { [k]: null } })).status, 400, k)
    }
    assert.equal((await db.query('SELECT upi_vpa FROM restaurants WHERE id = $1', [o.outlet.id])).rows[0].upi_vpa, 'victim@okaxis') // was saved as the text "null"
    assert.equal((await call('PATCH', '/auth/me', { token: o.token, body: { name: null, phone: null } })).status, 200)
    assert.equal((await call('GET', '/restaurants/not-an-id/staff', { token: o.token })).status, 404)
  })
})

describe('erasure of a guest\'s details', () => {
  it('also removes what they typed as dish notes, on request and in the retention sweep; other guests and amounts are untouched', async () => {
    const { accessToken: token } = await platformAdmin(null), o = await owner()
    const item = (await db.query('SELECT id FROM menu_items WHERE restaurant_id = $1 LIMIT 1', [o.outlet.id])).rows[0].id
    const phone = () => `98${crypto.randomInt(1e7, 9e7)}`
    const order = async (customerPhone) => {
      const r = await fetch(`${API}/orders`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-idempotency-key': uid() + uid() }, body: JSON.stringify({ restaurantSlug: o.outlet.slug, orderType: 'TAKEAWAY', paymentMethod: 'PAY_AT_COUNTER', customerName: 'Asha', customerPhone, consentAccepted: true, items: [{ menuItemId: item, quantity: 1, notes: `Call Asha on ${customerPhone}` }] }) })
      assert.equal(r.status, 201, await r.clone().text())
      return (await r.json()).data.id
    }
    const read = async (id) => (await db.query('SELECT o.customer_phone, o.total_amount, i.notes FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.id = $1', [id])).rows[0]
    const p = phone(), asked = await order(p), old = await order(phone()), other = await order(phone())
    const before = await read(asked)
    const r = await call('POST', '/admin/privacy/erase', { token, body: { phone: p } })
    assert.equal(r.status, 200, r.message); assert.equal(r.data.ordersAnonymised, 1)
    assert.deepEqual(await read(asked), { customer_phone: null, total_amount: before.total_amount, notes: null })
    await db.query("UPDATE orders SET order_status = 'COMPLETED', created_at = now() - interval '13 months' WHERE id = $1", [old])
    const { runPrivacyRetention } = await import('../dist/privacy/retention.js')
    // same result shape as TypeORM's DataSource.query for a write: [rows, count]
    const swept = await runPrivacyRetention({ query: async (sql, params) => { const x = await db.query(sql, params); return [x.rows, x.rowCount] } })
    assert.ok(swept.ordersAnonymised >= 1)
    assert.equal((await read(old)).notes, null)
    assert.match((await read(other)).notes, /Asha/)
  })
})

describe('platform administrators', () => {
  it('outlet records (UPI IDs, phones, emails) go only to roles that may see restaurants', async () => {
    const limited = await platformAdmin(['leads.manage'])
    assert.deepEqual(limited.outlets, [])
    assert.equal((await call('GET', '/organizations/outlets', { token: limited.accessToken })).status, 403)
    const full = await platformAdmin(null)
    assert.ok(full.outlets.length > 0)
    assert.equal((await call('GET', '/organizations/outlets', { token: full.accessToken })).status, 200)
  })
  it('a downloaded report holds every row, not the first 100', async () => {
    const { accessToken: token } = await platformAdmin(null)
    await db.query("INSERT INTO organizations (name) SELECT 'Bulk ' || g FROM generate_series(1, 105) g")
    const total = (await call('GET', '/admin/restaurants?limit=1', { token })).data.total
    assert.ok(total > 100)
    assert.equal((await call('GET', '/admin/reports/data/restaurants', { token })).data.rows, total)
  })
  it('a provisioned outlet link is usable: no leading or trailing hyphen, never empty', async () => {
    const { accessToken: token } = await platformAdmin(null), u = uid()
    const body = (slug) => ({ brandName: 'P', ownerFullName: 'Owner', email: `p-${uid()}@example.com`, mobileNumber: '9876543210', outletName: 'P', slug })
    assert.equal((await call('POST', '/admin/provision', { token, body: body(`Foo Bar ${u}!`) })).status, 201)
    assert.equal((await db.query('SELECT 1 FROM restaurants WHERE slug = $1', [`foo-bar-${u}`])).rowCount, 1)
    assert.equal((await call('POST', '/admin/provision', { token, body: body('!!!') })).status, 400)
  })
  it('an outlet deactivated by the platform takes no orders until it is activated again', async () => {
    const { accessToken: token } = await platformAdmin(null)
    const slug = `lsec-off-${uid()}`
    assert.equal((await signup({ slug })).status, 201)
    const outlet = (await db.query('SELECT r.id, r.slug, m.id AS item FROM restaurants r JOIN menu_items m ON m.restaurant_id = r.id WHERE r.slug = $1 LIMIT 1', [slug])).rows[0]
    const order = async () => call('POST', '/orders', { headers: { 'x-idempotency-key': crypto.randomUUID() }, body: { restaurantSlug: outlet.slug, orderType: 'DINE_IN', tableNumber: 'T01', tableKey: await tableKey(outlet.slug, 'T01'), items: [{ menuItemId: outlet.item, quantity: 1 }], paymentMethod: 'PAY_AT_COUNTER' } })
    const set = (isActive) => call('POST', `/admin/outlets/${outlet.id}/status`, { token, body: { isActive, reason: 'closed for good' } })
    const first = await order()
    assert.equal(first.status, 201, first.message)
    assert.equal((await set(false)).status, 200)
    try {
      assert.equal((await order()).status, 400)
      assert.equal((await call('GET', `/menu/public/${outlet.slug}`)).data.restaurant.ordering.accepting, false)
    } finally {
      await set(true)
    }
    assert.equal((await order()).status, 201)
  })
})

describe('one-time secrets and unusable filters', () => {
  it('a reset link sent many times at once changes the password once', async () => {
    const o = await owner(), raw = crypto.randomBytes(32).toString('hex')
    const staff = (await db.query("UPDATE staff SET reset_token_hash = $1, reset_token_expires_at = now() + interval '1 hour' WHERE organization_id = $2 AND role = 'SUPER_OWNER' RETURNING id", [crypto.createHash('sha256').update(raw).digest('hex'), o.organizationId])).rows[0]
    const all = await Promise.all(Array.from({ length: 5 }, (_, i) => call('POST', '/auth/reset-password', { body: { token: raw, newPassword: `Fresh-Papaya-88${i}1` } })))
    assert.deepEqual(all.map((r) => r.status).sort(), [200, 400, 400, 400, 400])
    assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'PASSWORD_RESET_COMPLETED' AND entity_id = $1", [staff.id])).rows[0].n, 1)
  })
  it('a recovery code sent many times at once signs in once', async () => {
    const o = await owner(), code = 'ABCDE-FGHJK'
    const { createRequire } = await import('node:module')
    const bcrypt = createRequire(import.meta.url)('bcrypt')
    const hashes = [await bcrypt.hash('ABCDEFGHJK', 4), await bcrypt.hash('ZZZZZZZZZZ', 4)]
    const email = (await db.query("UPDATE staff SET totp_enabled = true, totp_recovery_hashes = $1::jsonb WHERE organization_id = $2 AND role = 'SUPER_OWNER' RETURNING email", [JSON.stringify(hashes), o.organizationId])).rows[0].email
    const all = await Promise.all(Array.from({ length: 4 }, () => call('POST', '/auth/login', { body: { email, password: PW, totp: code } })))
    assert.equal(all.filter((r) => r.data?.accessToken).length, 1, all.map((r) => `${r.status} ${r.message}`).join(' | '))
  })
  it('a date or page size nobody can use is not a server error', async () => {
    const { accessToken: token } = await platformAdmin(null)
    for (const path of ['/admin/dashboard?from=garbage', '/admin/payments/overview?from=garbage', '/admin/payments?from=garbage', '/admin/events?limit=-5', '/admin/alerts/deliveries?limit=-5']) {
      const r = await call('GET', path, { token })
      assert.ok(r.status < 500 && r.status !== 404, `${path}: ${r.status} ${r.message}`)
    }
  })
})
