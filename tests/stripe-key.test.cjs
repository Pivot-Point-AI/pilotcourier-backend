const {test, before, after, beforeEach, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
process.env.JWT_SECRET = 'test-only-jwt-secret-not-used-anywhere-else-0123456789';
process.env.STRIPE_SECRET_KEY = 'sk_test_fromenvironment';
process.env.VERCEL = '1';
delete process.env.LIVE_BOOKINGS_ENABLED;
process.env.STRIPE_KEY_OWNER_EMAIL = 'Owner@example.test';
const logger = require('../dist/utils/logger').default;
const express = require('express');
const jwt = require('jsonwebtoken');
const User = require('../dist/models/User').default;
const AdminAudit = require('../dist/models/AdminAudit').default;
const SecretSetting = require('../dist/models/SecretSetting').default;
const { stripe } = require('../dist/services/payment.service');
const service = require('../dist/services/stripe-key.service');
const { liveBookingsEnabled } = require('../dist/utils/booking-access');
const routes = require('../dist/routes').default;

const KEY = 'sk_test_' + 'FakeKeyForTests0123456789';
const adminId = '507f1f77bcf86cd799439011';
const originals = [];
function stub(o, k, fn) { originals.push([o, k, o[k]]); o[k] = fn; }
let server, base, role, email, stored, audits, logs, checks, verdict;

before(async () => {
  const app = express(); app.use(express.json()); app.use('/api', routes);
  app.use(require('../dist/middleware/error.middleware').errorHandler);
  server = http.createServer(app); await new Promise(r => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => server.close());
beforeEach(() => {
  role = 'admin'; email = 'owner@example.test'; stored = null; audits = []; logs = []; checks = []; verdict = 'ok';
  stripe._setApiKey('sk_test_fromenvironment');
  stub(User, 'findById', () => ({ select: () => ({ lean: async () => ({ role, email, isActive: true }) }) }));
  stub(AdminAudit, 'create', async (e) => { audits.push(e); });
  stub(SecretSetting, 'updateOne', async (_q, u) => { stored = u.$set; });
  stub(SecretSetting, 'findOne', () => ({ select: () => ({ lean: async () => stored }) }));
  stub(service.checker, 'check', async (k) => { checks.push(k); return verdict; });
  for (const level of ['error', 'warn', 'info', 'http', 'debug']) stub(logger, level, (...a) => { logs.push(JSON.stringify(a)); });
});
afterEach(() => { while (originals.length) { const [o, k, v] = originals.pop(); o[k] = v; } });

const token = (r = 'admin') => jwt.sign({ userId: adminId, role: r }, process.env.JWT_SECRET, { expiresIn: '5m' });
const post = async (body, auth = token()) => {
  const r = await fetch(base + '/admin/stripe-key', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
};
const inUse = () => stripe.getApiField('auth');

test('saving stores the key encrypted, uses it at once, and never sends it back', async () => {
  const r = await post({ key: `  ${KEY}\n` });
  assert.equal(r.status, 200);
  assert.equal(r.text, '{"success":true}');
  assert.ok(!JSON.stringify(stored).includes(KEY));
  assert.equal(inUse(), `Bearer ${KEY}`);
  assert.ok(!JSON.stringify(audits).includes(KEY) && !logs.join().includes(KEY), 'not in the activity log or server log');
  assert.equal(audits.length, 1);
});

test('the saved key is used again after a restart', async () => {
  await post({ key: KEY });
  stripe._setApiKey('sk_test_fromenvironment');
  await service.loadStripeKey();
  assert.equal(inUse(), `Bearer ${KEY}`);
});

test('with nothing saved, or an unreadable value, the environment key stays and the server still starts', async () => {
  await service.loadStripeKey();
  assert.equal(inUse(), 'Bearer sk_test_fromenvironment');
  stored = { value: 'not.really.encrypted' };
  await service.loadStripeKey();
  assert.equal(inUse(), 'Bearer sk_test_fromenvironment');
});

test('only an admin can save, and the key cannot be read', async () => {
  assert.equal((await post({ key: KEY }, null)).status, 401);
  assert.equal((await post({ key: KEY }, token('user'))).status, 403);
  role = 'user'; // an admin token whose account was since demoted
  assert.equal((await post({ key: KEY })).status, 403);
  assert.equal(stored, null); assert.equal(checks.length, 0);
  role = 'admin';
  assert.equal((await fetch(base + '/admin/stripe-key', { headers: { Authorization: `Bearer ${token()}` } })).status, 404);
});

test('only the owner login can save; other admins are refused and the page is hidden from them', async () => {
  const access = async () => (await fetch(base + '/admin/stripe-key/access', { headers: { Authorization: `Bearer ${token()}` } })).json();
  assert.deepEqual(await access(), { success: true, allowed: true });
  email = 'other-admin@example.test';
  assert.equal((await post({ key: KEY })).status, 403);
  assert.deepEqual(await access(), { success: true, allowed: false });
  email = 'owner@example.test';
  const saved = process.env.STRIPE_KEY_OWNER_EMAIL;
  delete process.env.STRIPE_KEY_OWNER_EMAIL; // not set: nobody
  try { assert.equal((await post({ key: KEY })).status, 403); assert.equal((await access()).allowed, false); }
  finally { process.env.STRIPE_KEY_OWNER_EMAIL = saved; }
  assert.equal(stored, null); assert.equal(checks.length, 0);
});

test('a wrong value changes nothing and is not repeated in the answer', async () => {
  for (const key of ['', 'pk_test_FakeKeyForTests0123456789', 'whsec_FakeKeyForTests0123', 'sk_test_your key', { $ne: '' }, undefined]) {
    const r = await post({ key });
    assert.equal(r.status, 400);
    if (typeof key === 'string' && key) assert.ok(!r.text.includes(key));
  }
  assert.equal(checks.length, 0);
  for (const [v, status] of [['refused', 400], ['unreachable', 502]]) {
    verdict = v;
    const r = await post({ key: KEY });
    assert.equal(r.status, status); assert.ok(!r.text.includes(KEY));
  }
  assert.equal(stored, null);
  assert.equal(inUse(), 'Bearer sk_test_fromenvironment');
});

test('saving a key does not open public booking', async () => {
  await post({ key: KEY });
  assert.equal(liveBookingsEnabled(), false);
});
