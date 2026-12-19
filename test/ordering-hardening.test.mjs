// Ordering flow and tenant isolation hardening (Pangat test log T-005, T-006, T-007, T-015, T-042, T-043).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TenantGuard } from '../dist/common/guards/tenant.guard.js';
import { verifyModifiers, computeTotals, toPaise } from '../dist/orders/order-pricing.js';
import { resolveOperations } from '../dist/restaurants/operations.js';
import { InsufficientStockException } from '../dist/inventory/insufficient-stock.exception.js';
import { StaffRole } from '../dist/common/enums/index.js';

// ── T-015: every restaurant identifier in a request must name the same outlet ──────────────────────────────────────────────
const OUTLETS = [
  { id: 'rest-A', slug: 'cafe-a', organizationId: 'org-A' },
  { id: 'rest-A2', slug: 'cafe-a-two', organizationId: 'org-A' },
  { id: 'rest-B', slug: 'cafe-b', organizationId: 'org-B' },
];
function guardFor() {
  const restaurantRepo = {
    findOne: async ({ where }) => {
      const list = Array.isArray(where) ? where : [where];
      return OUTLETS.find((r) => list.some((w) => (w.id && r.id === w.id) || (w.slug && r.slug === w.slug))) || null;
    },
  };
  const empty = { findOne: async () => null };
  const dataSource = { getRepository: (E) => (E.name === 'Restaurant' ? restaurantRepo : empty) };
  return new TenantGuard(dataSource);
}
const ctx = (user, { params = {}, query = {}, body = {}, method = 'GET' } = {}) => {
  const req = { user, params, query, body, method, url: '/x' };
  return { req, context: { switchToHttp: () => ({ getRequest: () => req }) } };
};
const ownerA = { id: 'u1', role: StaffRole.SUPER_OWNER, organizationId: 'org-A' };
const managerA = { id: 'u2', role: StaffRole.STORE_MANAGER, restaurantId: 'rest-A', organizationId: 'org-A' };
const forbidden = (err) => err.status === 403;

describe('TenantGuard: no mixing of restaurant identifiers (T-015)', () => {
  it('refuses settings of another restaurant addressed by slug while passing your own restaurantId', async () => {
    const { context } = ctx(ownerA, { params: { slug: 'cafe-b' }, query: { restaurantId: 'rest-A' }, method: 'PATCH' });
    await assert.rejects(() => guardFor().canActivate(context), forbidden);
  });

  it('refuses order listing with own restaurantId and another restaurant slug', async () => {
    const { context } = ctx(managerA, { query: { restaurantId: 'rest-A', restaurantSlug: 'cafe-b' } });
    await assert.rejects(() => guardFor().canActivate(context), forbidden);
  });

  it('refuses a sales report or reviews of another restaurant addressed the same way', async () => {
    await assert.rejects(() => guardFor().canActivate(ctx(managerA, { query: { restaurantId: 'rest-A', restaurantSlug: 'cafe-b' } }).context), forbidden);
    await assert.rejects(() => guardFor().canActivate(ctx(managerA, { params: { slug: 'cafe-b' }, query: { restaurantId: 'rest-A' } }).context), forbidden);
  });

  it('refuses a body restaurantId that differs from the query one', async () => {
    const { context } = ctx(managerA, { query: { restaurantId: 'rest-A' }, body: { restaurantId: 'rest-B' }, method: 'POST' });
    await assert.rejects(() => guardFor().canActivate(context), forbidden);
  });

  it('refuses a repeated restaurantId query parameter', async () => {
    const { context } = ctx(managerA, { query: { restaurantId: ['rest-A', 'rest-B'] } });
    await assert.rejects(() => guardFor().canActivate(context), forbidden);
  });

  it('refuses a slug of another restaurant on its own', async () => {
    await assert.rejects(() => guardFor().canActivate(ctx(managerA, { query: { restaurantSlug: 'cafe-b' } }).context), forbidden);
  });

  it('a manager cannot reach a sister outlet; the owner can, and the resolved outlet is recorded', async () => {
    await assert.rejects(() => guardFor().canActivate(ctx(managerA, { query: { restaurantSlug: 'cafe-a-two' } }).context), forbidden);
    const { req, context } = ctx(ownerA, { params: { slug: 'cafe-a-two' }, query: { restaurantId: 'rest-A2' } });
    assert.equal(await guardFor().canActivate(context), true);
    assert.equal(req.tenantRestaurantId, 'rest-A2');
  });

  it('still allows the normal own-outlet requests', async () => {
    assert.equal(await guardFor().canActivate(ctx(managerA, { query: { restaurantSlug: 'cafe-a' } }).context), true);
    assert.equal(await guardFor().canActivate(ctx(managerA, { params: { slug: 'cafe-a' } }).context), true);
    assert.equal(await guardFor().canActivate(ctx(managerA, { query: { restaurantId: 'rest-A', restaurantSlug: 'cafe-a' } }).context), true);
  });
});

// ── T-005: add-on groups are enforced on the server ─────────────────────────────────────────────────────────────────────
const dish = {
  name: 'Masala Dosa',
  modifiers: [
    { id: 'g-size', name: 'Size', type: 'SINGLE', isRequired: true, options: [{ name: 'Regular', price: 0 }, { name: 'Large', price: 40 }] },
    { id: 'g-extra', name: 'Extras', type: 'MULTIPLE', isRequired: false, options: [{ name: 'Cheese', price: 30 }, { name: 'Butter', price: 15.5 }] },
    { id: 'g-side', name: 'Side', type: 'SINGLE', isRequired: false, options: [{ name: 'Cheese', price: 25 }] },
  ],
};

describe('verifyModifiers (T-005)', () => {
  it('prices a valid selection from the menu, ignoring client prices, and records the group', () => {
    const r = verifyModifiers(dish, [
      { name: 'Large', modifierId: 'g-size', price: 0 },
      { name: 'butter', modifierId: 'g-extra', price: 0 },
    ]);
    assert.equal(r.unitAddOnPaise, 5550);
    assert.deepEqual(r.snapshots, [{ name: 'Large', price: 40, group: 'Size' }, { name: 'Butter', price: 15.5, group: 'Extras' }]);
  });

  it('refuses two options of a choose-one group', () => {
    assert.throws(() => verifyModifiers(dish, [{ name: 'Regular', modifierId: 'g-size' }, { name: 'Large', modifierId: 'g-size' }]), /Choose only one option for 'Size'/);
  });

  it('refuses the same option twice', () => {
    assert.throws(() => verifyModifiers(dish, [{ name: 'Regular', modifierId: 'g-size' }, { name: 'Butter', modifierId: 'g-extra' }, { name: 'Butter', modifierId: 'g-extra' }]), /selected twice/);
  });

  it('refuses a missing required group', () => {
    assert.throws(() => verifyModifiers(dish, [{ name: 'Butter', modifierId: 'g-extra' }]), /Please choose Size/);
  });

  it('refuses an option that is not on this dish, or sent with another group id', () => {
    assert.throws(() => verifyModifiers(dish, [{ name: 'Regular', modifierId: 'g-size' }, { name: 'Gold Leaf' }]), /Invalid modifier selection/);
    assert.throws(() => verifyModifiers(dish, [{ name: 'Large', modifierId: 'g-extra' }]), /Invalid modifier selection/);
  });

  it('refuses an old-style name-only pick that two groups share, but accepts a unique one', () => {
    assert.throws(() => verifyModifiers(dish, [{ name: 'Regular' }, { name: 'Cheese' }]), /ambiguous/);
    assert.equal(verifyModifiers(dish, [{ name: 'Regular' }, { name: 'Butter' }]).unitAddOnPaise, 1550);
  });

  it('refuses a stored option with a broken price instead of charging nothing', () => {
    const broken = { name: 'Tea', modifiers: [{ id: 'g', name: 'Sugar', type: 'SINGLE', isRequired: false, options: [{ name: 'Extra', price: -5 }] }] };
    assert.throws(() => verifyModifiers(broken, [{ name: 'Extra' }]), /invalid price/);
  });
});

describe('Money is computed in paise', () => {
  it('has no float drift and rounds GST and service charge once each', () => {
    // 3 x Rs 33.33 at 5% GST and 10% service: GST is on food + service (99.99 + 10.00 = 109.99), 5% = 5.4995 -> 5.50 (T-097)
    const t = computeTotals(3 * toPaise(33.33, 'x'), 5, 10, 0);
    assert.deepEqual(t, { subtotal: 99.99, gstAmount: 5.5, serviceChargeAmount: 10, deliveryFee: 0, totalAmount: 115.49 });
    // An order billed before the change keeps GST on the food only when edited
    const old = computeTotals(3 * toPaise(33.33, 'x'), 5, 10, 0, false);
    assert.deepEqual(old, { subtotal: 99.99, gstAmount: 5, serviceChargeAmount: 10, deliveryFee: 0, totalAmount: 114.99 });
    const d = computeTotals(toPaise(0.1, 'x') + toPaise(0.2, 'x'), 0, 0, 3000);
    assert.equal(d.totalAmount, 30.3);
  });

  it('treats a 0% rate as zero, not as the default', () => {
    assert.equal(computeTotals(10000, 0, 0).gstAmount, 0);
  });
});

describe('Delivery pricing is an outlet setting (T-007)', () => {
  it('defaults to the old Rs 30 fee and no minimum, and keeps an owner value', () => {
    assert.deepEqual(resolveOperations(null).delivery, { feeRupees: 30, minOrderRupees: 0 });
    assert.deepEqual(resolveOperations({ delivery: { feeRupees: 0 } }).delivery, { feeRupees: 0, minOrderRupees: 0 });
  });
});

describe('Sold-out message for guests (T-042)', () => {
  it('names the dish and never the stock figures', () => {
    const e = new InsufficientStockException("Insufficient stock for 'Paneer'. Available: 0.2 KG, Required: 0.3 KG.", ['Paneer Tikka']);
    assert.match(e.guestMessage(), /Paneer Tikka just sold out/);
    assert.doesNotMatch(e.guestMessage(), /KG|Available|Required/);
  });
});

// ── T-032: the visitor's address, not Render's internal proxy ──────────────────────────────────────────────────────────
import express from 'express';
import { trustProxySetting } from '../dist/common/trust-proxy.js';

describe('Client IP behind several private proxies (T-032)', () => {
  const ipFor = async (setting, xff, socketIp = '10.28.62.37') => {
    // Express's own req.ip logic, fed a request as Render delivers it (socket = the last internal proxy)
    const app = express();
    app.set('trust proxy', setting);
    const req = Object.assign(Object.create(app.request), { headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: socketIp }, connection: { remoteAddress: socketIp } });
    req.app = app;
    return req.ip;
  };

  it('defaults to trusting private hops only and finds the public visitor address', async () => {
    assert.equal(trustProxySetting(undefined), 'loopback, linklocal, uniquelocal');
    assert.equal(await ipFor(trustProxySetting(undefined), '49.36.10.20, 10.0.4.7, 10.12.0.3'), '49.36.10.20');
  });

  it('does not believe an address a client typed in front of its real one', async () => {
    assert.equal(await ipFor(trustProxySetting(undefined), '1.2.3.4, 49.36.10.20, 10.0.4.7'), '49.36.10.20');
  });

  it('still honours an explicit hop count', () => {
    assert.equal(trustProxySetting('2'), 2);
  });
});

// ── T-035, T-045 ───────────────────────────────────────────────────────────────────────────────────────────────────────
import { isDisposableEmail } from '../dist/common/security/disposable-email.js';
import { weightedAverageCost } from '../dist/inventory/inventory.service.js';

describe('Throwaway mailboxes are refused for new accounts (T-035)', () => {
  it('spots public inboxes, including subdomains, and leaves real ones alone', () => {
    assert.equal(isDisposableEmail('owner@yopmail.com'), true);
    assert.equal(isDisposableEmail('Owner@Mailinator.com'), true);
    assert.equal(isDisposableEmail('x@inbox.guerrillamail.com'), true);
    assert.equal(isDisposableEmail('nikhil@gmail.com'), false);
    assert.equal(isDisposableEmail('hello@pangat.in'), false);
  });
});

describe('Weighted average ingredient cost (T-045)', () => {
  it('blends old stock and the delivery, and uses the new price when nothing is on hand', () => {
    assert.equal(weightedAverageCost(10, 50, 25, 48), 48.57);
    assert.equal(weightedAverageCost(0, 50, 25, 48), 48);
    assert.equal(weightedAverageCost(4, 0, 6, 30), 30);
  });
});

describe('T-074: inventory work inside the order transaction stays on its one connection', async () => {
  const { InventoryService } = await import('../dist/inventory/inventory.service.js');
  const boom = (what) => new Proxy({}, { get: () => () => { throw new Error(`second pool connection used: ${what}`); } });

  it('deducts, adjusts and reverses using only the passed manager', async () => {
    const svc = new InventoryService(
      boom('ingredientRepo'), boom('stockMovementRepo'), boom('recipeRepo'), boom('recipeIngredientRepo'),
      boom('restaurantRepo'), boom('menuItemRepo'), { record: async () => ({}) }, boom('dataSource'),
    );
    const seen = [];
    const em = {
      query: async () => [],
      find: async () => [],
      getRepository: (entity) => {
        seen.push(entity.name);
        if (entity.name === 'Restaurant') return { findOne: async () => ({ id: 'r1', autoDeductInventory: true }) };
        if (entity.name === 'Recipe') return { find: async () => [] };
        throw new Error('unexpected repository ' + entity.name);
      },
    };
    await svc.deductInventoryForOrder('r1', 'o1', [{ menuItemId: 'm1', quantity: 2 }], em);
    await svc.adjustInventoryForOrderEdit('r1', 'o1', [{ menuItemId: 'm1', quantity: 2 }], [{ menuItemId: 'm1', quantity: 3 }], null, em);
    await svc.reverseInventoryForCancelledOrder('r1', 'o1', null, 'test', em);
    assert.ok(seen.includes('Restaurant') && seen.includes('Recipe'));
  });
});

describe('T-075: per-device sign-in locks can be seen and cleared', async () => {
  const locks = await import('../dist/auth/login-device-locks.js');

  it('lists a locked device and clears every device of that account only', () => {
    const lim = locks.loginDeviceLimiter(5, 15);
    for (let i = 0; i < 5; i++) {
      lim.fail(locks.loginDeviceKey('staff-a', '1.1.1.1'));
      lim.fail(locks.loginDeviceKey('staff-a', '2.2.2.2'));
      lim.fail(locks.loginDeviceKey('staff-b', '1.1.1.1'));
    }
    const listed = locks.deviceLockedAccounts();
    assert.ok(listed.has('staff-a') && listed.has('staff-b'));
    assert.equal(locks.clearLoginDeviceLocks('staff-a'), 2);
    assert.equal(lim.retryAfterSeconds(locks.loginDeviceKey('staff-a', '1.1.1.1')), 0);
    assert.ok(lim.retryAfterSeconds(locks.loginDeviceKey('staff-b', '1.1.1.1')) > 0, 'another account stays locked');
    assert.equal(locks.clearLoginDeviceLocks('staff-b'), 1);
  });
});

describe('T-082: menu item input is checked before it is saved', async () => {
  const { plainToInstance } = await import('class-transformer');
  const { validate } = await import('class-validator');
  const { CreateItemDto } = await import('../dist/menu/dto/create-item.dto.js');
  const errorsFor = async (body) => (await validate(plainToInstance(CreateItemDto, body), { whitelist: true, forbidNonWhitelisted: true })).length;
  const ok = { name: 'Burger', price: 149.5, categoryId: 'c1' };

  it('accepts a normal dish with add-ons, including ids sent back by the editor', async () => {
    assert.equal(await errorsFor({ ...ok, modifiers: [{ id: 'g1', menuItemId: 'm1', name: 'Size', type: 'SINGLE', isRequired: true, options: [{ name: 'Large', price: 40.5 }] }] }), 0);
  });
  it('refuses a zero, huge or 3-decimal price', async () => {
    assert.ok(await errorsFor({ ...ok, price: 0 }));
    assert.ok(await errorsFor({ ...ok, price: 1e12 }));
    assert.ok(await errorsFor({ ...ok, price: 9.999 }));
  });
  it('refuses an unknown add-on type, options that are not a list, and a negative add-on price', async () => {
    assert.ok(await errorsFor({ ...ok, modifiers: [{ name: 'Size', type: 'WHATEVER', options: [] }] }));
    assert.ok(await errorsFor({ ...ok, modifiers: [{ name: 'Size', type: 'SINGLE', options: 'big' }] }));
    assert.ok(await errorsFor({ ...ok, modifiers: [{ name: 'Size', type: 'SINGLE', options: [{ name: 'Egg', price: -40 }] }] }));
  });
});

describe('T-097: GST on the service charge and the delivery fee', () => {
  it('taxes food + service charge + delivery fee as one taxable value', () => {
    // Rs 400 food, 10% service (40), Rs 30 delivery, 5% GST on 470 = 23.50
    const t = computeTotals(40000, 5, 10, 3000);
    assert.deepEqual(t, { subtotal: 400, gstAmount: 23.5, serviceChargeAmount: 40, deliveryFee: 30, totalAmount: 493.5 });
  });
});

import { gstRateForBill, taxSplitForCredit, taxableBasePaise } from '../dist/orders/order-pricing.js';

describe('T-117: GST rate printed on the bill', () => {
  it('prints the stored rate when the order has one', () => {
    assert.equal(gstRateForBill(18, 7.61, 42.3), 18);
    assert.equal(gstRateForBill('5.00', 2.12, 42.3), 5);
    assert.equal(gstRateForBill(0, 0, 42.3), 0);
  });
  it('snaps an older order to its slab instead of 17.99% or 5.01%', () => {
    // Rs 42.30 at 18% = 7.614 -> 7.61, worked back = 17.99%; at 5% = 2.115 -> 2.12, worked back = 5.01%
    assert.equal(gstRateForBill(null, 7.61, 42.3), 18);
    assert.equal(gstRateForBill(undefined, 2.12, 42.3), 5);
    assert.equal(gstRateForBill(null, 11.4, 228), 5);
  });
  it('does not invent a slab for a rate far from every slab', () => {
    assert.equal(gstRateForBill(null, 10, 100), 10);
    assert.equal(gstRateForBill(null, 0, 0), 0);
  });
});

describe('T-116: tax split on credit notes', () => {
  const order = { totalAmount: 239.4, gstAmount: 11.4, subtotal: 180, gstOnCharges: true };
  it('the taxable value of a GST-on-charges bill is total less GST', () => {
    assert.equal(taxableBasePaise(order), 22800);
    assert.equal(taxableBasePaise({ totalAmount: 207.9, gstAmount: 9.9, subtotal: 198, gstOnCharges: false }), 19800);
  });
  it('a half refund reverses half the GST and half the taxable value', () => {
    assert.deepEqual(taxSplitForCredit(order, 0, 119.7), { gstAmount: 5.7, taxableValue: 114 });
  });
  it('credit notes of one bill add up to the whole bill, to the paisa', () => {
    const parts = [33.33, 33.33, 100, 72.74];
    let before = 0; let gst = 0; let taxable = 0;
    for (const p of parts) {
      const s = taxSplitForCredit(order, before, p);
      gst = Math.round((gst + s.gstAmount) * 100) / 100;
      taxable = Math.round((taxable + s.taxableValue) * 100) / 100;
      before = Math.round((before + p) * 100) / 100;
    }
    assert.equal(before, 239.4);
    assert.equal(gst, 11.4);
    assert.equal(taxable, 228);
  });
  it('an older bill reverses GST on the food only', () => {
    const old = { totalAmount: 207.9, gstAmount: 9.9, subtotal: 198, gstOnCharges: false };
    assert.deepEqual(taxSplitForCredit(old, 0, 207.9), { gstAmount: 9.9, taxableValue: 198 });
  });
});
