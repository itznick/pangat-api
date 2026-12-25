// Geofenced ordering: a photographed QR code must not let someone order from another place. The server decides, from a position the guest's
// browser reports with each order; the outlet's own point never leaves the API for guests and the guest's position is never stored.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { checkGeofence, distanceMeters, geofenceProblem, publicGeofence, resolveGeofence } from '../dist/restaurants/geofence.js';
import { resolveOperations } from '../dist/restaurants/operations.js';
import { RestaurantsService } from '../dist/restaurants/restaurants.service.js';
import { UpdateSettingsDto } from '../dist/restaurants/dto/update-settings.dto.js';
import { CreateOrderDto } from '../dist/orders/dto/create-order.dto.js';
import { OrdersService } from '../dist/orders/orders.service.js';

const CAFE = { latitude: 18.5362, longitude: 73.8939 }; // Koregaon Park, Pune
/** A point `m` metres north of the cafe */
const north = (m, accuracyMeters = 10) => ({ latitude: CAFE.latitude + m / 111_195, longitude: CAFE.longitude, accuracyMeters });
const fence = (over = {}) => ({ enabled: true, ...CAFE, radiusMeters: 100, includeTakeaway: true, ...over });
const codeOf = async (p) => { try { await p; return 'OK'; } catch (e) { return e.getResponse?.().code ?? e.message; } };

describe('Geofence: distance', () => {
  it('matches known distances', () => {
    assert.equal(distanceMeters(CAFE, CAFE), 0);
    assert.ok(Math.abs(distanceMeters(CAFE, north(100)) - 100) < 0.5);
    // Mumbai CSMT to Pune station, about 118 km in a straight line
    const d = distanceMeters({ latitude: 18.9398, longitude: 72.8355 }, { latitude: 18.5289, longitude: 73.8744 });
    assert.ok(d > 117_000 && d < 120_500, String(d));
  });
  it('is right across the 180th meridian', () => {
    assert.ok(distanceMeters({ latitude: 0, longitude: 179.9995 }, { latitude: 0, longitude: -179.9995 }) < 120);
  });
});

describe('Geofence: decision', () => {
  it('is off for outlets that never set it up', () => {
    assert.equal(checkGeofence(resolveOperations(null).geofence, 'DINE_IN', undefined).ok, true);
  });
  it('allows a guest inside and refuses one outside', () => {
    assert.equal(checkGeofence(fence(), 'DINE_IN', north(60)).ok, true);
    const r = checkGeofence(fence(), 'DINE_IN', north(2000));
    assert.equal(r.ok, false); assert.equal(r.code, 'OUTSIDE_ORDERING_AREA');
    assert.match(r.message, /2 km/);
  });
  it('gives the benefit of the reported GPS error, but only up to 100 m', () => {
    assert.equal(checkGeofence(fence(), 'DINE_IN', north(140, 50)).ok, true);
    assert.equal(checkGeofence(fence(), 'DINE_IN', north(160, 50)).ok, false);
    assert.equal(checkGeofence(fence(), 'DINE_IN', north(3000, 50_000)).ok, false, 'a claimed huge error must not open the fence');
  });
  it('asks for a better fix when the position is too vague to tell', () => {
    assert.equal(checkGeofence(fence(), 'DINE_IN', north(300, 400)).code, 'LOCATION_INACCURATE');
    assert.equal(checkGeofence(fence(), 'DINE_IN', north(0, 5000)).code, 'LOCATION_INACCURATE', 'a city-wide position is not proof of being here');
    assert.equal(checkGeofence(fence(), 'DINE_IN', north(9000, 5000)).code, 'OUTSIDE_ORDERING_AREA');
  });
  it('needs a position', () => {
    assert.equal(checkGeofence(fence(), 'DINE_IN', undefined).code, 'LOCATION_REQUIRED');
    assert.equal(checkGeofence(fence(), 'DINE_IN', { latitude: NaN, longitude: 1, accuracyMeters: 1 }).code, 'LOCATION_REQUIRED');
  });
  it('covers takeaway unless the owner opens it, and never delivery', () => {
    assert.equal(checkGeofence(fence(), 'TAKEAWAY', north(2000)).ok, false);
    assert.equal(checkGeofence(fence({ includeTakeaway: false }), 'TAKEAWAY', undefined).ok, true);
    assert.equal(checkGeofence(fence(), 'DELIVERY', undefined).ok, true);
  });
});

describe('Geofence: settings', () => {
  it('partial or old JSON resolves to a safe default', () => {
    assert.deepEqual(resolveGeofence(undefined), { enabled: false, latitude: null, longitude: null, radiusMeters: 100, includeTakeaway: true });
    assert.equal(resolveOperations({ geofence: { enabled: true } }).geofence.radiusMeters, 100);
  });
  it('cannot be switched on without a point', () => {
    assert.match(geofenceProblem(fence({ latitude: null })), /location/i);
    assert.match(geofenceProblem(fence({ latitude: 0, longitude: 0 })), /location/i);
    assert.equal(geofenceProblem(fence()), null);
    assert.equal(geofenceProblem(resolveGeofence(undefined)), null);
  });
  it('guests never receive the outlet point', () => {
    assert.deepEqual(publicGeofence(fence()), { enabled: true, radiusMeters: 100, includeTakeaway: true });
  });
  it('validates bounds', async () => {
    const bad = async (geofence) => (await validate(plainToInstance(UpdateSettingsDto, { operations: { geofence } }), { whitelist: true, forbidNonWhitelisted: true })).length > 0;
    assert.equal(await bad({ enabled: true, latitude: 18.5, longitude: 73.8, radiusMeters: 100, includeTakeaway: true }), false);
    assert.equal(await bad({ enabled: false, latitude: null, longitude: null }), false);
    for (const g of [{ latitude: 91 }, { longitude: -181 }, { radiusMeters: 5 }, { radiusMeters: 9000 }, { radiusMeters: '100' }, { enabled: 'yes' }, { enabled: null }, { radiusMeters: null }, { extra: 1 }]) assert.equal(await bad(g), true, JSON.stringify(g));
  });
  it('saving merges with the stored rules, refuses an unusable fence and records the change', async () => {
    const outlet = { id: 'r1', slug: 'cafe', operations: { geofence: fence({ radiusMeters: 150 }), avgPrepMinutes: 20 }, tables: [] };
    const audits = [];
    const manager = { transaction: async (cb) => cb({ getRepository: () => ({ save: async (x) => x }) }) };
    const s = new RestaurantsService({ findOne: async () => ({ ...outlet }), manager }, {}, {}, undefined, { record: async (a) => audits.push(a) });
    const saved = await s.updateSettings('cafe', { operations: { geofence: { radiusMeters: 200 } } }, {});
    assert.deepEqual(saved.operations.geofence, fence({ radiusMeters: 200 }));
    assert.equal(saved.operations.avgPrepMinutes, 20);
    assert.equal(audits[0].metadata.geofence.from.radiusMeters, 150);
    assert.equal(audits[0].metadata.geofence.to.radiusMeters, 200);
    await assert.rejects(s.updateSettings('cafe', { operations: { geofence: { latitude: null, longitude: null } } }, {}), /location/i);
  });
});

describe('Geofence: placing an order', () => {
  const dish = { id: 'm1', restaurantId: 'r1', name: 'Misal Pav', price: 100, isAvailable: true, modifiers: [] };
  function harness(geofence) {
    const outlet = { id: 'r1', slug: 'cafe', name: 'Cafe', organizationId: null, gstPercentage: 5, serviceChargePercentage: 0, operations: { geofence } };
    const table = { id: 't1', restaurantId: 'r1', tableNumber: 'T01', status: 'VACANT', qrToken: 'table-key' };
    const saved = [];
    const orders = { findOne: async ({ where }) => saved.find((o) => o.idempotencyKey === where.idempotencyKey) ?? null, create: (x) => x, save: async (x) => { saved.push(x); return x; } };
    const ds = { transaction: async (cb) => cb({ getRepository: () => orders, query: async () => [] }) };
    const s = new OrdersService(orders, { create: (x) => x }, { findOne: async () => outlet }, { findOne: async () => table, find: async () => [table], save: async (t) => t }, { findOne: async () => dish }, {}, { emitNewOrder() {}, emitTableStatus() {} }, {}, ds);
    return { s, saved };
  }
  const order = (over = {}) => ({ restaurantSlug: 'cafe', orderType: 'DINE_IN', tableNumber: 'T01', tableKey: 'table-key', items: [{ menuItemId: 'm1', quantity: 1 }], ...over });

  it('a photographed QR cannot order from home, and the guest at the table can', async () => {
    const { s, saved } = harness(fence());
    assert.equal(await codeOf(s.create(order({ location: north(5000) }), 'k1')), 'OUTSIDE_ORDERING_AREA');
    assert.equal(await codeOf(s.create(order(), 'k2')), 'LOCATION_REQUIRED');
    assert.equal(saved.length, 0);
    await s.create(order({ location: north(20) }), 'k3');
    assert.equal(saved.length, 1);
    assert.doesNotMatch(JSON.stringify(saved[0]), /latitude|longitude|accuracy/i, 'the guest position is never stored');
  });
  it('switching to takeaway is no way around it', async () => {
    const { s } = harness(fence());
    assert.equal(await codeOf(s.create(order({ orderType: 'TAKEAWAY', tableNumber: undefined, customerName: 'A', consentAccepted: true, location: north(5000) }), 'k1')), 'OUTSIDE_ORDERING_AREA');
  });
  it('staff of the outlet take walk-in orders without a position; staff of another outlet are ordinary guests', async () => {
    const { s, saved } = harness(fence());
    await s.create(order(), 'k1', { role: 'CASHIER', restaurantId: 'r1' });
    assert.equal(saved.length, 1);
    assert.equal(await codeOf(s.create(order(), 'k2', { role: 'CASHIER', restaurantId: 'other' })), 'LOCATION_REQUIRED');
  });
  it('a retry of an accepted order returns that order even when the position moved', async () => {
    const { s, saved } = harness(fence());
    const first = await s.create(order({ location: north(20) }), 'k1');
    assert.equal(await s.create(order({ location: north(900) }), 'k1'), first);
    assert.equal(saved.length, 1);
  });
  it('refused attempts from far away never use up the order allowance of the outlet', async () => {
    const { s, saved } = harness(fence());
    for (let i = 0; i < 80; i++) assert.equal(await codeOf(s.create(order({ location: north(5000) }), `far-${i}`)), 'OUTSIDE_ORDERING_AREA');
    await s.create(order({ tableNumber: 'T01', location: north(10) }), 'real');
    assert.equal(saved.length, 1);
  });
  it('the request validates the position', async () => {
    const errs = async (location) => (await validate(plainToInstance(CreateOrderDto, order({ location })), { whitelist: true, forbidNonWhitelisted: true })).length;
    assert.equal(await errs(undefined), 0);
    assert.equal(await errs(north(5)), 0);
    for (const l of [{ latitude: 100, longitude: 0, accuracyMeters: 5 }, { latitude: '18', longitude: 73, accuracyMeters: 5 }, { latitude: 18, longitude: 73 }, { latitude: 18, longitude: 73, accuracyMeters: -1 }, 'here', []]) assert.ok(await errs(l), JSON.stringify(l));
  });
});
