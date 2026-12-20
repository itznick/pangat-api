// The service charge is optional (CCPA guidelines of 4 July 2022, upheld by the Delhi High Court on 28 March 2025):
// never added by default, added only when the guest chooses it, and removable by the guest or billing staff until the bill is paid.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OrdersService } from '../dist/orders/orders.service.js';
import { appliedServiceRate, computeTotals, offeredServiceRate, serviceChargeIncluded } from '../dist/orders/order-pricing.js';
import { redactForKitchen } from '../dist/orders/order-redaction.js';
import { StaffRole } from '../dist/common/enums/index.js';

const OUTLET = { id: 'rest-1', slug: 'cafe-one', name: 'Cafe One', organizationId: 'org-1', serviceChargePercentage: 10, gstPercentage: 5 };

/** An unpaid order for ₹400 of food with a ₹30 delivery fee, priced under the GST-on-charges rule. */
function unpaidOrder(over = {}) {
  const t = computeTotals(40000, 5, over.serviceChargeIncluded ? 10 : 0, 3000, true);
  return {
    id: 'ORD-1', trackingToken: 'tok-secret', restaurantId: OUTLET.id, orderType: 'DELIVERY',
    orderStatus: 'RECEIVED', paymentStatus: 'PENDING', billNumber: null,
    subtotal: t.subtotal, gstAmount: t.gstAmount, serviceChargeAmount: t.serviceChargeAmount, deliveryFee: t.deliveryFee,
    totalAmount: t.totalAmount, serviceChargePercent: 10, serviceChargeIncluded: false, gstPercent: 5, gstOnCharges: true,
    items: [], ...over,
  };
}

function harness(order) {
  let current = { ...order };
  const audits = [];
  const events = [];
  const em = {
    query: async () => [],
    getRepository: (E) => (E.name === 'Order'
      ? { findOne: async () => ({ ...current }), save: async (o) => { current = { ...o }; return current; } }
      : { findOne: async () => OUTLET }),
  };
  const orderRepo = {
    findOne: async ({ where }) => {
      const list = Array.isArray(where) ? where : [where];
      return list.some((w) => w.id === current.id || w.trackingToken === current.trackingToken) ? { ...current } : null;
    },
  };
  const restaurantRepo = { findOne: async () => OUTLET };
  const dataSource = { transaction: async (cb) => cb(em) };
  const gateway = { emitOrderUpdated: (...a) => events.push(a) };
  const audit = { record: async (row) => audits.push(row) };
  const service = new OrdersService(orderRepo, {}, restaurantRepo, {}, {}, {}, gateway, audit, dataSource);
  return { service, get: () => current, audits, events };
}

describe('Optional service charge: pricing helpers', () => {
  it('prices a bill without the charge by default and with it only when chosen', () => {
    const without = computeTotals(40000, 5, appliedServiceRate({ serviceChargeIncluded: false, serviceChargePercent: 10 }), 3000, true);
    assert.equal(without.serviceChargeAmount, 0);
    assert.equal(without.gstAmount, 21.5); // 5% of 400 + 30
    assert.equal(without.totalAmount, 451.5);
    const withIt = computeTotals(40000, 5, appliedServiceRate({ serviceChargeIncluded: true, serviceChargePercent: 10 }), 3000, true);
    assert.equal(withIt.serviceChargeAmount, 40);
    assert.equal(withIt.gstAmount, 23.5); // 5% of 400 + 40 + 30
    assert.equal(withIt.totalAmount, 493.5);
  });

  it('reads older orders from their amounts when the flag is missing', () => {
    assert.equal(serviceChargeIncluded({ serviceChargeAmount: 18, subtotal: 180 }), true);
    assert.equal(serviceChargeIncluded({ serviceChargeAmount: 0, subtotal: 180 }), false);
    assert.equal(serviceChargeIncluded({ serviceChargeAmount: 0, serviceChargePercent: 7.5, subtotal: 0.01 }), true, 'a charge that rounded to zero was still applied');
    assert.equal(offeredServiceRate({ serviceChargePercent: null, serviceChargeAmount: 18, subtotal: 180 }), 10);
    assert.equal(offeredServiceRate({ serviceChargePercent: 0, serviceChargeAmount: 0, subtotal: 180 }, 7.5), 7.5);
    assert.equal(appliedServiceRate({ serviceChargeIncluded: false, serviceChargePercent: 10 }), 0);
  });

  it('keeps the offered rate and the choice away from the kitchen screen', () => {
    const k = redactForKitchen({ id: 'x', serviceChargePercent: 10, serviceChargeIncluded: true, serviceChargeAmount: 40, gstPercent: 5 });
    assert.equal('serviceChargePercent' in k, false);
    assert.equal('serviceChargeIncluded' in k, false);
    assert.equal('gstPercent' in k, false);
  });
});

describe('Optional service charge: requests', () => {
  it('counts the choice in the idempotency hash, so a retry with a different choice is not taken as the same order', () => {
    const base = { restaurantSlug: 'cafe-one', tableNumber: 'T1', items: [{ menuItemId: 'm1', quantity: 1 }] };
    assert.notEqual(OrdersService.requestHashOf(base), OrdersService.requestHashOf({ ...base, addServiceCharge: true }));
    assert.equal(OrdersService.requestHashOf(base), OrdersService.requestHashOf({ ...base, addServiceCharge: false }));
  });
});

describe('Optional service charge: adding and removing on an unpaid bill', () => {
  it('the guest with the tracking token adds it, and the server re-prices GST on the charge', async () => {
    const h = harness(unpaidOrder());
    const out = await h.service.setServiceCharge('tok-secret', true, undefined, undefined);
    assert.equal(h.get().serviceChargeIncluded, true);
    assert.equal(h.get().serviceChargeAmount, 40);
    assert.equal(h.get().gstAmount, 23.5);
    assert.equal(h.get().totalAmount, 493.5);
    assert.equal(out.serviceChargeIncluded, true);
    assert.equal(out.trackingToken, 'tok-secret');
    assert.equal(out.restaurantId, undefined, 'the guest gets the restricted tracking view');
    assert.equal(h.audits[0].action, 'SERVICE_CHARGE_ADDED');
    assert.equal(h.events.length, 1);
  });

  it('the cashier removes it at billing and the bill goes back to food + delivery', async () => {
    const h = harness(unpaidOrder({ serviceChargeIncluded: true }));
    const cashier = { id: 's1', name: 'Asha', role: StaffRole.CASHIER, restaurantId: OUTLET.id };
    await h.service.setServiceCharge('ORD-1', false, undefined, cashier);
    assert.equal(h.get().serviceChargeIncluded, false);
    assert.equal(h.get().serviceChargeAmount, 0);
    assert.equal(h.get().gstAmount, 21.5);
    assert.equal(h.get().totalAmount, 451.5);
    assert.equal(h.get().serviceChargePercent, 10, 'the offered rate stays, so it can be added back at the same rate');
    assert.equal(h.audits[0].action, 'SERVICE_CHARGE_REMOVED');
    assert.equal(h.audits[0].staffName, 'Asha');
  });

  it('keeps the GST rule of an older bill (GST on food only)', async () => {
    const t = computeTotals(18000, 5, 10, 0, false);
    const h = harness(unpaidOrder({ subtotal: 180, deliveryFee: 0, serviceChargeAmount: t.serviceChargeAmount, gstAmount: t.gstAmount, totalAmount: t.totalAmount, gstOnCharges: false, serviceChargeIncluded: true, serviceChargePercent: null }));
    await h.service.setServiceCharge('ORD-1', false, undefined, { id: 'm', role: StaffRole.STORE_MANAGER, restaurantId: OUTLET.id });
    assert.equal(h.get().gstAmount, 9);
    assert.equal(h.get().totalAmount, 189);
  });

  it('a second tap changes nothing and records nothing', async () => {
    const h = harness(unpaidOrder());
    await h.service.setServiceCharge('tok-secret', false);
    assert.equal(h.audits.length, 0);
    assert.equal(h.events.length, 0);
  });

  it('refuses a paid, numbered or cancelled bill', async () => {
    for (const over of [{ paymentStatus: 'PAID' }, { billNumber: 'B-1' }, { orderStatus: 'CANCELLED' }, { paymentStatus: 'REFUNDED' }]) {
      const h = harness(unpaidOrder({ serviceChargeIncluded: true, ...over }));
      await assert.rejects(() => h.service.setServiceCharge('tok-secret', false), (e) => e.status === 400);
      assert.equal(h.get().serviceChargeIncluded, true);
    }
  });

  it('refuses the kitchen role, a platform admin and staff of another outlet', async () => {
    const h = harness(unpaidOrder());
    await assert.rejects(() => h.service.setServiceCharge('ORD-1', true, undefined, { role: StaffRole.CHEF, restaurantId: OUTLET.id }), (e) => e.status === 403);
    await assert.rejects(() => h.service.setServiceCharge('ORD-1', true, undefined, { role: StaffRole.PLATFORM_SUPER_ADMIN, isPlatformAdmin: true }), (e) => e.status === 403);
    await assert.rejects(() => h.service.setServiceCharge('ORD-1', true, undefined, { role: StaffRole.CASHIER, restaurantId: 'rest-2' }), (e) => e.status === 403);
    assert.equal(h.get().serviceChargeIncluded, false);
  });

  it('refuses a guest without the right token, without saying the order exists', async () => {
    const h = harness(unpaidOrder());
    await assert.rejects(() => h.service.setServiceCharge('ORD-1', true, 'wrong'), (e) => e.status === 404);
  });

  it('cannot add a charge the outlet does not have', async () => {
    const h = harness(unpaidOrder({ serviceChargePercent: 0, subtotal: 400 }));
    const orig = OUTLET.serviceChargePercentage;
    OUTLET.serviceChargePercentage = 0;
    try {
      await assert.rejects(() => h.service.setServiceCharge('tok-secret', true), (e) => e.status === 400);
    } finally { OUTLET.serviceChargePercentage = orig; }
  });

  it('refuses a missing or non-boolean choice', async () => {
    const h = harness(unpaidOrder());
    await assert.rejects(() => h.service.setServiceCharge('tok-secret', 'yes'), (e) => e.status === 400);
  });
});
