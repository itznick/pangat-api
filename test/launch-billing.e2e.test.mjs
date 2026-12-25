/**
 * Razorpay deliveries as they really arrive, against the real stack with a FAKE Razorpay (see test/support/launch-billing.mjs).
 *   DATABASE_URL=<throwaway> npm run build && node --test --test-concurrency=1 test/launch-billing.e2e.test.mjs
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, call, db, delivery, fake, invoices, makeCoupon, makePlan, mine, onboard, pay, run, send, setSub, start, startCheckout, stop, subRow, verify } from './support/launch-billing.mjs';

before(start);
after(stop);
const payId = (t) => `pay_${t}_${run}`;
const ok = (r) => { assert.ok(r.status < 300, `${r.status} ${JSON.stringify(r.body)}`); return r.data; };
const buyer = async (tag) => { const o = await onboard(tag); await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 }); return o; };
/** On a paid plan through the checkout, with one invoice. */
const paid = async (tag, plan = 'PANGAT_MINI_M', coupon) => {
  const o = await buyer(tag);
  const co = ok(await startCheckout(o, plan, coupon));
  ok(await send(delivery('subscription.charged', co.razorpaySubscriptionId, { payId: payId(tag) })));
  assert.equal((await subRow(o.orgId)).plan_code, plan);
  return { o, co };
};

describe('Only the subscription a restaurant is on can change its access', () => {
  it('choosing a second plan during the trial cancels the first attempt at Razorpay; that notice never cancels the trial', async () => {
    const o = await onboard('sup');
    const first = ok(await startCheckout(o, 'PANGAT_MINI_M'));
    ok(await startCheckout(o, 'PANGAT_STARTER_M'));
    assert.equal(fake.subs.get(first.razorpaySubscriptionId).status, 'cancelled');
    ok(await send(delivery('subscription.cancelled', first.razorpaySubscriptionId)));
    assert.equal((await subRow(o.orgId)).status, 'TRIAL');
  });
  it('after an upgrade the old subscription ending, failing or halting changes nothing', async () => {
    const { o, co: old } = await paid('upg');
    const co = ok(await startCheckout(o, 'PANGAT_GROWTH_M'));
    ok(await send(delivery('subscription.charged', co.razorpaySubscriptionId, { payId: payId('upg2') })));
    for (const e of ['subscription.cancelled', 'subscription.pending', 'subscription.halted']) {
      ok(await send(delivery(e, old.razorpaySubscriptionId)));
      const s = await subRow(o.orgId);
      assert.deepEqual([e, s.status, s.plan_code], [e, 'ACTIVE', 'PANGAT_GROWTH_M']);
    }
  });
  it('money for an abandoned attempt, or of the wrong amount, never opens the restaurant or makes an invoice', async () => {
    const o = await buyer('aband');
    const first = ok(await startCheckout(o, 'PANGAT_MINI_M'));
    const second = ok(await startCheckout(o, 'PANGAT_STARTER_M'));
    ok(await send(delivery('subscription.charged', first.razorpaySubscriptionId, { payId: payId('ab1') })));
    ok(await send(delivery('subscription.charged', second.razorpaySubscriptionId, { payId: payId('ab2'), amount: 100 })));
    assert.equal((await subRow(o.orgId)).status, 'EXPIRED');
    assert.equal((await invoices(o.orgId)).length, 0);
    ok(await send(delivery('subscription.charged', second.razorpaySubscriptionId, { payId: payId('ab3') })));
    assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_STARTER_M');
    assert.equal((await invoices(o.orgId)).length, 1);
  });
  it('the subscription the restaurant IS on still puts it in grace, halts it and cancels it', async () => {
    const { o, co } = await paid('live');
    ok(await send(delivery('subscription.pending', co.razorpaySubscriptionId)));
    assert.equal((await subRow(o.orgId)).status, 'GRACE_PERIOD');
    ok(await send(delivery('subscription.halted', co.razorpaySubscriptionId)));
    assert.equal((await subRow(o.orgId)).status, 'HALTED');
    ok(await send(delivery('subscription.charged', co.razorpaySubscriptionId, { payId: payId('live2') })));
    assert.equal((await subRow(o.orgId)).status, 'ACTIVE');
    ok(await send(delivery('subscription.cancelled', co.razorpaySubscriptionId)));
    assert.equal((await subRow(o.orgId)).status, 'CANCELLED');
  });
  it('a first charge that fails at the end of the trial gives the grace period; a scheduled plan cancelled during the trial leaves the trial', async () => {
    const o = await onboard('sched');
    const co = ok(await startCheckout(o, 'PANGAT_MINI_M'));
    ok(await send(delivery('subscription.authenticated', co.razorpaySubscriptionId)));
    ok(await send(delivery('subscription.pending', co.razorpaySubscriptionId)));
    assert.equal((await subRow(o.orgId)).status, 'TRIAL', 'nothing is due before the start date');
    await db.query(`UPDATE subscription_checkouts SET start_at = now() - interval '1 hour' WHERE id = $1`, [co.checkoutId]);
    ok(await send(delivery('subscription.pending', co.razorpaySubscriptionId)));
    assert.equal((await subRow(o.orgId)).status, 'GRACE_PERIOD');
    const p = await onboard('sched2');
    const c2 = ok(await startCheckout(p, 'PANGAT_MINI_M'));
    ok(await send(delivery('subscription.authenticated', c2.razorpaySubscriptionId)));
    ok(await send(delivery('subscription.cancelled', c2.razorpaySubscriptionId)));
    assert.equal((await subRow(p.orgId)).status, 'TRIAL');
  });
});

describe('Deliveries repeated, late and at the same moment', () => {
  it('a partial refund delivered three times is counted once, whether or not the event id header is there', async () => {
    const { o, co } = await paid('refund');
    const d = delivery('refund.processed', null, { refund: { id: `rfnd_${run}`, payment_id: payId('refund'), amount: 10000 } });
    for (let i = 0; i < 3; i++) ok(await send(d));
    const e = delivery('refund.processed', null, { refund: { id: `rfnd2_${run}`, payment_id: payId('refund'), amount: 5000 } });
    for (let i = 0; i < 3; i++) ok(await send(e, { id: null }));
    assert.equal(Number((await invoices(o.orgId))[0].refunded_amount_paise), 15000);
    assert.ok(co);
  });
  it('a "payment failed" notice that arrives after the retry succeeded does not put a paid restaurant in grace', async () => {
    const { o, co } = await paid('late');
    const failedAt = new Date(Date.now() - 3600_000);
    ok(await send(delivery('subscription.pending', co.razorpaySubscriptionId, { at: failedAt })));
    assert.equal((await subRow(o.orgId)).status, 'ACTIVE');
    ok(await send(delivery('subscription.halted', co.razorpaySubscriptionId, { at: failedAt })));
    assert.equal((await subRow(o.orgId)).status, 'ACTIVE');
  });
  it('the browser and two webhooks reporting one payment together: the plan sticks, one invoice, no failed delivery', async () => {
    for (let i = 0; i < 8; i++) {
      const o = await buyer(`race${i}`);
      const co = ok(await startCheckout(o, 'PANGAT_GROWTH_M'));
      const p = pay(co);
      const a = delivery('subscription.charged', co.razorpaySubscriptionId, { payId: p.razorpay_payment_id });
      const b = delivery('subscription.activated', co.razorpaySubscriptionId, { payId: p.razorpay_payment_id });
      const rs = await Promise.all([verify(o, p), send(a), send(b), send(a)]);
      assert.deepEqual(rs.map((r) => r.status < 300), [true, true, true, true], rs.map((r) => `${r.status} ${JSON.stringify(r.body?.message)}`).join(' | '));
      const s = await subRow(o.orgId);
      assert.deepEqual([s.plan_code, s.status, (await invoices(o.orgId)).length], ['PANGAT_GROWTH_M', 'ACTIVE', 1]);
      assert.equal(s.razorpay_subscription_id, co.razorpaySubscriptionId);
      assert.equal((await db.query('SELECT status FROM subscription_checkouts WHERE id = $1', [co.checkoutId])).rows[0].status, 'ACTIVATED');
    }
    const failed = (await db.query(`SELECT error FROM webhook_events WHERE status = 'FAILED' AND payment_id LIKE $1`, [`pay_f${run}%`])).rows;
    assert.deepEqual(failed, []);
  });
  it('nothing is accepted without a valid signature over the exact bytes', async () => {
    const { o, co } = await paid('sig');
    const d = delivery('subscription.cancelled', co.razorpaySubscriptionId);
    assert.equal((await send(d, { signature: '' })).status, 401);
    assert.equal((await send(d, { signature: '0'.repeat(64) })).status, 401);
    assert.equal((await subRow(o.orgId)).status, 'ACTIVE');
  });
});

describe('The tax invoice says what was charged', () => {
  it('a renewal after the plan price changed is invoiced at the amount Razorpay took, split into tax that adds up', async () => {
    const code = `PRC_${run}`.toUpperCase();
    const plan = await makePlan(code, 999);
    const { o, co } = await paid('price', code);
    const upd = await call('PATCH', `/subscriptions/admin/plans/${plan.id}`, { token: ADMIN.token, body: { basePrice: 1499, acknowledgeSubscriberImpact: true } });
    ok(upd);
    ok(await send(delivery('subscription.charged', co.razorpaySubscriptionId, { payId: payId('price2'), start: new Date(Date.now() + 30 * 864e5) })));
    const inv = (await invoices(o.orgId)).at(-1);
    assert.equal(Number(inv.total_amount_paise), 117882, '999 + 18% GST, as charged');
    assert.equal(Number(inv.base_amount_paise), 99900);
    assert.equal(Number(inv.cgst_amount_paise) + Number(inv.sgst_amount_paise) + Number(inv.igst_amount_paise), Number(inv.tax_amount_paise));
    assert.equal(Number(inv.base_amount_paise) + Number(inv.tax_amount_paise), Number(inv.total_amount_paise));
    assert.equal(Number(inv.discount_amount_paise), 0);
  });
  it('coupon, then full price; CGST + SGST at home, IGST elsewhere; consecutive numbers', async () => {
    const code = `HALF_${run}`.toUpperCase();
    await makeCoupon(code, { discountValue: 50 });
    await makeCoupon(`KEEP_${run}`.toUpperCase(), { discountValue: 50, duration: 'FOREVER' });
    const k = await paid('gst0', 'PANGAT_MINI_M', `KEEP_${run}`.toUpperCase());
    assert.equal((await mine(k.o)).plan.pricing.totalPayable, 412.42, 'the billing page shows what is charged');
    const { o, co } = await paid('gst', 'PANGAT_MINI_M', code);
    ok(await send(delivery('subscription.charged', co.razorpaySubscriptionId, { payId: payId('gst2'), start: new Date(Date.now() + 30 * 864e5) })));
    const [a, b] = await invoices(o.orgId);
    assert.deepEqual([a, b].map((i) => [Number(i.base_amount_paise), Number(i.discount_amount_paise), Number(i.total_amount_paise), i.coupon_code]), [[34950, 34950, 41242, code], [69900, 0, 82482, null]]);
    const n = (i) => Number(i.invoice_number.slice(-6));
    assert.equal(n(b), n(a) + 1);
    const p = await buyer('igst');
    ok(await call('PATCH', '/subscriptions/billing-profile', { token: p.token, body: { legalName: 'Kaveri Foods', address: '12 MG Road, Bengaluru', stateCode: '29' } }));
    const c2 = ok(await startCheckout(p, 'PANGAT_MINI_M'));
    ok(await send(delivery('subscription.charged', c2.razorpaySubscriptionId, { payId: payId('igst') })));
    const [i] = await invoices(p.orgId);
    assert.deepEqual([Number(i.cgst_amount_paise), Number(i.sgst_amount_paise), Number(i.igst_amount_paise), i.state_code], [0, 0, 12582, '29']);
  });
});

describe('Coupon limits', () => {
  it('ten restaurants using a coupon with two places left at the same moment: two get it', async () => {
    const code = `TWO_${run}`.toUpperCase();
    await makeCoupon(code, { maxRedemptions: 2 });
    const os = [];
    for (let i = 0; i < 10; i++) os.push(await buyer(`cpn${i}`));
    ok(await startCheckout(os[0], 'PANGAT_MINI_M')); // the Razorpay plan for the full price exists, so the race is only about the coupon
    const rs = await Promise.all(os.map((o) => startCheckout(o, 'PANGAT_MINI_M', code)));
    assert.equal(rs.filter((r) => r.status === 200).length, 2, rs.map((r) => r.status).join());
    assert.ok(rs.every((r) => [200, 400].includes(r.status)));
  });
  it('a place taken by a plan that starts when the trial ends stays taken after a day', async () => {
    const code = `ONEP_${run}`.toUpperCase();
    await makeCoupon(code, { maxRedemptions: 1 });
    const a = await onboard('hold');
    const co = ok(await startCheckout(a, 'PANGAT_MINI_M', code));
    ok(await verify(a, pay(co)));
    await db.query(`UPDATE subscription_checkouts SET created_at = now() - interval '3 days' WHERE id = $1`, [co.checkoutId]);
    const b = await buyer('hold2');
    assert.equal((await startCheckout(b, 'PANGAT_MINI_M', code)).status, 400);
    const list = (await call('GET', '/subscriptions/admin/coupons', { token: ADMIN.token })).data;
    assert.equal(list.find((c) => c.code === code).pendingCheckouts, 1);
    // the same restaurant may still change its mind and use it on another plan
    ok(await startCheckout(a, 'PANGAT_STARTER_M', code));
    assert.ok(await mine(a));
  });
});
