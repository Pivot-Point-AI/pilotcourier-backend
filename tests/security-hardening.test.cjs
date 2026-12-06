// Regression tests for the Dec 2026 security audit fixes (SEC-B-03, -07, -08, -09, -12).
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = 'test-only-jwt-secret-not-used-anywhere-else-0123456789';
process.env.VERCEL = '1';
require('../dist/utils/logger').default.silent = true;

const { asString, escapeRegex, isSingleEmail, escapeHtml, clampInt } = require('../dist/utils/sanitize');
const User = require('../dist/models/User').default;

test('asString never lets a Mongo operator object through', () => {
  assert.equal(asString({ $ne: '' }), '');
  assert.equal(asString(['a']), '');
  assert.equal(asString('  a@b.co  '), 'a@b.co');
  assert.equal(asString('x'.repeat(500), 10).length, 10);
});

test('escapeRegex neutralises regex metacharacters', () => {
  assert.equal(escapeRegex('(a+)+$'), String.raw`\(a\+\)\+\$`);
  assert.equal(new RegExp(escapeRegex('a.b')).test('axb'), false);
});

test('only a single mailbox is accepted as an email', () => {
  assert.equal(isSingleEmail('ann@example.com'), true);
  assert.equal(isSingleEmail('ann+tag@example.co.uk'), true);
  for (const bad of ['a@x.com,b@y.com', 'a@x.com;b@y.com', 'a@x.com b@y.com', 'Ann <a@x.com>', '"a"@x.com', 'a@x', '']) {
    assert.equal(isSingleEmail(bad), false, bad);
  }
});

test('User model also rejects multi-recipient emails', () => {
  const base = { firstName: 'A', lastName: 'B', phone: '1', password: 'longenough1' };
  assert.equal(new User({ ...base, email: 'a@x.com,b@y.com' }).validateSync()?.errors?.email?.message, 'Please enter a valid email');
  assert.equal(new User({ ...base, email: 'ann@example.com' }).validateSync()?.errors?.email, undefined);
});

test('escapeHtml blocks markup injected through firstName', () => {
  assert.equal(escapeHtml('<a href="https://evil.example">x</a>'), '&lt;a href=&quot;https://evil.example&quot;&gt;x&lt;/a&gt;');
});

test('clampInt bounds pagination', () => {
  assert.equal(clampInt('999999', 10, 1, 50), 50);
  assert.equal(clampInt('-5', 10, 1, 50), 1);
  assert.equal(clampInt('abc', 10, 1, 50), 10);
  assert.equal(clampInt(undefined, 10, 1, 50), 10);
});

test('JWT secret has no public fallback and tokens are pinned to HS256', () => {
  const jwt = require('jsonwebtoken');
  const { authenticate } = require('../dist/middleware/auth.middleware');
  const run = (token) => new Promise((resolve) => {
    const res = { status(c) { this.code = c; return this; }, json() { resolve(this.code); } };
    authenticate({ headers: { authorization: `Bearer ${token}` } }, res, () => resolve('next'));
  });
  return (async () => {
    assert.equal(await run(jwt.sign({ userId: 'u', role: 'admin' }, 'fallback_secret')), 401);
    assert.equal(await run(jwt.sign({ userId: 'u', role: 'admin' }, process.env.JWT_SECRET, { algorithm: 'HS512' })), 401);
    assert.equal(await run(jwt.sign({ userId: 'u', role: 'customer' }, process.env.JWT_SECRET)), 'next');
  })();
});

test('Stripe webhook refuses to run without a configured secret', async () => {
  const saved = process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  try {
    const { stripeWebhook } = require('../dist/controllers/payment.controller');
    let code;
    await stripeWebhook({ body: Buffer.from('{}'), headers: { 'stripe-signature': 't=1,v1=00' } }, { status(c) { code = c; return this; }, json() {} });
    assert.equal(code, 503);
  } finally {
    if (saved !== undefined) process.env.STRIPE_WEBHOOK_SECRET = saved;
  }
});

test('startup check rejects a missing JWT secret', () => {
  const { assertRequiredEnv } = require('../dist/config/env');
  const keep = { j: process.env.JWT_SECRET, m: process.env.MONGODB_URI };
  process.env.MONGODB_URI = 'mongodb://localhost/test';
  delete process.env.JWT_SECRET;
  try { assert.throws(() => assertRequiredEnv(), /JWT_SECRET/); }
  finally { process.env.JWT_SECRET = keep.j; if (keep.m === undefined) delete process.env.MONGODB_URI; else process.env.MONGODB_URI = keep.m; }
});
