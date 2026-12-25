/**
 * Inventory against the real stack: a RUNNING API on a THROWAWAY database.
 *   UAT_API=http://localhost:4000/api/v1 DATABASE_URL=... node --test --test-concurrency=1 test/launch-inventory.e2e.test.mjs
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { call, db, dish, ingredient, itemRow, ledgerAgrees, must, onboard, order, PW, recipe, run, stockOf, until } from './support/launch-live.mjs';

let o;
before(async () => { await db.connect(); o = await onboard('inv'); });
after(async () => { await db.end(); });
const edit = (id, items) => call('PATCH', `/orders/${id}/items`, { token: o.token, body: { items: items.map(([menuItemId, quantity]) => ({ menuItemId, quantity })) } });
const cancel = (id, body = { reason: 'guest left' }) => call('POST', `/orders/${id}/cancel`, { token: o.token, body });
const patchIng = (id, body) => call('PATCH', `/inventory/ingredients/${id}?restaurantId=${o.id}`, { token: o.token, body });
const adjust = (id, quantityDelta, extra = {}, headers = {}) => call('POST', `/inventory/ingredients/${id}/adjust?restaurantId=${o.id}`, { token: o.token, headers, body: { quantityDelta, reason: 'recount', ...extra } });

describe('Orders and the stock ledger', () => {
  it('deducts with unit conversion, restores on cancel, once, and the ledger always adds up', async () => {
    const d = await dish(o, 'Paneer Tikka');
    const g = await ingredient(o, { name: 'Paneer', openingStock: 5 });
    must(await recipe(o, d.id, [[g.id, 125, 'GRAM']]), [200, 201]);
    const a = must(await order(o, [[d.id, 3]]), 201);
    assert.equal(await stockOf(g.id), 4.625);
    must(await edit(a.id, [[d.id, 1]]), 200);
    assert.equal(await stockOf(g.id), 4.875);
    must(await edit(a.id, [[d.id, 4]]), 200);
    assert.equal(await stockOf(g.id), 4.5);
    must(await cancel(a.id), [200, 201]);
    assert.equal(await stockOf(g.id), 5);
    assert.equal((await cancel(a.id)).status, 400);
    assert.equal(await stockOf(g.id), 5);
    await ledgerAgrees(g.id);
  });

  it('an order placed before the dish had a recipe never adds stock when it is edited down or cancelled', async () => {
    const d = await dish(o, 'Late Recipe');
    const g = await ingredient(o, { name: 'Late Flour', openingStock: 2 });
    const a = must(await order(o, [[d.id, 5]]), 201);
    must(await recipe(o, d.id, [[g.id, 200, 'GRAM']]), [200, 201]);
    must(await edit(a.id, [[d.id, 1]]), 200);
    assert.equal(await stockOf(g.id), 2, 'nothing was taken for this order, so nothing comes back');
    must(await cancel(a.id), [200, 201]);
    assert.equal(await stockOf(g.id), 2);
    await ledgerAgrees(g.id);
  });

  it('after a recipe grows, editing an older order down gives back no more than that order took', async () => {
    const d = await dish(o, 'Growing Recipe');
    const g = await ingredient(o, { name: 'Growing Rice', openingStock: 10 });
    must(await recipe(o, d.id, [[g.id, 100, 'GRAM']]), [200, 201]);
    const a = must(await order(o, [[d.id, 3]]), 201);
    must(await recipe(o, d.id, [[g.id, 1, 'KG']]), [200, 201]);
    must(await edit(a.id, [[d.id, 1]]), 200);
    assert.ok((await stockOf(g.id)) <= 10, `stock grew to ${await stockOf(g.id)}`);
    must(await cancel(a.id), [200, 201]);
    assert.equal(await stockOf(g.id), 10);
    await ledgerAgrees(g.id);
  });

  it('a big order whose dishes share one ingredient is accepted (the ledger text is shortened, not the order refused)', async () => {
    const g = await ingredient(o, { name: 'Butter', openingStock: 50 });
    const lines = [];
    for (let i = 0; i < 12; i++) {
      const d = await dish(o, `Chef special butter dish number ${i + 1} (large)`);
      must(await recipe(o, d.id, [[g.id, 10, 'GRAM']]), [200, 201]);
      lines.push([d.id, 1]);
    }
    const a = must(await order(o, lines), 201, 'order');
    assert.equal(await stockOf(g.id), 49.88);
    must(await edit(a.id, lines.map(([id]) => [id, 2])), 200, 'edit up');
    assert.equal(await stockOf(g.id), 49.76);
    must(await edit(a.id, lines), 200, 'edit down');
    must(await cancel(a.id, { reason: 'x'.repeat(300), notes: 'y'.repeat(200) }), [200, 201], 'cancel with a long reason');
    assert.equal(await stockOf(g.id), 50);
    await ledgerAgrees(g.id);
  });

  it('ten guests racing for the last three plates: exactly three orders, stock never negative, the dish sells out and comes back', async () => {
    const d = await dish(o, 'Last Plates');
    const g = await ingredient(o, { name: 'Prawns', unit: 'PIECE', openingStock: 3 });
    must(await recipe(o, d.id, [[g.id, 1, 'PIECE']]), [200, 201]);
    const rs = await Promise.all(Array.from({ length: 10 }, () => order(o, [[d.id, 1]])));
    assert.equal(rs.filter((r) => r.status === 201).length, 3);
    assert.ok(rs.every((r) => [201, 400].includes(r.status)), rs.map((r) => r.status).join());
    assert.equal(await stockOf(g.id), 0);
    await ledgerAgrees(g.id);
    assert.ok(await until(async () => (await itemRow(d.id)).is_available === false), 'sold out');
    must(await cancel(rs.find((r) => r.status === 201).data.id), [200, 201]);
    assert.ok(await until(async () => (await itemRow(d.id)).is_available === true), 'back on sale');
  });
});

describe('Editing an ingredient', () => {
  it('saving the alert level while orders are coming in never undoes a deduction', async () => {
    const d = await dish(o, 'Busy Dish');
    const g = await ingredient(o, { name: 'Busy Oil', unit: 'LITRE', openingStock: 1000 });
    must(await recipe(o, d.id, [[g.id, 1, 'LITRE']]), [200, 201]);
    const work = [];
    for (let i = 0; i < 40; i++) { work.push(order(o, [[d.id, 1]])); work.push(patchIng(g.id, { minimumStock: i })); }
    const rs = await Promise.all(work);
    const placed = rs.filter((r) => r.status === 201).length;
    assert.ok(placed > 0 && rs.every((r) => [200, 201].includes(r.status)), rs.map((r) => r.status).join());
    assert.equal(await stockOf(g.id), 1000 - placed);
    await ledgerAgrees(g.id);
  });

  it('a counted unit cannot be swapped under existing stock or recipes; correcting a fresh, empty ingredient is fine', async () => {
    const d = await dish(o, 'Unit Dish');
    const g = await ingredient(o, { name: 'Unit Sugar', openingStock: 5 });
    must(await recipe(o, d.id, [[g.id, 50, 'GRAM']]), [200, 201]);
    const r = await patchIng(g.id, { unit: 'LITRE' });
    assert.equal(r.status, 400, 'a mass ingredient in a recipe cannot become a volume');
    assert.equal((await patchIng(g.id, { unit: 'GRAM' })).status, 400, '5 KG must not silently become 5 GRAM');
    assert.equal((await patchIng(g.id, { unit: 'KG', costPerUnit: 45 })).status, 200, 'sending the same unit is not a change');
    must(await order(o, [[d.id, 1]]), 201, 'the dish still sells');
    const fresh = await ingredient(o, { name: 'Unit Typo', openingStock: 0 });
    assert.equal((await patchIng(fresh.id, { unit: 'PIECE' })).status, 200);
  });

  it('an ingredient that a live recipe uses cannot be archived; the message names the dish', async () => {
    const d = await dish(o, 'Archive Dish');
    const g = await ingredient(o, { name: 'Archive Salt', openingStock: 5 });
    must(await recipe(o, d.id, [[g.id, 5, 'GRAM']]), [200, 201]);
    const r = await patchIng(g.id, { isActive: false });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.text, /Archive Dish/);
    must(await call('DELETE', `/inventory/recipes/menu-item/${d.id}?restaurantId=${o.id}`, { token: o.token }), 200);
    must(await patchIng(g.id, { isActive: false }), 200);
    must(await patchIng(g.id, { isActive: true }), 200);
  });
});

describe('Automatic sold out', () => {
  it('follows the recipe: a recipe that cannot be made hides the dish at once; a smaller recipe, or none, brings it back', async () => {
    const d = await dish(o, 'Recipe Follows');
    const g = await ingredient(o, { name: 'Saffron', unit: 'GRAM', openingStock: 1 });
    must(await recipe(o, d.id, [[g.id, 5, 'GRAM']]), [200, 201]);
    assert.deepEqual(await itemRow(d.id), { is_available: false, auto_disabled: true });
    must(await recipe(o, d.id, [[g.id, 1, 'GRAM']]), [200, 201]);
    assert.deepEqual(await itemRow(d.id), { is_available: true, auto_disabled: false });
    must(await recipe(o, d.id, [[g.id, 5, 'GRAM']]), [200, 201]);
    must(await call('DELETE', `/inventory/recipes/menu-item/${d.id}?restaurantId=${o.id}`, { token: o.token }), 200);
    assert.deepEqual(await itemRow(d.id), { is_available: true, auto_disabled: false }, 'no recipe: nothing can switch it back on later, so it must not stay hidden');
  });
  it('never touches a dish a manager hid by hand', async () => {
    const d = await dish(o, 'Hidden By Hand');
    const g = await ingredient(o, { name: 'Hand Milk', unit: 'LITRE', openingStock: 1 });
    must(await recipe(o, d.id, [[g.id, 1, 'LITRE']]), [200, 201]);
    must(await call('PATCH', `/menu/items/${d.id}/availability`, { token: o.token, body: { isAvailable: false } }), 200);
    must(await adjust(g.id, -1), [200, 201]);
    must(await adjust(g.id, 5), [200, 201]);
    assert.deepEqual(await itemRow(d.id), { is_available: false, auto_disabled: false });
    must(await call('DELETE', `/inventory/recipes/menu-item/${d.id}?restaurantId=${o.id}`, { token: o.token }), 200);
    assert.equal((await itemRow(d.id)).is_available, false);
  });
});

describe('Deliveries, precision and bad input', () => {
  it('weighted average cost, and the same delivery sent twice (also at the same moment) counts once', async () => {
    const g = await ingredient(o, { name: 'WAC Rice', openingStock: 10, costPerUnit: 50 });
    const key = crypto.randomUUID();
    const send = () => call('POST', '/inventory/receive', { token: o.token, headers: { 'x-idempotency-key': key }, body: { restaurantId: o.id, supplierName: 'Metro', items: [{ ingredientId: g.id, quantity: 30, costPerUnit: 70 }] } });
    const rs = await Promise.all([send(), send(), send()]);
    assert.ok(rs.every((r) => r.status < 300), rs.map((r) => `${r.status} ${r.text}`).join(' | '));
    must(await send(), [200, 201]);
    assert.equal(await stockOf(g.id), 40);
    const row = (await db.query('SELECT cost_per_unit FROM ingredients WHERE id=$1', [g.id])).rows[0];
    assert.equal(Number(row.cost_per_unit), 65, '(10 x 50 + 30 x 70) / 40');
    await ledgerAgrees(g.id);
  });
  it('a double tap on Add creates one ingredient', async () => {
    const add = (headers) => call('POST', '/inventory/ingredients', { token: o.token, headers, body: { restaurantId: o.id, name: 'Double Tap', unit: 'KG', openingStock: 5 } });
    const rs = await Promise.all([add(), add(), add()]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409, 409]);
    const key = { 'x-idempotency-key': crypto.randomUUID() };
    const one = await call('POST', '/inventory/ingredients', { token: o.token, headers: key, body: { restaurantId: o.id, name: 'Keyed', unit: 'KG', openingStock: 5 } });
    const two = await call('POST', '/inventory/ingredients', { token: o.token, headers: key, body: { restaurantId: o.id, name: 'Keyed', unit: 'KG', openingStock: 5 } });
    assert.deepEqual([one.status, two.status], [201, 201], two.text);
    assert.equal(two.data.id, one.data.id, 'a retry answers with the ingredient already created');
  });
  it('the same adjustment sent three times at once counts once', async () => {
    const g = await ingredient(o, { name: 'Adj Rice', openingStock: 10 });
    const key = crypto.randomUUID();
    const rs = await Promise.all([1, 2, 3].map(() => adjust(g.id, -2, {}, { 'x-idempotency-key': key })));
    assert.ok(rs.every((r) => r.status < 300), rs.map((r) => `${r.status} ${r.text}`).join(' | '));
    assert.equal(await stockOf(g.id), 8);
    await ledgerAgrees(g.id);
  });
  it('a delivery key used by one restaurant never swallows the delivery of another', async () => {
    const p = await onboard('inv2');
    const mine = await ingredient(o, { name: 'Shared Key', openingStock: 0 });
    const theirs = await ingredient(p, { name: 'Shared Key', openingStock: 0 });
    const headers = { 'x-idempotency-key': `delivery-1-${run}` };
    must(await call('POST', '/inventory/receive', { token: o.token, headers, body: { restaurantId: o.id, items: [{ ingredientId: mine.id, quantity: 4 }] } }), [200, 201]);
    const r = await call('POST', '/inventory/receive', { token: p.token, headers, body: { restaurantId: p.id, items: [{ ingredientId: theirs.id, quantity: 7 }] } });
    must(r, [200, 201]);
    assert.equal(await stockOf(theirs.id), 7);
    assert.ok(!JSON.stringify(r.body).includes(mine.id), 'no other restaurant data in the answer');
  });
  it('a pinch from a kilo jar is really deducted: a portion too small for the stock unit is refused, not ignored', async () => {
    const d = await dish(o, 'Saffron Milk');
    const g = await ingredient(o, { name: 'Saffron Jar', openingStock: 1 });
    const r = await recipe(o, d.id, [[g.id, 0.4, 'GRAM']]);
    assert.equal(r.status, 400, 'below a thousandth of the stock unit nothing would ever be deducted');
    assert.match(r.text, /Saffron Jar/);
    must(await recipe(o, d.id, [[g.id, 1, 'GRAM']]), [200, 201]);
  });
  it('oversized text and numbers are refused with a message, never a server error', async () => {
    const g = await ingredient(o, { name: 'Limits', openingStock: 1 });
    const long = 'n'.repeat(400);
    const tries = {
      'long name': () => call('POST', '/inventory/ingredients', { token: o.token, body: { restaurantId: o.id, name: long, unit: 'KG' } }),
      'blank name': () => call('POST', '/inventory/ingredients', { token: o.token, body: { restaurantId: o.id, name: '   ', unit: 'KG' } }),
      'long sku': () => call('POST', '/inventory/ingredients', { token: o.token, body: { restaurantId: o.id, name: 'x1', sku: long, unit: 'KG' } }),
      'huge opening stock': () => call('POST', '/inventory/ingredients', { token: o.token, body: { restaurantId: o.id, name: 'x2', unit: 'KG', openingStock: 1e12 } }),
      'huge cost': () => call('POST', '/inventory/ingredients', { token: o.token, body: { restaurantId: o.id, name: 'x3', unit: 'KG', costPerUnit: 1e9 } }),
      'rename to a long name': () => patchIng(g.id, { name: long }),
      'rename to blank': () => patchIng(g.id, { name: '  ' }),
      'huge minimum': () => patchIng(g.id, { minimumStock: 1e12 }),
      'huge adjustment': () => adjust(g.id, 1e12),
      'adjustment below the ledger precision': () => adjust(g.id, 0.0001),
      'huge delivery': () => call('POST', '/inventory/receive', { token: o.token, body: { restaurantId: o.id, items: [{ ingredientId: g.id, quantity: 1e12 }] } }),
      'huge recipe quantity': async () => recipe(o, (await dish(o, 'Huge')).id, [[g.id, 1e12, 'KG']]),
    };
    const bad = [];
    for (const [what, go] of Object.entries(tries)) { const r = await go(); if (r.status !== 400) bad.push(`${what}: ${r.status}`); }
    assert.deepEqual(bad, []);
    // text that only describes the movement is shortened instead
    must(await adjust(g.id, 1, { reason: 'r'.repeat(300) }), [200, 201], 'a 300-character reason is allowed by the form');
    must(await call('POST', '/inventory/receive', { token: o.token, body: { restaurantId: o.id, supplierName: 's'.repeat(150), invoiceNumber: 'i'.repeat(100), items: [{ ingredientId: g.id, quantity: 1, notes: 'z'.repeat(200) }] } }), [200, 201], 'long delivery details');
    await ledgerAgrees(g.id);
  });
});

describe('The stock ledger screen', () => {
  it('answers with the movements, who made them and nothing secret about that person', async () => {
    const g = await ingredient(o, { name: 'Ledger Rice', openingStock: 3 });
    must(await adjust(g.id, -1), [200, 201]);
    const r = await call('GET', `/inventory/movements?restaurantId=${o.id}&ingredientId=${g.id}&limit=50`, { token: o.token });
    must(r, 200, 'movements');
    assert.deepEqual(r.data.items.map((m) => m.quantity), [-1, 3]);
    assert.equal(r.data.items[0].ingredient.name, 'Ledger Rice');
    assert.deepEqual(Object.keys(r.data.items[0].actor).sort(), ['id', 'name', 'role']);
    assert.doesNotMatch(JSON.stringify(r.body), /password|pinHash|pinCode|totp|recovery|\$2[aby]\$/i);
    const last = await call('GET', `/inventory/movements?restaurantId=${o.id}&ingredientId=${g.id}&limit=1&page=2`, { token: o.token });
    assert.equal(last.data.total, 2);
    assert.equal(last.data.items[0].type, 'OPENING_STOCK');
  });
  it('another restaurant cannot read it', async () => {
    const p = await onboard('inv3');
    assert.equal((await call('GET', `/inventory/movements?restaurantId=${o.id}`, { token: p.token })).status, 403);
  });
});

describe('The kitchen sees quantities, never purchase costs', () => {
  it('no inventory answer to a CHEF contains a cost', async () => {
    const email = `chef-la-${run}@example.com`;
    must(await call('POST', `/restaurants/${o.id}/staff`, { token: o.token, body: { name: 'Chef', email, password: PW, role: 'CHEF' } }), 201);
    const first = must(await call('POST', '/auth/login', { body: { email, password: PW } }), [200, 201]).accessToken;
    const token = must(await call('POST', '/auth/change-password', { token: first, body: { currentPassword: PW, newPassword: 'Banyan-Leaf-Wada-58' } }), 200).accessToken;
    const d = await dish(o, 'Chef Dish');
    const g = await ingredient(o, { name: 'Chef Rice', openingStock: 1, minimumStock: 5, costPerUnit: 777 });
    must(await recipe(o, d.id, [[g.id, 5, 'GRAM']]), [200, 201]);
    const leaks = [];
    for (const p of ['ingredients', `ingredients/${g.id}`, 'alerts', 'movements', 'recipes', `recipes/menu-item/${d.id}`]) {
      const r = await call('GET', `/inventory/${p}${p.includes('?') ? '&' : '?'}restaurantId=${o.id}`, { token });
      must(r, 200, p);
      if (/costPerUnit/.test(JSON.stringify(r.body))) leaks.push(p);
    }
    assert.deepEqual(leaks, []);
    const own = await call('GET', `/inventory/recipes/menu-item/${d.id}?restaurantId=${o.id}`, { token: o.token });
    assert.equal(own.data.ingredients[0].ingredient.costPerUnit, 777, 'the owner still sees costs');
  });
});
