/**
 * Sales reports reconciled against orders worked out BY HAND. A RUNNING API on a THROWAWAY database.
 *   UAT_API=http://localhost:4000/api/v1 DATABASE_URL=... node --test --test-concurrency=1 test/launch-reports.e2e.test.mjs
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { call, db, dish, must, onboard, order } from './support/launch-live.mjs';

let o, A, B;
const istDay = (offset = 0) => new Date(Date.now() + 5.5 * 3600_000 + offset * 864e5).toISOString().slice(0, 10);
/** An instant given as local (IST) wall-clock time. */
const ist = (day, time) => new Date(`${day}T${time}+05:30`);
const paid = (id) => call('PATCH', `/orders/${id}/mark-paid`, { token: o.token, body: {} });
const refund = (id, amount) => call('POST', `/orders/${id}/refund`, { token: o.token, body: { refundMethod: 'COUNTER_CASH', amount, reason: 'guest complaint', idempotencyKey: crypto.randomUUID() } });
/** Food that was served is refunded directly; before that, a paid order is refunded by cancelling it. */
const serve = async (id, delivery = false) => { for (const status of ['PREPARING', 'READY', ...(delivery ? ['DISPATCHED'] : []), 'COMPLETED']) must(await call('PATCH', `/orders/${id}/status`, { token: o.token, body: { status } }), 200, status); };
const cancel = (id) => call('POST', `/orders/${id}/cancel`, { token: o.token, body: { reason: 'guest left' } });
const at = (id, when) => db.query('UPDATE orders SET created_at = $2 WHERE id = $1', [id, when]);
const summary = (q) => call('GET', `/reports/summary?restaurantSlug=${o.slug}${q}`, { token: o.token });
const place = async (items, extra, total, when) => {
  const r = must(await order(o, items, extra), 201, 'order');
  assert.equal(Number(r.totalAmount), total, 'bill total worked out by hand');
  await at(r.id, when);
  return r.id;
};

before(async () => {
  await db.connect();
  o = await onboard('rep');
  must(await call('PATCH', `/restaurants/${o.slug}/settings`, { token: o.token, body: { gstPercentage: 5, serviceChargePercentage: 10 } }), 200, 'settings');
  A = (await dish(o, 'Dish A', 100)).id;
  B = (await dish(o, 'Dish B', 250)).id;
  const today = istDay();
  const start = ist(today, '00:00:00');
  // 450 food + 45 service + 24.75 GST, one second before midnight yesterday
  const one = await place([[A, 2], [B, 1]], { addServiceCharge: true }, 519.75, ist(istDay(-1), '23:59:59'));
  // 100 + 5, on the stroke of midnight
  const two = await place([[A, 1]], { orderType: 'TAKEAWAY', tableNumber: undefined, customerName: 'Ravi', customerPhone: '9876543210', consentAccepted: true }, 105, start);
  // 500 + 30 delivery + 26.50 GST, 100 handed back
  const three = await place([[B, 2]], { orderType: 'DELIVERY', tableNumber: undefined, customerName: 'Sita', customerPhone: '9876543211', deliveryAddress: '4 FC Road, Pune', consentAccepted: true }, 556.5, start);
  // 300 + 15, handed back in full
  const four = await place([[A, 3]], {}, 315, start);
  // 250 + 12.50, not paid yet
  await place([[B, 1]], {}, 262.5, start);
  // cancelled before payment; and paid, then cancelled and refunded
  const six = await place([[A, 1]], {}, 105, start);
  const seven = await place([[A, 1]], {}, 105, start);
  // eight days ago: outside the range
  const eight = await place([[A, 1]], { addServiceCharge: true }, 115.5, ist(istDay(-8), '12:00:00'));
  for (const id of [one, two, three, four, seven, eight]) must(await paid(id), 200, 'paid');
  await serve(three, true);
  await serve(four);
  must(await refund(three, 100), [200, 201], 'part refund');
  must(await refund(four, 315), [200, 201], 'full refund');
  must(await cancel(six), [200, 201], 'cancel');
  must(await cancel(seven), [200, 201], 'cancel paid');
  must(await refund(seven, 105), [200, 201], 'refund of the cancelled one');
});
after(async () => { await db.end(); });

describe('Sales summary', () => {
  it('matches the hand-made ledger, and its parts add up to net sales', async () => {
    const r = must(await summary(`&from=${istDay(-1)}&to=${istDay()}`), 200);
    const t = r.totals;
    assert.deepEqual(
      { orders: t.orders, paid: t.paidOrders, pending: t.pendingOrders, gross: t.grossSales, refunds: t.refunds, net: t.netSales, outstanding: t.outstanding },
      { orders: 5, paid: 4, pending: 1, gross: 1496.25, refunds: 415, net: 1081.25, outstanding: 262.5 });
    // the part refund keeps 456.50 of 556.50, so 410.15 of 500 food, 24.61 of 30 delivery and 21.74 of 26.50 GST
    assert.deepEqual([t.subtotal, t.serviceCharge, t.deliveryFees, t.gstCollected, t.gstRefunded], [960.15, 45, 24.61, 51.49, 19.76]);
    assert.equal(Math.round((t.subtotal + t.serviceCharge + t.deliveryFees + t.gstCollected) * 100), Math.round(t.netSales * 100));
    assert.deepEqual(r.cancelled, { orders: 2, refunded: 105 });
    assert.deepEqual(r.daily, [{ day: istDay(-1), orders: 1, sales: 519.75 }, { day: istDay(), orders: 4, sales: 561.5 }]);
    assert.deepEqual(Object.fromEntries(r.byOrderType.map((x) => [x.type, x.sales])), { DINE_IN: 519.75, TAKEAWAY: 105, DELIVERY: 456.5 });
    assert.equal(r.byPaymentMethod.reduce((a, x) => a + x.sales, 0), 1081.25);
    assert.deepEqual(r.topItems.map((x) => [x.name, x.quantity, x.revenue]), [['Dish A', 3, 300], ['Dish B', 3, 750]].sort((a, b) => b[2] - a[2]));
    assert.deepEqual(r.hourly, [{ hour: 0, orders: 4 }, { hour: 23, orders: 1 }]);
  });
  it('the day changes at midnight in India, for the dashboard too', async () => {
    const y = must(await summary(`&from=${istDay(-1)}&to=${istDay(-1)}`), 200);
    assert.deepEqual([y.totals.orders, y.totals.netSales], [1, 519.75]);
    const t = must(await call('GET', `/reports/today?restaurantSlug=${o.slug}`, { token: o.token }), 200);
    assert.deepEqual([t.date, t.orders, t.netSales], [istDay(), 4, 561.5]);
  });
  it('an empty range answers with zeros, a wrong one with a message, and another restaurant with 403', async () => {
    const r = must(await summary('&from=2024-01-01&to=2024-01-03'), 200);
    assert.deepEqual([r.totals.orders, r.totals.netSales, r.totals.averageOrderValue, r.daily.length], [0, 0, 0, 3]);
    for (const q of ['&from=2026-02-30', '&from=2026-03-02&to=2026-03-01', '&from=2020-01-01&to=2024-01-01', '&from=x']) assert.equal((await summary(q)).status, 400, q);
    const p = await onboard('rep2');
    assert.equal((await call('GET', `/reports/summary?restaurantSlug=${o.slug}`, { token: p.token })).status, 403);
    assert.equal((await call('GET', `/reports/today?restaurantSlug=${o.slug}`)).status, 401);
  });
});
