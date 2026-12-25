import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sameSecret } from '../dist/common/security/same-secret.js';
import { redactForGuest } from '../dist/orders/order-redaction.js';
import { HttpExceptionFilter } from '../dist/common/filters/http-exception.filter.js';
import { QueryFailedError } from 'typeorm';
import { OrdersService } from '../dist/orders/orders.service.js';

describe('sameSecret', () => {
  it('matches only the same text, and never throws on what a stranger may send', () => {
    const want = 'a'.repeat(48);
    assert.equal(sameSecret(want, want), true);
    // 'é' x48 has the same LENGTH and twice the bytes: crypto.timingSafeEqual throws on it
    for (const bad of ['é'.repeat(48), 'b'.repeat(48), '', undefined, null, 5, {}, [want]]) assert.equal(sameSecret(bad, want), false);
    assert.equal(sameSecret('', ''), false);
    assert.equal(sameSecret('x', null), false);
  });
});

describe('redactForGuest', () => {
  it('keeps the order, drops the outlet record and our bookkeeping, and does not touch the original', () => {
    const order = { id: 'ORD-1', totalAmount: 105, items: [{ id: 'i' }], idempotencyKey: 'k', requestHash: 'h', refundReason: 'staff note', cancelledByStaffId: 's', restaurant: { name: 'Cafe', slug: 'cafe', email: 'owner@example.com', phone: '1', upiVpa: 'x@upi', organizationId: 'o' } };
    const out = redactForGuest(order);
    assert.deepEqual(out, { id: 'ORD-1', totalAmount: 105, items: [{ id: 'i' }], restaurant: { name: 'Cafe', slug: 'cafe' } });
    assert.equal(order.restaurant.email, 'owner@example.com');
    assert.equal(redactForGuest(undefined), undefined);
  });
});

describe('database value errors are the caller\'s mistake', () => {
  const statusOf = (exception) => {
    let status;
    const res = { status(s) { status = s; return this; }, json() { return this; }, setHeader() {}, getHeader() {} };
    const req = { method: 'GET', url: '/x', headers: {} };
    new HttpExceptionFilter().catch(exception, { switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }) });
    return status;
  };
  const pgError = (code) => new QueryFailedError('INSERT', [], Object.assign(new Error('db'), { code }));
  it('a value that does not fit its column is 400, a lost race is 409, every other database error is still 500', () => {
    for (const c of ['22P02', '22001', '22003', '22008', '22021']) assert.equal(statusOf(pgError(c)), 400, c);
    assert.equal(statusOf(pgError('23505')), 409);
    for (const c of ['22012', '40P01', '53300', '42P01']) assert.equal(statusOf(pgError(c)), 500, c);
    assert.equal(statusOf(Object.assign(new Error('not a database error'), { code: '22P02' })), 500);
  });
});

describe('Razorpay refunds never take the whole connection pool', () => {
  it('runs at most three at a time, all of them finish, and a failure frees its place', async () => {
    const svc = Object.create(OrdersService.prototype);
    Object.assign(svc, { razorpaySlots: 3, razorpayQueue: [] });
    let now = 0, peak = 0;
    const work = (i) => svc.withRazorpaySlot(async () => {
      peak = Math.max(peak, ++now);
      await new Promise((r) => setTimeout(r, 5));
      now--;
      if (i % 4 === 0) throw new Error('gateway');
      return i;
    });
    const out = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => work(i)));
    assert.equal(peak, 3);
    assert.equal(out.filter((r) => r.status === 'fulfilled').length, 15);
    assert.equal(svc.razorpaySlots, 3);
  });
});
