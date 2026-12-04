/**
 * Online payments into a restaurant's own Razorpay account: the pure decision logic, no database, no network.
 * (The live behaviour is in vendor-payments.e2e.test.mjs.)
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'crypto';
import { accountUsability, platformOnlineReady } from '../dist/payments/online-offered.js';
import { isPartnerConfigured, readPartnerConfig, PartnerClient } from '../dist/payments/partner.client.js';
import { resolveOperations, DEFAULT_OPERATIONS } from '../dist/restaurants/operations.js';
import { PaymentMethod } from '../dist/common/enums/index.js';

const KEYS = ['RAZORPAY_PARTNER_CLIENT_ID', 'RAZORPAY_PARTNER_CLIENT_SECRET', 'RAZORPAY_PARTNER_REDIRECT_URI', 'RAZORPAY_PARTNER_WEBHOOK_SECRET', 'RAZORPAY_PARTNER_MODE'];
let saved;
beforeEach(() => { saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]])); for (const k of KEYS) delete process.env[k]; });
afterEach(() => { for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]); });

const good = { clientId: 'PartnerClientAbc123', clientSecret: 'a_real_looking_secret', redirectUri: 'https://api.example.com/api/v1/payments/connect/callback', webhookSecret: 'whsec', mode: 'test' };

describe('partner credentials', () => {
  it('nothing configured means online payment is off', () => {
    assert.equal(isPartnerConfigured(readPartnerConfig()), false);
    assert.equal(platformOnlineReady(readPartnerConfig()), false);
  });
  it('the placeholders from .env.example are not credentials', () => {
    for (const bad of [
      { ...good, clientId: 'xxxxxxxxxxxxxx' },
      { ...good, clientSecret: 'replace_with_your_client_secret' },
      { ...good, clientId: 'your_client_id_here' },
      { ...good, clientSecret: 'short' },
      { ...good, redirectUri: '' },
      { ...good, redirectUri: 'http://api.example.com/callback' }, // plain http is only for localhost
      { ...good, redirectUri: 'ftp://x' },
    ]) assert.equal(isPartnerConfigured(bad), false, JSON.stringify(bad));
    assert.equal(isPartnerConfigured(good), true);
    assert.equal(isPartnerConfigured({ ...good, redirectUri: 'http://localhost:4000/api/v1/payments/connect/callback' }), true, 'local development');
  });
  it('reads credentials and the mode from the environment', () => {
    Object.assign(process.env, { RAZORPAY_PARTNER_CLIENT_ID: good.clientId, RAZORPAY_PARTNER_CLIENT_SECRET: good.clientSecret, RAZORPAY_PARTNER_REDIRECT_URI: good.redirectUri, RAZORPAY_PARTNER_MODE: 'LIVE' });
    const c = readPartnerConfig();
    assert.equal(c.mode, 'live');
    assert.equal(isPartnerConfigured(c), true);
    process.env.RAZORPAY_PARTNER_MODE = 'anything-else';
    assert.equal(readPartnerConfig().mode, 'test', 'unknown values fall back to test, never to live');
  });
});

describe('who may take money: accountUsability', () => {
  const acc = (o = {}) => ({ status: 'CONNECTED', mode: 'test', activationStatus: 'unknown', ...o });
  it('not connected, revoked or errored accounts take nothing', () => {
    assert.equal(accountUsability(null, good).usable, false);
    assert.match(accountUsability(null, good).reason, /Connect your Razorpay/);
    assert.equal(accountUsability(acc({ status: 'REVOKED' }), good).usable, false);
    assert.equal(accountUsability(acc({ status: 'ERROR' }), good).usable, false);
  });
  it('a connected account in the platform\'s mode is usable, including one Razorpay never sent an event for', () => {
    assert.deepEqual(accountUsability(acc(), good), { usable: true, reason: null });
    assert.equal(accountUsability(acc({ activationStatus: 'activated' }), good).usable, true);
  });
  it('a test connection cannot take live money (and the reverse): the owner is told to reconnect', () => {
    const live = { ...good, mode: 'live' };
    const r = accountUsability(acc({ mode: 'test' }), live);
    assert.equal(r.usable, false);
    assert.match(r.reason, /Reconnect/);
    assert.equal(accountUsability(acc({ mode: 'live' }), good).usable, false);
  });
  it('in LIVE mode Razorpay\'s own KYC states gate payments, each with an explanation; in test mode they do not', () => {
    const live = { ...good, mode: 'live' };
    for (const st of ['created', 'under_review', 'needs_clarification', 'suspended', 'rejected']) {
      const r = accountUsability(acc({ mode: 'live', activationStatus: st }), live);
      assert.equal(r.usable, false, st);
      assert.ok(r.reason && r.reason.length > 30, st);
      assert.equal(accountUsability(acc({ mode: 'test', activationStatus: st }), good).usable, true, `${st} does not matter in test mode`);
    }
    assert.equal(accountUsability(acc({ mode: 'live', activationStatus: 'activated' }), live).usable, true);
    assert.equal(accountUsability(acc({ mode: 'live', activationStatus: 'unknown' }), live).usable, true);
  });
  it('without platform credentials nothing is usable, whatever the account says', () => {
    assert.equal(accountUsability(acc(), { ...good, clientSecret: '' }).usable, false);
  });
});

describe('signatures', () => {
  const client = new PartnerClient();
  it('a webhook is genuine only if HMAC-SHA256 of the RAW body matches the partner secret', () => {
    process.env.RAZORPAY_PARTNER_WEBHOOK_SECRET = 'whsec_unit';
    const raw = '{"event":"account.activated","account_id":"acc_1"}';
    const sig = crypto.createHmac('sha256', 'whsec_unit').update(raw).digest('hex');
    assert.equal(client.verifyWebhookSignature(raw, sig), true);
    assert.equal(client.verifyWebhookSignature(raw + ' ', sig), false, 'a re-serialised body does not match');
    assert.equal(client.verifyWebhookSignature(raw, sig.replace(/.$/, sig.endsWith('0') ? '1' : '0')), false);
    assert.equal(client.verifyWebhookSignature(raw, ''), false);
    assert.equal(client.verifyWebhookSignature(raw, 'short'), false);
  });
  it('with no webhook secret configured, nothing is ever accepted', () => {
    const raw = '{}';
    assert.equal(client.verifyWebhookSignature(raw, crypto.createHmac('sha256', '').update(raw).digest('hex')), false);
  });
  it('the authorise URL has exactly the parameters Razorpay documents', () => {
    Object.assign(process.env, { RAZORPAY_PARTNER_CLIENT_ID: good.clientId, RAZORPAY_PARTNER_REDIRECT_URI: good.redirectUri });
    const u = new URL(client.authorizeUrl('STATE123'));
    assert.equal(`${u.origin}${u.pathname}`, 'https://auth.razorpay.com/authorize');
    assert.deepEqual([...u.searchParams.keys()].sort(), ['client_id', 'redirect_uri', 'response_type', 'scope', 'state']);
    assert.equal(u.searchParams.get('response_type'), 'code');
    assert.equal(u.searchParams.get('scope'), 'read_write');
    assert.equal(u.searchParams.get('state'), 'STATE123');
  });
});

describe('outlet settings', () => {
  it('online payment is OFF by default, an older outlet with no saved setting stays off, and ONLINE is a payment method', () => {
    assert.equal(DEFAULT_OPERATIONS.payments.online, false);
    assert.equal(resolveOperations(null).payments.online, false);
    assert.equal(resolveOperations({ payments: { upi: true, payAtCounter: true, cod: true } }).payments.online, false);
    assert.equal(resolveOperations({ payments: { online: true } }).payments.online, true);
    assert.equal(PaymentMethod.ONLINE, 'ONLINE');
  });
});
