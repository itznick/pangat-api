/**
 * A replaced Razorpay subscription that could not be cancelled keeps charging the card. The restaurant's plan must not move, and a
 * person must hear about it, once. Fake Razorpay, real stack (see test/support/launch-billing.mjs).
 *   DATABASE_URL=<throwaway> npm run build && node --test --test-concurrency=1 test/launch-double-billing.e2e.test.mjs
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, call, db, delivery, fake, invoices, makeCoupon, onboard, run, send, setSub, start, startCheckout, stop, subRow } from './support/launch-billing.mjs';

before(start);
after(stop);
const payId = (t) => `pay_${t}_${run}`;
const ok = (r) => { assert.ok(r.status < 300, `${r.status} ${JSON.stringify(r.body)}`); return r.data; };
const buyer = async (tag) => { const o = await onboard(tag); await setSub(o.orgId, 'PANGAT_TRIAL', { status: 'EXPIRED', days: -30 }); return o; };
const charge = (id, pay, at) => delivery('subscription.charged', id, { payId: payId(pay), ...at });
const paid = async (tag, plan, coupon) => {
  const o = await buyer(tag);
  const co = ok(await startCheckout(o, plan, coupon));
  ok(await send(charge(co.razorpaySubscriptionId, tag)));
  return { o, id: co.razorpaySubscriptionId };
};
const alerts = async (orgId, title) => (await db.query(`SELECT title, detail FROM platform_events WHERE organization_id = $1 AND severity = 'CRITICAL' AND title ILIKE $2`, [orgId, `%${title}%`])).rows;
const audits = async (orgId, action) => (await db.query('SELECT * FROM subscription_audit_logs WHERE organization_id = $1 AND action = $2', [orgId, action])).rows;
const cancels = (id) => fake.callsTo('POST', new RegExp(`/subscriptions/${id}/cancel$`));
const sweep = async () => ok(await call('POST', '/admin/monitoring/jobs/subscription-sweep/run', { token: ADMIN.token }));
/** Moves from Mini to Growth while Razorpay refuses to cancel Mini. */
const upgradeWithFailedCancel = async (tag) => {
  const { o, id: old } = await paid(tag, 'PANGAT_MINI_M');
  fake.refuseCancel.add(old);
  const co = ok(await startCheckout(o, 'PANGAT_GROWTH_M'));
  ok(await send(charge(co.razorpaySubscriptionId, `${tag}2`)));
  assert.equal((await subRow(o.orgId)).plan_code, 'PANGAT_GROWTH_M', 'the paid plan starts even if the old one could not be stopped');
  assert.equal(cancels(old).length, 1);
  assert.equal((await alerts(o.orgId, 'could not be cancelled')).length, 1);
  assert.equal((await audits(o.orgId, 'GATEWAY_CANCEL_FAILED')).length, 1);
  return { o, old, now: co.razorpaySubscriptionId };
};

describe('An old subscription that keeps charging', () => {
  it('is reported once per payment, changes nothing, and is cancelled again', async () => {
    const { o, old } = await upgradeWithFailedCancel('dbl');
    const before = await subRow(o.orgId);
    const d = charge(old, 'dblold', { start: new Date(Date.now() + 5 * 864e5), days: 400 });
    fake.refuseCancel.delete(old);
    ok(await send(d));
    await Promise.all([send(d), send(d)]);
    const after = await subRow(o.orgId);
    for (const k of ['plan_code', 'status', 'razorpay_subscription_id']) assert.equal(after[k], before[k]);
    assert.equal(+after.current_period_end, +before.current_period_end);
    assert.equal((await invoices(o.orgId)).length, 2, 'no invoice for money that must go back');
    const [a, ...more] = await alerts(o.orgId, 'replaced subscription');
    assert.equal(more.length, 0);
    assert.match(a.detail, new RegExp(payId('dblold')));
    assert.equal((await audits(o.orgId, 'REPLACED_SUBSCRIPTION_CHARGED')).length, 1);
    assert.equal(fake.subs.get(old).status, 'cancelled');
    assert.equal(cancels(old).length, 2);
  });
  it('is reported when Razorpay still refuses, and the next charge tries again', async () => {
    const { o, old } = await upgradeWithFailedCancel('still');
    ok(await send(charge(old, 'still_a')));
    assert.equal(cancels(old).length, 2);
    fake.refuseCancel.delete(old);
    ok(await send(charge(old, 'still_b')));
    assert.equal((await alerts(o.orgId, 'replaced subscription')).length, 2, 'two payments, two reports');
    assert.equal((await alerts(o.orgId, 'could not be cancelled')).length, 1);
    assert.equal(fake.subs.get(old).status, 'cancelled');
  });
  it('is found when it was set up by hand in Razorpay before the checkout existed', async () => {
    const o = await onboard('hand');
    const old = `sub_hand_${run}`;
    fake.subs.set(old, { id: old, status: 'active', notes: { organizationId: o.orgId } });
    await setSub(o.orgId, 'PANGAT_MINI_M', { gateway: old });
    const co = ok(await startCheckout(o, 'PANGAT_GROWTH_M'));
    ok(await send(charge(co.razorpaySubscriptionId, 'hand')));
    const before = await subRow(o.orgId);
    ok(await send(delivery('subscription.charged', old, { payId: payId('handold'), amount: 82482, days: 400 })));
    assert.equal(+(await subRow(o.orgId)).current_period_end, +before.current_period_end);
    assert.equal((await alerts(o.orgId, 'replaced subscription')).length, 1);
  });
  it('an attempt given up for another one: a repeated delivery is one report, and it is cancelled again', async () => {
    const o = await buyer('gave');
    const first = ok(await startCheckout(o, 'PANGAT_MINI_M')).razorpaySubscriptionId;
    fake.refuseCancel.add(first);
    ok(await startCheckout(o, 'PANGAT_STARTER_M'));
    assert.equal((await audits(o.orgId, 'GATEWAY_CANCEL_FAILED')).length, 1);
    fake.refuseCancel.delete(first);
    const d = charge(first, 'gave');
    for (let i = 0; i < 3; i++) ok(await send(d));
    assert.equal((await alerts(o.orgId, 'abandoned checkout')).length, 1);
    assert.equal((await alerts(o.orgId, 'replaced subscription')).length, 0);
    assert.equal(fake.subs.get(first).status, 'cancelled');
    assert.equal((await subRow(o.orgId)).status, 'EXPIRED');
  });
});

describe('Whether an old subscription has really ended', () => {
  it('a refusal worded "cannot be cancelled" is a failure while Razorpay still has it running', async () => {
    const was = fake.refusal;
    fake.refusal = [400, 'Subscription cannot be cancelled since no billing cycle is going on'];
    try {
      const { old } = await upgradeWithFailedCancel('wrd'); // expects the alert and the audit row
      fake.refuseCancel.delete(old);
      await sweep();
      assert.equal(fake.subs.get(old).status, 'cancelled');
    } finally {
      fake.refusal = was;
    }
  });
  it('one that was already cancelled raises no alarm', async () => {
    const { o, id: old } = await paid('alr', 'PANGAT_MINI_M');
    fake.subs.get(old).status = 'cancelled';
    ok(await send(charge(ok(await startCheckout(o, 'PANGAT_GROWTH_M')).razorpaySubscriptionId, 'alr2')));
    assert.equal(cancels(old).length, 1);
    assert.equal((await alerts(o.orgId, 'could not be cancelled')).length, 0);
  });
});

describe('A cancel that failed is tried again by the hourly sweep', () => {
  it('until it works, then never again, with one alert', async () => {
    const { o, old, now } = await upgradeWithFailedCancel('swp');
    await sweep();
    assert.equal(cancels(old).length, 2);
    fake.refuseCancel.delete(old);
    await sweep();
    await sweep();
    assert.equal(cancels(old).length, 3);
    assert.equal(fake.subs.get(old).status, 'cancelled');
    assert.equal((await alerts(o.orgId, 'could not be cancelled')).length, 1);
    assert.equal(cancels(now).length, 0);
  });
  it('for a change that starts later it stops the renewal only, and only while the change still stands', async () => {
    const go = async (tag) => {
      const { o, id: old } = await paid(tag, 'PANGAT_GROWTH_M');
      fake.refuseCancel.add(old);
      const co = ok(await startCheckout(o, 'PANGAT_MINI_M')); // a downgrade waits for the end of the paid period
      assert.ok(co.startAt);
      ok(await send(delivery('subscription.authenticated', co.razorpaySubscriptionId)));
      assert.equal(cancels(old).length, 1);
      fake.refuseCancel.delete(old);
      return { o, old, next: co.razorpaySubscriptionId };
    };
    const a = await go('later');
    await sweep();
    assert.equal(cancels(a.old).length, 2);
    assert.ok([1, true].includes(cancels(a.old)[1].body.cancel_at_cycle_end));
    const b = await go('stay');
    ok(await send(delivery('subscription.cancelled', b.next)));
    await sweep();
    assert.equal(cancels(b.old).length, 1, 'the restaurant stayed on its old plan: nothing to cancel');
  });
});

describe('Ordinary renewals', () => {
  it('the full price after a one-time coupon is not reported as a wrong amount', async () => {
    const code = `ONCE_${run}`.toUpperCase();
    await makeCoupon(code, { discountValue: 50 });
    const { o, id } = await paid('renew', 'PANGAT_MINI_M', code);
    ok(await send(charge(id, 'renew2', { start: new Date(Date.now() + 30 * 864e5) })));
    assert.equal((await invoices(o.orgId)).length, 2);
    assert.deepEqual(await alerts(o.orgId, ''), []);
  });
  it('a charge for a subscription we never made or replaced (set up by hand) still counts, though another one is linked', async () => {
    const o = await onboard('byhand');
    await setSub(o.orgId, 'PANGAT_MINI_M', { status: 'EXPIRED', days: -30, gateway: `sub_gone_${run}` });
    const id = `sub_new_${run}`;
    fake.subs.set(id, { id, notes: { organizationId: o.orgId } });
    ok(await send(delivery('subscription.halted', id)));
    assert.equal((await subRow(o.orgId)).status, 'EXPIRED');
    ok(await send(delivery('subscription.charged', id, { payId: payId('byhand'), amount: 82482 })));
    assert.equal((await subRow(o.orgId)).status, 'ACTIVE');
    assert.equal((await invoices(o.orgId)).length, 1);
  });
});
