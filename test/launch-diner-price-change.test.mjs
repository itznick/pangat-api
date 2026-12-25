import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OrdersService } from '../dist/orders/orders.service.js';

/** A one-dish outlet (₹250, 5% GST) with one table. `saved` collects the orders that were stored. */
function outlet() {
  const saved = [];
  const dish = { id: 'item-1', restaurantId: 'r1', name: 'Thali', price: 250, isAvailable: true, modifiers: [] };
  const table = { id: 't1', restaurantId: 'r1', tableNumber: 'T01', status: 'VACANT', qrToken: 'table-key' };
  const restaurant = { id: 'r1', slug: 'pune', name: 'Pune', gstPercentage: 5 };
  const orderRepo = {
    findOne: async ({ where }) => saved.find((o) => where.idempotencyKey && o.idempotencyKey === where.idempotencyKey) ?? null,
    find: async () => [],
    create: (o) => ({ ...o }),
    save: async (o) => { saved.push(o); return o; },
  };
  const em = { query: async () => [], getRepository: () => orderRepo, findOne: async () => null, find: async () => [], save: async (_, v) => v };
  const service = new OrdersService(
    orderRepo, { create: (i) => ({ ...i }) }, { findOne: async () => restaurant },
    { findOne: async () => table, find: async () => [table], save: async (t) => t },
    { findOne: async () => dish, find: async () => [dish] }, null,
    { emitOrderStatus() {}, emitOrderUpdated() {}, emitOrderPaid() {}, emitTableStatus() {}, emitNewOrder() {} },
    { record: async (d) => d }, { transaction: async (cb) => cb(em) },
  );
  const order = (key, expectedTotal) => service.create({ restaurantSlug: 'pune', orderType: 'DINE_IN', tableNumber: 'T01', tableKey: 'table-key', items: [{ menuItemId: 'item-1', quantity: 1 }], ...(expectedTotal === undefined ? {} : { expectedTotal }) }, key);
  return { order, saved, dish };
}

describe('a guest is never charged more than the total on their screen', () => {
  it('refuses the order, and stores nothing, when the bill would be higher than the guest was shown', async () => {
    const { order, saved } = outlet();
    await assert.rejects(() => order('price-key-1', 210), (e) => e.getStatus() === 409 && e.getResponse().code === 'PRICE_CHANGED' && /₹262\.50/.test(e.getResponse().message));
    assert.equal(saved.length, 0);
  });
  it('accepts the same total, a cheaper bill, a sub-rupee difference, and clients that send no total', async () => {
    const { order, saved } = outlet();
    await order('price-key-2', 262.5);
    await order('price-key-3', 300);
    await order('price-key-4', 261.6);
    await order('price-key-5');
    assert.deepEqual(saved.map((o) => Number(o.totalAmount)), [262.5, 262.5, 262.5, 262.5]);
  });
  it('still hands back the original order to a retry after the price went up', async () => {
    const { order, saved, dish } = outlet();
    const first = await order('price-key-6', 262.5);
    dish.price = 400;
    assert.equal((await order('price-key-6', 262.5)).id, first.id);
    assert.equal(saved.length, 1);
  });
});
