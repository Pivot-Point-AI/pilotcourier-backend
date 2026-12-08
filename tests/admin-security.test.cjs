const {test, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
process.env.JWT_SECRET = 'test-only-jwt-secret-not-used-anywhere-else-0123456789';
process.env.VERCEL = '1';
require('../dist/utils/logger').default.silent = true;
const jwt = require('jsonwebtoken');
const User = require('../dist/models/User').default;
const AdminAudit = require('../dist/models/AdminAudit').default;
const totp = require('../dist/utils/totp');
const mw = require('../dist/middleware/auth.middleware');
const adminAuth = require('../dist/controllers/admin-auth.controller');
const authController = require('../dist/controllers/auth.controller');

const originals = [];
function stub(object, key, fn) { originals.push([object, key, object[key]]); object[key] = fn; }
afterEach(() => {
  while (originals.length) { const [o, k, v] = originals.pop(); o[k] = v; }
  delete process.env.ADMIN_REQUIRE_2FA;
  delete process.env.ADMIN_LOGIN_ONLY_VIA_ADMIN_SITE;
});

const SECRET = process.env.JWT_SECRET;
const adminId = '507f1f77bcf86cd799439011';
const response = () => { const r = {}; r.status = (n) => { r.code = n; return r; }; r.json = (v) => { r.data = v; return r; }; r.on = (ev, fn) => { r.handlers = { ...(r.handlers || {}), [ev]: fn }; }; return r; };
async function call(fn, req) { const res = response(); let error; await fn({ body: {}, headers: {}, params: {}, ...req }, res, (e) => { error = e; }); if (error) throw error; return res; }
const chain = (value) => ({ select: () => ({ lean: async () => value, then: (ok, bad) => Promise.resolve(value).then(ok, bad) }), lean: async () => value, then: (ok, bad) => Promise.resolve(value).then(ok, bad) });
const asyncSelect = (value) => ({ select: async () => value });

// ── The authenticator maths ───────────────────────────────────────────────────

test('authenticator codes match the RFC 6238 test vectors', () => {
  const secret = totp.base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(totp.totpCode(secret, Math.floor(59 / 30)), '287082');
  assert.equal(totp.totpCode(secret, Math.floor(1111111109 / 30)), '081804');
  assert.equal(totp.totpCode(secret, Math.floor(1234567890 / 30)), '005924');
});

test('a code is accepted one step either side, and nothing else', () => {
  const secret = totp.generateTotpSecret();
  const now = Date.UTC(2026, 11, 9, 12, 0, 0);
  const step = totp.totpStep(now);
  assert.equal(totp.verifyTotp(secret, totp.totpCode(secret, step), now), step);
  assert.equal(totp.verifyTotp(secret, totp.totpCode(secret, step - 1), now), step - 1);
  assert.equal(totp.verifyTotp(secret, totp.totpCode(secret, step + 1), now), step + 1);
  assert.equal(totp.verifyTotp(secret, totp.totpCode(secret, step - 3), now), null);
  assert.equal(totp.verifyTotp(secret, '12345', now), null);
  assert.equal(totp.verifyTotp(secret, 'abcdef', now), null);
  assert.equal(totp.verifyTotp(secret, '', now), null);
});

test('the authenticator secret is stored encrypted and round-trips', () => {
  const secret = totp.generateTotpSecret();
  const stored = totp.encryptSecret(secret);
  assert.ok(!stored.includes(secret));
  assert.equal(totp.decryptSecret(stored), secret);
  assert.notEqual(totp.encryptSecret(secret), stored, 'a new random IV each time');
  const tampered = stored.replace(/.$/, c => (c === 'A' ? 'B' : 'A'));
  assert.throws(() => totp.decryptSecret(tampered));
});

// ── Tokens ────────────────────────────────────────────────────────────────────

test('a step token (code or setup) is never accepted as a login', async () => {
  for (const purpose of ['2fa', 'mfa-setup']) {
    const token = jwt.sign({ userId: adminId, role: 'admin', purpose }, SECRET, { expiresIn: '5m' });
    const res = await call(mw.authenticate, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.code, 401, purpose);
  }
  const full = jwt.sign({ userId: adminId, role: 'admin' }, SECRET, { expiresIn: '5m' });
  const req = { headers: { authorization: `Bearer ${full}` } };
  let next = false;
  await mw.authenticate(req, response(), () => { next = true; });
  assert.ok(next && req.user.userId === adminId);
});

test('admin routes check the account every time, not just the token', async () => {
  const token = (extra = {}) => ({ userId: adminId, role: 'admin', ...extra });
  const run = async (user, lookup) => {
    stub(User, 'findById', () => chain(lookup));
    const res = response(); let next = false;
    await mw.requireAdmin({ user }, res, () => { next = true; });
    return { next, code: res.code, data: res.data };
  };
  assert.equal((await run(token(), { role: 'admin', isActive: true })).next, true);
  assert.equal((await run(token(), { role: 'customer', isActive: true })).code, 403, 'demoted since the token was made');
  assert.equal((await run(token(), { role: 'admin', isActive: false })).code, 403, 'deactivated since the token was made');
  assert.equal((await run(token(), null)).code, 403, 'deleted account');
  assert.equal((await run({ userId: adminId, role: 'customer' }, { role: 'admin', isActive: true })).code, 403, 'a customer token');
  assert.equal((await run(undefined, { role: 'admin', isActive: true })).code, 403);
});

test('when 2FA is required, an admin token without the code step is refused', async () => {
  process.env.ADMIN_REQUIRE_2FA = 'true';
  stub(User, 'findById', () => chain({ role: 'admin', isActive: true }));
  const refused = response(); let next = false;
  await mw.requireAdmin({ user: { userId: adminId, role: 'admin', mfa: false } }, refused, () => { next = true; });
  assert.equal(refused.code, 403);
  assert.equal(refused.data.code, 'MFA_REQUIRED');
  assert.equal(next, false);
  await mw.requireAdmin({ user: { userId: adminId, role: 'admin', mfa: true } }, response(), () => { next = true; });
  assert.equal(next, true);
});

// ── Admin sign-in ─────────────────────────────────────────────────────────────

const account = (extra = {}) => ({ _id: adminId, role: 'admin', isActive: true, firstName: 'A', lastName: 'B', email: 'a@example.com', totpEnabled: false, comparePassword: async (p) => p === 'right-password-123', ...extra });
const loginBody = (password = 'right-password-123') => ({ email: 'a@example.com', password });

test('admin sign-in: wrong password and customer accounts get the same answer', async () => {
  stub(User, 'findOne', () => asyncSelect(account()));
  assert.equal((await call(adminAuth.adminLogin, { body: loginBody('nope-nope-nope') })).code, 401);
  stub(User, 'findOne', () => asyncSelect(account({ role: 'customer' })));
  const customer = await call(adminAuth.adminLogin, { body: loginBody() });
  assert.equal(customer.code, 401);
  assert.equal(customer.data.message, 'Invalid email or password.');
  stub(User, 'findOne', () => asyncSelect(null));
  assert.equal((await call(adminAuth.adminLogin, { body: loginBody() })).code, 401);
  stub(User, 'findOne', () => asyncSelect(account({ isActive: false })));
  assert.equal((await call(adminAuth.adminLogin, { body: loginBody() })).code, 403);
  assert.equal((await call(adminAuth.adminLogin, { body: { email: { $ne: '' }, password: 'x' } })).code, 400, 'object inputs are refused');
});

test('admin sign-in without 2FA gives an 8-hour token marked as not code-checked', async () => {
  stub(User, 'findOne', () => asyncSelect(account()));
  const res = await call(adminAuth.adminLogin, { body: loginBody() });
  assert.equal(res.code, undefined);
  const decoded = jwt.verify(res.data.token, SECRET);
  assert.equal(decoded.role, 'admin');
  assert.equal(decoded.mfa, false);
  assert.equal(decoded.exp - decoded.iat, 8 * 3600);
});

test('an admin with an authenticator gets a code challenge, not a token', async () => {
  stub(User, 'findOne', () => asyncSelect(account({ totpEnabled: true })));
  const res = await call(adminAuth.adminLogin, { body: loginBody() });
  assert.equal(res.data.requires2fa, true);
  assert.equal(res.data.token, undefined);
  const challenge = jwt.verify(res.data.challengeToken, SECRET);
  assert.equal(challenge.purpose, '2fa');
  assert.equal(challenge.exp - challenge.iat, 300);
});

test('when 2FA is required, an admin with none set up gets a setup token only', async () => {
  process.env.ADMIN_REQUIRE_2FA = 'true';
  stub(User, 'findOne', () => asyncSelect(account()));
  const res = await call(adminAuth.adminLogin, { body: loginBody() });
  assert.equal(res.data.needsSetup, true);
  assert.equal(res.data.token, undefined);
  assert.equal(jwt.verify(res.data.setupToken, SECRET).purpose, 'mfa-setup');
});

test('the code step: right code works once, replay and wrong codes are refused', async () => {
  const secret = totp.generateTotpSecret();
  const stored = totp.encryptSecret(secret);
  const user = account({ totpEnabled: true, totpSecret: stored });
  stub(User, 'findById', () => asyncSelect(user));
  const challengeToken = jwt.sign({ userId: adminId, purpose: '2fa' }, SECRET, { expiresIn: '5m' });
  const good = totp.totpCode(secret, totp.totpStep());

  stub(User, 'updateOne', async () => ({ modifiedCount: 1 }));
  const ok = await call(adminAuth.adminVerifyCode, { body: { challengeToken, code: good } });
  assert.equal(jwt.verify(ok.data.token, SECRET).mfa, true);

  stub(User, 'updateOne', async () => ({ modifiedCount: 0 }));
  const replay = await call(adminAuth.adminVerifyCode, { body: { challengeToken, code: good } });
  assert.equal(replay.code, 401);
  assert.match(replay.data.message, /already used/);

  const wrong = await call(adminAuth.adminVerifyCode, { body: { challengeToken, code: good === '000000' ? '111111' : '000000' } });
  assert.equal(wrong.code, 401);

  const loginToken = jwt.sign({ userId: adminId, role: 'admin' }, SECRET, { expiresIn: '5m' });
  assert.equal((await call(adminAuth.adminVerifyCode, { body: { challengeToken: loginToken, code: good } })).code, 401, 'a login token is not a challenge');
  assert.equal((await call(adminAuth.adminVerifyCode, { body: { challengeToken: 'junk', code: good } })).code, 401);
});

test('setup: start stores an encrypted secret, confirm needs a right code', async () => {
  const setupToken = jwt.sign({ userId: adminId, purpose: 'mfa-setup' }, SECRET, { expiresIn: '15m' });
  const headers = { authorization: `Bearer ${setupToken}` };
  stub(User, 'findById', () => ({ select: async () => account(), then: (ok) => Promise.resolve(account()).then(ok) }));
  let written;
  stub(User, 'updateOne', async (_q, update) => { written = update; return { modifiedCount: 1 }; });
  const started = await call(adminAuth.adminSetupStart, { headers });
  assert.match(started.data.secret, /^[A-Z2-7]{32}$/);
  assert.match(started.data.otpauthUrl, /^otpauth:\/\/totp\//);
  assert.ok(!written.$set.totpSecret.includes(started.data.secret));
  assert.equal(totp.decryptSecret(written.$set.totpSecret), started.data.secret);

  const pending = account({ totpSecret: written.$set.totpSecret });
  stub(User, 'findById', () => asyncSelect(pending));
  stub(User, 'updateOne', async () => ({ modifiedCount: 1 }));
  const bad = await call(adminAuth.adminSetupConfirm, { headers, body: { code: '000000' } });
  assert.ok([401].includes(bad.code) || totp.verifyTotp(started.data.secret, '000000') !== null);
  const good = await call(adminAuth.adminSetupConfirm, { headers, body: { code: totp.totpCode(started.data.secret, totp.totpStep()) } });
  assert.equal(jwt.verify(good.data.token, SECRET).mfa, true);

  const none = await call(adminAuth.adminSetupStart, { headers: {} });
  assert.equal(none.code, 401);
  const customerToken = jwt.sign({ userId: adminId, role: 'customer' }, SECRET, { expiresIn: '5m' });
  assert.equal((await call(adminAuth.adminSetupStart, { headers: { authorization: `Bearer ${customerToken}` } })).code, 401);
});

test('the normal sign-in refuses admins once the admin site is the only door', async () => {
  stub(User, 'findOne', () => asyncSelect(account()));
  process.env.ADMIN_LOGIN_ONLY_VIA_ADMIN_SITE = 'true';
  const refused = await call(authController.login, { body: loginBody() });
  assert.equal(refused.code, 401);
  assert.equal(refused.data.message, 'Invalid email or password.');
  delete process.env.ADMIN_LOGIN_ONLY_VIA_ADMIN_SITE;
  const allowed = await call(authController.login, { body: loginBody() });
  assert.ok(allowed.data.token);
  stub(User, 'findOne', () => asyncSelect(account({ role: 'customer' })));
  process.env.ADMIN_LOGIN_ONLY_VIA_ADMIN_SITE = 'true';
  assert.ok((await call(authController.login, { body: loginBody() })).data.token, 'customers are not affected');
});

test('admin password change needs the current password and a long new one', async () => {
  const user = account({ save: async function () { this.saved = true; } });
  stub(User, 'findById', () => asyncSelect(user));
  const req = (body) => ({ user: { userId: adminId, role: 'admin' }, body });
  assert.equal((await call(adminAuth.adminChangePassword, req({ currentPassword: 'right-password-123', newPassword: 'short1' }))).code, 400);
  assert.equal((await call(adminAuth.adminChangePassword, req({ currentPassword: 'right-password-123', newPassword: 'onlylettersnonumber' }))).code, 400);
  assert.equal((await call(adminAuth.adminChangePassword, req({ currentPassword: 'wrong', newPassword: 'a-long-new-password-1' }))).code, 401);
  assert.equal((await call(adminAuth.adminChangePassword, req({ currentPassword: 'right-password-123', newPassword: 'right-password-123' }))).code, 400);
  const ok = await call(adminAuth.adminChangePassword, req({ currentPassword: 'right-password-123', newPassword: 'a-long-new-password-1' }));
  assert.equal(ok.data.success, true);
  assert.equal(user.password, 'a-long-new-password-1');
  assert.equal(user.saved, true);
});

// ── Audit trail ───────────────────────────────────────────────────────────────

function audited(middleware, { method, user, status, path = '/admin/shipments/507f1f77bcf86cd799439011/refund' }) {
  const rows = [];
  stub(AdminAudit, 'create', async (row) => { rows.push(row); });
  const res = response(); res.statusCode = status;
  middleware({ method, user, baseUrl: '/api', path, ip: '1.2.3.4', headers: { 'user-agent': 'test' } }, res, () => {});
  res.handlers.finish();
  return rows;
}

test('the audit trail records admin changes and refused attempts, not plain reads', () => {
  const admin = { userId: adminId, role: 'admin' };
  const change = audited(mw.auditAdmin, { method: 'POST', user: admin, status: 200 });
  assert.equal(change.length, 1);
  assert.equal(change[0].targetId, '507f1f77bcf86cd799439011');
  assert.equal(change[0].adminId, adminId);
  assert.equal(change[0].status, 200);
  assert.equal(audited(mw.auditAdmin, { method: 'GET', user: admin, status: 200 }).length, 0);
  assert.equal(audited(mw.auditAdmin, { method: 'GET', user: undefined, status: 401 }).length, 1, 'a refused read is recorded');
  assert.equal(audited(mw.auditAdmin, { method: 'POST', user: { userId: 'x', role: 'customer' }, status: 403 }).length, 1);
  // The shared cancel route: only admins' own actions, never a customer's refused cancel.
  assert.equal(audited(mw.auditAdminActions, { method: 'POST', user: admin, status: 200, path: '/shipments/507f1f77bcf86cd799439011/cancel' }).length, 1);
  assert.equal(audited(mw.auditAdminActions, { method: 'POST', user: { userId: 'x', role: 'customer' }, status: 403, path: '/shipments/507f1f77bcf86cd799439011/cancel' }).length, 0);
});

test('a failing audit write never breaks the request', async () => {
  stub(AdminAudit, 'create', () => Promise.reject(new Error('db down')));
  const res = response(); res.statusCode = 200;
  mw.auditAdmin({ method: 'POST', user: { userId: adminId, role: 'admin' }, baseUrl: '', path: '/admin/x', headers: {} }, res, () => {});
  assert.doesNotThrow(() => res.handlers.finish());
  await new Promise(r => setImmediate(r));
});

// ── Wiring ────────────────────────────────────────────────────────────────────

const router = require('../dist/routes/index').default;
const layers = (p, method) => router.stack.filter(l => l.route && l.route.path === p && l.route.methods[method]).flatMap(l => l.route.stack.map(s => s.handle));

test('every admin route needs a login and the admin check', () => {
  const adminRoutes = router.stack.filter(l => l.route && l.route.path.startsWith('/admin/'));
  assert.ok(adminRoutes.length >= 9);
  for (const l of adminRoutes) {
    const handlers = l.route.stack.map(s => s.handle);
    assert.ok(handlers.includes(mw.authenticate), `${l.route.path} authenticate`);
    assert.ok(handlers.includes(mw.requireAdmin), `${l.route.path} requireAdmin`);
  }
  assert.ok(router.stack.some(l => !l.route && l.handle === mw.auditAdmin), 'the audit hook covers /admin');
  assert.ok(layers('/shipments/:id/cancel', 'post').includes(mw.auditAdminActions));
});

test('the code and password steps are rate limited', () => {
  for (const [p, n] of [['/admin-auth/login', 3], ['/admin-auth/verify', 3], ['/admin-auth/2fa/confirm', 3], ['/admin-auth/2fa/start', 2], ['/admin-auth/password', 4]]) {
    assert.ok(layers(p, 'post').length >= n, `${p} has limiters`);
  }
});

test('no database credentials are written in the source code', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'config', 'database.ts'), 'utf8');
  assert.ok(!/mongodb(\+srv)?:\/\/[^\s'"`]*:[^\s'"`]*@/i.test(src), 'no connection string with a password');
  assert.ok(!/MONGODB_URI\s*\|\|/.test(src), 'no fallback value');
});
