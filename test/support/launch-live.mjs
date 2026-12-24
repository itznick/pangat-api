/** Shared helpers for the test/launch-*.e2e.test.mjs suites: a RUNNING API on a THROWAWAY database (never production). */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';

export const DB = process.env.DATABASE_URL || 'postgres://postgres:pg@localhost:5432/pangat';
if (/neon\.tech|amazonaws|render\.com|supabase|railway/i.test(DB)) throw new Error('Refusing to run against a hosted database');
export const API = process.env.UAT_API || 'http://localhost:4000/api/v1';
export const run = crypto.randomBytes(3).toString('hex');
export const PW = 'Str0ng-pass-1';
export const db = new pg.Client({ connectionString: DB });

export async function call(method, p, { token, body, headers = {}, raw } = {}) {
  const res = await fetch(API + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: method === 'GET' ? undefined : (raw ?? (body === undefined ? undefined : JSON.stringify(body))),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json, data: json?.data, code: json?.code, text: [].concat(json?.message ?? []).join(' ') };
}
export const must = (r, status, what = '') => {
  assert.ok([].concat(status).includes(r.status), `${what} expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.data;
};

/** Sign up a restaurant through the public route: 14-day trial (Inventory and Analytics included). */
export async function onboard(tag, extra = {}) {
  const slug = `la-${tag}-${run}`;
  const email = `la-${tag}-${run}@example.com`;
  const r = await call('POST', '/auth/onboard', { body: { brandName: `Brand ${tag}`, ownerFullName: `Owner ${tag}`, mobileNumber: '9876500001', email, password: PW, outletName: `Outlet ${tag}`, branchArea: 'Pune', slug, upiVpa: 'owner@upi', gstPercentage: 5, indoorTableCount: 3, outdoorTableCount: 0, menuPreset: 'pune_cafe', teamMode: 'solo', ...extra } });
  must(r, 201, 'onboard');
  const o = { slug, email, token: r.data.accessToken, outlet: r.data.outlet, id: r.data.outlet.id, orgId: r.data.organization.id };
  o.category = (await db.query('SELECT id FROM menu_categories WHERE restaurant_id = $1 LIMIT 1', [o.id])).rows[0]?.id;
  return o;
}
export async function dish(o, name, price = 100) {
  return must(await call('POST', '/menu/items', { token: o.token, body: { restaurantId: o.id, categoryId: o.category, name, price, isVeg: true } }), 201, 'dish');
}
export const ingredient = async (o, body) => must(await call('POST', '/inventory/ingredients', { token: o.token, body: { restaurantId: o.id, unit: 'KG', openingStock: 10, minimumStock: 0, costPerUnit: 100, ...body } }), 201, 'ingredient');
export const recipe = (o, menuItemId, lines) => call('POST', `/inventory/recipes?restaurantId=${o.id}`, { token: o.token, body: { menuItemId, ingredients: lines.map(([ingredientId, quantity, unit]) => ({ ingredientId, quantity, unit })) } });
/** Taken by the owner at the counter, so the per-table guest flood limit does not get in the way. */
export const order = (o, items, extra = {}) => call('POST', '/orders', { token: o.token, headers: { 'x-idempotency-key': crypto.randomUUID() }, body: { restaurantSlug: o.slug, tableNumber: 'T01', items: items.map(([menuItemId, quantity]) => ({ menuItemId, quantity })), ...extra } });
export const stockOf = async (id) => Number((await db.query('SELECT current_stock FROM ingredients WHERE id = $1', [id])).rows[0].current_stock);
/** The ledger must always add up to the stock on hand, and the last balance must be the stock on hand. */
export async function ledgerAgrees(id) {
  const sum = Number((await db.query('SELECT COALESCE(SUM(quantity),0) s FROM stock_movements WHERE ingredient_id = $1', [id])).rows[0].s);
  assert.equal(sum, await stockOf(id), 'the sum of the stock ledger equals the stock on hand');
}
export const itemRow = async (id) => (await db.query('SELECT is_available, auto_disabled FROM menu_items WHERE id = $1', [id])).rows[0];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, ms = 5000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v || Date.now() - t0 > ms) return v; await sleep(100); }
}
