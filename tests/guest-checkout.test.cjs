const {test, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
process.env.LIVE_BOOKINGS_ENABLED = 'true';
process.env.JWT_SECRET = 'test-only-jwt-secret-not-used-anywhere-else-0123456789';
process.env.VERCEL = '1';
process.env.SHIPPING_MARKUP_PERCENT = '0';
process.env.SHIPPING_MIN_MARKUP = '0';
process.env.SHIPPING_MIN_MARKUP_DOMESTIC = '0';
process.env.FRONTEND_URL = 'https://example.test';
require('../dist/utils/logger').default.silent = true;
require('../dist/models/BookingCounter').nextBookingReference = async () => 'PC-1001';
const Shipment = require('../dist/models/Shipment').default;
const User = require('../dist/models/User').default;
User.findById = () => ({ select: async () => null });
require('../dist/models/SavedQuote').default.findOneAndUpdate = async () => null;
const carrier = require('../dist/services/netparcel.service').default;
const controller = require('../dist/controllers/shipment.controller');
const payment = require('../dist/services/payment.service');
const payments = require('../dist/controllers/payment.controller');
const guestLib = require('../dist/utils/guest');
const access = require('../dist/utils/shipment-access');
const emailService = require('../dist/services/email.service').default;
emailService.transporter.sendMail = async () => ({});
const maintenance = require('../dist/services/guest-maintenance');
const admin = require('../dist/controllers/admin.controller');
const {getPublicConfig} = require('../dist/controllers/config.controller');
const {authenticate, optionalAuth} = require('../dist/middleware/auth.middleware');
const router = require('../dist/routes').default;

const originals = [];
function stub(object, key, fn) { originals.push([object, key, object[key]]); object[key] = fn; }
const envKeys = ['GUEST_CHECKOUT_ENABLED', 'GUEST_CHECKOUT_TEST_EMAILS'];
afterEach(() => {
  while (originals.length) { const [o, k, v] = originals.pop(); o[k] = v; }
  for (const k of envKeys) delete process.env[k];
});

const id = '507f1f77bcf86cd799439011';
const ownerId = '507f191e810c19729de860ea';
const otherId = '507f191e810c19729de860eb';
const address = {name: 'Test Person', street: 'Test Street', city: 'Toronto', province: 'ON', postalCode: 'M5V3A8', country: 'CA', phone: '4165550100', addressType: 'business'};
const parcel = {weight: 5, weightUnit: 'lbs', length: 10, width: 8, height: 6, dimensionUnit: 'in', description: 'Test', quantity: 1};
const raw = {service_code: '123', service_name: 'Test Ground', total_price: '60.00', currency: 'CAD', transit_days: 2};
const rate = {serviceCode: '123', carrierId: '123', carrierName: 'Test', serviceName: 'Test Ground', totalCharge: 60, currency: 'CAD', transitDays: 2};
const booking = {
  acceptWeightAdjustment: true,
  shipper: address, recipient: {...address, city: 'Vancouver', province: 'BC', postalCode: 'V6B1A1'}, parcels: [parcel], selectedRate: rate,
  shipmentType: 'domestic', packagingType: 'My Packaging', pickupDetails: {method: 'drop_off'},
  guestEmail: 'Guest@Example.com', guestPhone: '4165550100', acceptTerms: true, website: '',
};

function response() {
  const res = {status: 200, headers: {}, data: undefined};
  res.status = function (n) { res.code = n; return res; };
  res.json = function (v) { res.data = v; return res; };
  res.send = res.json;
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.set = res.setHeader;
  return res;
}
async function invoke(fn, {body = {}, params = {id}, user = null, headers = {}, query = {}} = {}) {
  const res = response();
  let error;
  await fn({body, params, user, headers, query}, res, (e) => { error = e; });
  if (error) return {status: error.statusCode || 500, data: {success: false, message: error.message}, headers: res.headers};
  return {status: res.code || 200, data: res.data, headers: res.headers};
}

const token = () => guestLib.newToken();
function guestShipment(t, extra = {}) {
  const s = new Shipment({
    _id: id, shipmentNumber: 'PC-GUEST', shipper: address, recipient: address, parcels: [parcel], selectedRate: rate,
    shipmentType: 'domestic', status: 'pending_payment', isGuest: true, guestEmail: 'guest@example.com',
    guestTokenHash: guestLib.hashToken(t),
    payment: {amount: 60, currency: 'CAD', priceVerified: true, status: 'pending', stripeIntentId: 'pi_guest'}, ...extra,
  });
  return s;
}
function paid(s) { s.status = 'paid'; s.payment.status = 'completed'; s.payment.paidAt = new Date(); return s; }
function owned(extra = {}) {
  return new Shipment({
    _id: id, userId: ownerId, shipmentNumber: 'PC-OWNED', shipper: address, recipient: address, parcels: [parcel], selectedRate: rate,
    shipmentType: 'domestic', status: 'pending_payment', labelBase64: 'TEFCRUw=',
    payment: {amount: 60, currency: 'CAD', priceVerified: true, status: 'pending', stripeIntentId: 'pi_owned'}, ...extra,
  });
}

// ── tiny in-memory implementation of the filters the claim uses ──────────────
function matches(doc, filter) {
  return Object.entries(filter).every(([key, want]) => {
    if (key === '_id') return String(doc._id) === String(want);
    if (key === '$or') return want.some((f) => matches(doc, f));
    const have = key.split('.').reduce((o, k) => (o == null ? o : o[k]), doc);
    if (want && typeof want === 'object' && !(want instanceof Date)) {
      if ('$elemMatch' in want) {
        return (have || []).some((el) => Object.entries(want.$elemMatch).every(([k, v]) =>
          v && typeof v === 'object' && '$gt' in v ? el[k] > v.$gt : el[k] === v));
      }
      if ('$exists' in want) return (have !== undefined) === want.$exists;
      if ('$gt' in want) return have != null && have > want.$gt;
    }
    if (want === null) return have == null;
    return have === want;
  });
}
function fakeStore(initial) {
  // A plain object, like a database row: deleting a field really removes it.
  const plain = {...initial.toObject(), guestTokenHash: initial.guestTokenHash,
    recoveryTokens: (initial.recoveryTokens || []).map((t) => ({hash: t.hash, expiresAt: t.expiresAt}))};
  if (!plain.recoveryTokens.length) delete plain.recoveryTokens;
  if (plain.userId == null) delete plain.userId;
  const store = {doc: plain, claims: 0};
  stub(Shipment, 'findOneAndUpdate', async (filter, update) => {
    if (!matches(store.doc, filter)) return null;
    Object.assign(store.doc, update.$set || {});
    for (const k of Object.keys(update.$unset || {})) delete store.doc[k];
    store.claims += 1;
    return store.doc;
  });
  return store;
}

// ── mode switch and request validation ──────────────────────────────────────
test('guest checkout is off by default: no carrier call, nothing stored', async () => {
  stub(carrier, 'getRates', () => assert.fail('carrier'));
  stub(Shipment, 'create', () => assert.fail('database'));
  const r = await invoke(controller.bookGuestShipment, {body: booking});
  assert.equal(r.status, 403);
  assert.equal(guestLib.guestMode(), 'off');
  process.env.GUEST_CHECKOUT_ENABLED = 'nonsense';
  assert.equal(guestLib.guestMode(), 'off');
});

test('testers mode lets only listed addresses book as guests', async () => {
  process.env.GUEST_CHECKOUT_ENABLED = 'testers';
  process.env.GUEST_CHECKOUT_TEST_EMAILS = ' tester@example.com , Guest@Example.com ';
  stub(carrier, 'getRates', async () => [raw]);
  stub(Shipment, 'create', async (data) => new Shipment({_id: id, ...data}));
  assert.equal((await invoke(controller.bookGuestShipment, {body: {...booking, guestEmail: 'stranger@example.com'}})).status, 403);
  assert.equal((await invoke(controller.bookGuestShipment, {body: booking})).status, 201);
});

for (const [label, change, status] of [
  ['honeypot filled', {website: 'http://spam.example'}, 400],
  ['terms not accepted', {acceptTerms: false}, 400],
  ['weight agreement missing', {acceptWeightAdjustment: undefined}, 400],
  ['weight agreement string', {acceptWeightAdjustment: 'true'}, 400],
  ['terms sent as a string', {acceptTerms: 'true'}, 400],
  ['missing email', {guestEmail: undefined}, 400],
  ['two addresses in one field', {guestEmail: 'a@example.com,b@example.com'}, 400],
  ['address with a space', {guestEmail: 'a b@example.com'}, 400],
]) {
  test(`guest booking rejected: ${label}`, async () => {
    process.env.GUEST_CHECKOUT_ENABLED = 'on';
    stub(carrier, 'getRates', () => assert.fail('carrier'));
    stub(Shipment, 'create', () => assert.fail('database'));
    assert.equal((await invoke(controller.bookGuestShipment, {body: {...booking, ...change}})).status, status);
  });
}

test('oversized guest request is refused before any work', async () => {
  process.env.GUEST_CHECKOUT_ENABLED = 'on';
  stub(carrier, 'getRates', () => assert.fail('carrier'));
  const r = await invoke(controller.bookGuestShipment, {body: booking, headers: {'content-length': String(guestLib.GUEST_BODY_LIMIT_BYTES + 1)}});
  assert.equal(r.status, 413);
});

test('guest booking stores only the token hash, returns the raw token once, and ignores any sign-in', async () => {
  process.env.GUEST_CHECKOUT_ENABLED = 'on';
  let saved;
  stub(carrier, 'getRates', async () => [raw]);
  stub(Shipment, 'create', async (data) => { saved = data; return new Shipment({_id: id, ...data}); });
  const r = await invoke(controller.bookGuestShipment, {body: booking, user: {userId: otherId}});
  assert.equal(r.status, 201);
  assert.match(r.data.guestToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(saved.guestTokenHash, crypto.createHash('sha256').update(r.data.guestToken).digest('hex'));
  assert.equal(saved.userId, undefined);
  assert.equal(saved.isGuest, true);
  assert.equal(saved.guestEmail, 'guest@example.com');
  assert.ok(saved.termsAcceptedAt instanceof Date);
  assert.equal(saved.payment.amount, 60);
  assert.ok(!JSON.stringify(saved).includes(r.data.guestToken), 'raw token must never be stored');
});

test('guest booking with a changed price is refused and creates nothing', async () => {
  process.env.GUEST_CHECKOUT_ENABLED = 'on';
  stub(carrier, 'getRates', async () => [raw]);
  stub(Shipment, 'create', () => assert.fail('database'));
  const r = await invoke(controller.bookGuestShipment, {body: {...booking, selectedRate: {...rate, totalCharge: 0.01}}});
  assert.equal(r.status, 409);
});

test('signed-in booking is unchanged: no guest fields, token never issued', async () => {
  let saved;
  stub(carrier, 'getRates', async () => [raw]);
  stub(Shipment, 'create', async (data) => { saved = data; return new Shipment({_id: id, ...data}); });
  const r = await invoke(controller.bookShipment, {body: booking, user: {userId: ownerId}});
  assert.equal(r.status, 201);
  assert.equal(r.data.guestToken, undefined);
  assert.equal(saved.userId, ownerId);
  assert.equal(saved.isGuest, false);
  assert.equal(saved.guestTokenHash, undefined);
  assert.equal((await invoke(controller.bookShipment, {body: booking, user: null})).status, 401);
});

test('public config exposes only the mode', () => {
  process.env.GUEST_CHECKOUT_ENABLED = 'testers';
  process.env.GUEST_CHECKOUT_TEST_EMAILS = 'secret@example.com';
  const res = response();
  getPublicConfig({}, res);
  assert.equal(res.data.guestCheckout, 'testers');
  assert.equal(res.data.paypalClientId, process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET ? process.env.PAYPAL_CLIENT_ID : null);
  assert.ok(!('paypalClientSecret' in res.data));
  assert.ok(!JSON.stringify(res.data).includes('secret@example.com'));
});

// ── who may pay ─────────────────────────────────────────────────────────────
test('only the right guest token (or the owner) may reach a payable shipment', async () => {
  const t = token();
  const s = guestShipment(t);
  stub(Shipment, 'findOne', async (filter) => (filter.guestTokenHash === guestLib.hashToken(t) && filter.isGuest === true && filter.userId === null ? s : null));
  stub(Shipment, 'findById', async () => s);
  const req = (headers, userId) => ({headers, user: userId ? {userId} : undefined});
  assert.equal(await access.payableShipment(req({'x-guest-token': t}), id), s);
  await assert.rejects(access.payableShipment(req({'x-guest-token': token()}), id), {statusCode: 404});
  await assert.rejects(access.payableShipment(req({}), id), {statusCode: 401});
  await assert.rejects(access.payableShipment(req({'x-guest-token': 'short'}), id), {statusCode: 401});
  await assert.rejects(access.payableShipment(req({}, otherId), id), {statusCode: 403});
  await assert.rejects(access.payableShipment(req({}), 'not-an-id'), {statusCode: 401});
  await assert.rejects(access.payableShipment(req({'x-guest-token': t}), 'not-an-id'), {statusCode: 400});
  // A signed-in stranger who also holds the guest token can still pay (they hold the booking secret).
  assert.equal(await access.payableShipment(req({'x-guest-token': t}, otherId), id), s);
});

test('a guest token never opens a shipment that has an owner', async () => {
  const t = token();
  const s = guestShipment(t);
  s.userId = ownerId;
  stub(Shipment, 'findOne', async (filter) => (filter.userId === null ? null : s));
  await assert.rejects(access.payableShipment({headers: {'x-guest-token': t}}, id), {statusCode: 404});
});

test('Stripe intent marker for a guest stays valid after the shipment is claimed', () => {
  const t = token();
  const s = guestShipment(t);
  const intent = {id: 'pi_guest', metadata: {shipmentId: String(s._id), userId: 'guest'}, status: 'succeeded', currency: 'cad', amount: 6000, amount_received: 6000};
  assert.equal(payment.checkStripeIntent(intent, s).ok, true);
  s.userId = ownerId; // claimed
  assert.equal(payment.checkStripeIntent(intent, s).ok, true);
  assert.equal(payment.checkStripeIntent({...intent, metadata: {...intent.metadata, userId: ownerId}}, s).ok, false);
  const normal = owned();
  assert.equal(payment.checkStripeIntent({...intent, id: 'pi_owned', metadata: {shipmentId: String(normal._id), userId: 'guest'}}, normal).ok, false);
});

test('payment confirmation gives a guest a receipt and no label; the owner still gets the label', async () => {
  const t = token();
  const g = paid(guestShipment(t));
  g.labelBase64 = 'U0VDUkVU';
  g.trackingNumber = 'TRK123';
  stub(Shipment, 'findOne', async () => g);
  stub(payment.stripe.paymentIntents, 'retrieve', async () => ({id: 'pi_guest', metadata: {shipmentId: id, userId: 'guest'}, status: 'succeeded', currency: 'cad', amount: 6000, amount_received: 6000}));
  stub(payment, 'settlePayment', async (s) => s);
  const guestResult = await invoke(controller.confirmPayment, {body: {method: 'stripe', transactionId: 'pi_guest'}, headers: {'x-guest-token': t}});
  assert.equal(guestResult.status, 200);
  assert.equal(guestResult.data.claimRequired, true);
  assert.equal(guestResult.data.shipment.trackingNumber, 'TRK123');
  assert.equal(guestResult.data.shipment.labelBase64, undefined);
  assert.equal(guestResult.data.shipment.labelUrl, undefined);
  assert.ok(!JSON.stringify(guestResult.data).includes('U0VDUkVU'));

  const o = paid(owned());
  o.payment.stripeIntentId = 'pi_owned';
  stub(Shipment, 'findById', async () => o);
  stub(payment.stripe.paymentIntents, 'retrieve', async () => ({id: 'pi_owned', metadata: {shipmentId: id, userId: ownerId}, status: 'succeeded', currency: 'cad', amount: 6000, amount_received: 6000}));
  const ownerResult = await invoke(controller.confirmPayment, {body: {method: 'stripe', transactionId: 'pi_owned'}, user: {userId: ownerId}});
  assert.equal(ownerResult.status, 200);
  assert.equal(ownerResult.data.claimRequired, undefined);
  assert.match(ownerResult.data.shipment.labelBase64, /^data:application\/pdf;base64,/);
});

test('payment confirmation without any credential never reaches Stripe', async () => {
  stub(payment.stripe.paymentIntents, 'retrieve', () => assert.fail('Stripe'));
  assert.equal((await invoke(controller.confirmPayment, {body: {method: 'stripe', transactionId: 'pi_guest'}})).status, 401);
  assert.equal((await invoke(payments.createStripeIntent, {body: {shipmentId: id}})).status, 401);
});

// ── the single documents gate ───────────────────────────────────────────────
test('assertDocumentAccess needs sign-in, ownership and a completed payment', () => {
  const unpaid = owned();
  const done = paid(owned());
  const nobody = paid(owned()); nobody.userId = undefined;
  assert.throws(() => access.assertDocumentAccess(done, undefined), {statusCode: 401});
  assert.throws(() => access.assertDocumentAccess(done, ''), {statusCode: 401});
  assert.throws(() => access.assertDocumentAccess(done, otherId), {statusCode: 403});
  assert.throws(() => access.assertDocumentAccess(nobody, ownerId), {statusCode: 403});
  assert.throws(() => access.assertDocumentAccess(unpaid, ownerId), {statusCode: 409});
  assert.doesNotThrow(() => access.assertDocumentAccess(done, ownerId));
});

test('label and documents are blocked for guests, strangers and unpaid shipments, and open for the paid owner', async () => {
  const withDocs = (s) => { s.documents = [{name: 'customs_invoice', base64: 'RE9D'}]; return s; };
  const serve = (s) => stub(Shipment, 'findById', (...args) => {
    const p = Promise.resolve(s);
    p.select = async () => s;
    return p;
  });

  // unclaimed paid guest shipment: nobody can read it, not even with the guest token header
  const t = token();
  const unclaimed = withDocs(paid(guestShipment(t)));
  unclaimed.labelBase64 = 'U0VDUkVU';
  serve(unclaimed);
  for (const fn of [controller.downloadLabel, controller.downloadDocuments]) {
    assert.equal((await invoke(fn, {headers: {'x-guest-token': t}})).status, 401);
    assert.equal((await invoke(fn, {user: {userId: otherId}, headers: {'x-guest-token': t}})).status, 403);
  }

  // owned but unpaid
  const unpaidOwned = withDocs(owned());
  serve(unpaidOwned);
  for (const fn of [controller.downloadLabel, controller.downloadDocuments]) {
    assert.equal((await invoke(fn, {user: {userId: ownerId}})).status, 409);
  }

  // owned, paid: wrong user refused, owner served
  const ready = withDocs(paid(owned()));
  serve(ready);
  for (const fn of [controller.downloadLabel, controller.downloadDocuments]) {
    assert.equal((await invoke(fn, {user: {userId: otherId}})).status, 403);
    assert.equal((await invoke(fn, {user: {userId: ownerId}})).status, 200);
  }
  const docs = await invoke(controller.downloadDocuments, {user: {userId: ownerId}});
  assert.equal(docs.data.documents[0].document, 'data:application/pdf;base64,RE9D');
});

test('every route that releases a document requires sign-in, and payment routes accept guests', () => {
  const route = (path, method) => {
    const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    assert.ok(layer, `${method} ${path} is registered`);
    return layer.route.stack.map((s) => s.handle);
  };
  for (const path of ['/shipments/:id/label', '/shipments/:id/documents', '/shipments/:id/invoice']) {
    assert.ok(route(path, 'get').includes(authenticate), `${path} requires authenticate`);
  }
  assert.ok(route('/shipments/:id/claim', 'post').includes(authenticate));
  assert.ok(route('/shipments/:id/confirm-payment', 'post').includes(optionalAuth));
  assert.ok(route('/payments/stripe/intent', 'post').includes(optionalAuth));
  assert.ok(!route('/shipments/guest/book', 'post').includes(authenticate));
  assert.ok(route('/shipments/guest/book', 'post').length >= 2, 'guest booking has a rate limiter in front');
  for (const path of ['/payments/paypal/order', '/payments/paypal/capture']) {
    assert.ok(route(path, 'post').includes(optionalAuth));
    assert.ok(route(path, 'post').length >= 3, 'PayPal payment attempts are rate limited');
  }
  assert.ok(route('/admin/shipments/unclaimed', 'get').length >= 3);
});

test('hash and token fields are excluded from normal reads', () => {
  for (const field of ['guestTokenHash', 'recoveryTokens', 'documents']) {
    assert.equal(Shipment.schema.path(field).options.select, false, `${field} must be select:false`);
  }
});

// ── claiming ────────────────────────────────────────────────────────────────
function claimEnv(s) {
  const store = fakeStore(s);
  stub(Shipment, 'findById', (...args) => { const p = Promise.resolve(store.doc); p.select = async () => store.doc; return p; });
  stub(User, 'findById', () => ({select: async () => ({email: 'owner@example.com'})}));
  const sent = [];
  stub(emailService, 'sendLabelDelivery', async (to) => { sent.push(['label', to]); });
  stub(emailService, 'sendClaimNotice', async (to) => { sent.push(['notice', to]); });
  return {store, sent};
}

test('two simultaneous claims: exactly one wins, the loser learns nothing', async () => {
  const t = token();
  const {store, sent} = claimEnv(paid(guestShipment(t)));
  const claim = (userId) => invoke(controller.claimShipment, {user: {userId}, headers: {'x-guest-token': t}});
  const [a, b] = await Promise.all([claim(ownerId), claim(otherId)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 404]);
  assert.equal(store.claims, 1);
  assert.equal(String(store.doc.userId), a.status === 200 ? ownerId : otherId);
  assert.equal(store.doc.guestTokenHash, undefined, 'the token is destroyed by the claim');
  assert.equal(store.doc.recoveryTokens, undefined);
  assert.equal((await claim(otherId)).status, 404, 'a replay after the claim fails');
  assert.ok(sent.some(([kind, to]) => kind === 'label' && to === 'owner@example.com'));
  assert.ok(sent.some(([kind, to]) => kind === 'notice' && to === 'guest@example.com'), 'the booking email is told');
});

test('claim needs sign-in, a valid proof and a completed payment', async () => {
  const t = token();
  claimEnv(guestShipment(t)); // unpaid
  assert.equal((await invoke(controller.claimShipment, {user: null, headers: {'x-guest-token': t}})).status, 401);
  assert.equal((await invoke(controller.claimShipment, {user: {userId: ownerId}, headers: {'x-guest-token': t}})).status, 404, 'unpaid');
  assert.equal((await invoke(controller.claimShipment, {user: {userId: ownerId}})).status, 404, 'no proof');
  assert.equal((await invoke(controller.claimShipment, {user: {userId: ownerId}, headers: {'x-guest-token': token()}})).status, 404, 'wrong token');
  assert.equal((await invoke(controller.claimShipment, {user: {userId: ownerId}, params: {id: 'bad'}, headers: {'x-guest-token': t}})).status, 400);
});

test('a recovery token claims once, expires, and a guest token is not confused with it', async () => {
  const t = token();
  const recovery = token();
  const s = paid(guestShipment(t));
  s.recoveryTokens = [{hash: guestLib.hashToken(recovery), expiresAt: new Date(Date.now() + 86_400_000)}];
  const {store} = claimEnv(s);
  assert.equal((await invoke(controller.claimShipment, {user: {userId: ownerId}, headers: {'x-recovery-token': t}})).status, 404, 'guest token in the recovery header');
  assert.equal((await invoke(controller.claimShipment, {user: {userId: ownerId}, headers: {'x-recovery-token': recovery}})).status, 200);
  assert.equal(String(store.doc.userId), ownerId);

  const expired = paid(guestShipment(t));
  expired.recoveryTokens = [{hash: guestLib.hashToken(recovery), expiresAt: new Date(Date.now() - 1000)}];
  claimEnv(expired);
  assert.equal((await invoke(controller.claimShipment, {user: {userId: ownerId}, headers: {'x-recovery-token': recovery}})).status, 404);
});

test('a recovery token cannot pay or read anything', async () => {
  const recovery = token();
  const s = paid(guestShipment(token()));
  s.recoveryTokens = [{hash: guestLib.hashToken(recovery), expiresAt: new Date(Date.now() + 86_400_000)}];
  stub(Shipment, 'findOne', async (filter) => (filter.guestTokenHash === s.guestTokenHash ? s : null));
  await assert.rejects(access.payableShipment({headers: {'x-recovery-token': recovery}}, id), {statusCode: 401});
  await assert.rejects(access.payableShipment({headers: {'x-guest-token': recovery}}, id), {statusCode: 404});
});

test('issuing recovery tokens stores hashes only and keeps the newest few', async () => {
  let update;
  stub(Shipment, 'updateOne', async (filter, u) => { update = {filter, u}; return {modifiedCount: 1}; });
  const raw = await payment.issueRecoveryToken(id);
  assert.match(raw, /^[A-Za-z0-9_-]{43}$/);
  const pushed = update.u.$push.recoveryTokens;
  assert.equal(pushed.$each[0].hash, guestLib.hashToken(raw));
  assert.ok(!JSON.stringify(update).includes(raw));
  assert.equal(pushed.$slice, -guestLib.MAX_RECOVERY_TOKENS);
  assert.equal(update.filter.isGuest, true);
  assert.equal(update.filter.userId, null);
  const days = (pushed.$each[0].expiresAt - Date.now()) / 86_400_000;
  assert.ok(days > 29.9 && days <= 30);
  assert.ok(guestLib.recoveryUrl(id, raw).endsWith(`#t=${raw}`), 'the token travels in the URL fragment, never the query');
});

// ── emails ──────────────────────────────────────────────────────────────────
test('the guest receipt and reminder carry no label and no attachments', async () => {
  const sent = [];
  stub(emailService, 'send', async (options) => { sent.push(options); });
  const s = paid(guestShipment(token()));
  s.labelBase64 = 'U0VDUkVU';
  s.trackingNumber = 'TRK123';
  await emailService.sendGuestReceipt('guest@example.com', s, 'https://example.test/booking/claim?s=1#t=abc');
  await emailService.sendGuestReminder('guest@example.com', s, 'https://example.test/booking/claim?s=1#t=abc');
  assert.equal(sent.length, 2);
  for (const mail of sent) {
    assert.equal(mail.attachments, undefined);
    assert.ok(!mail.html.includes('U0VDUkVU'));
    assert.ok(mail.html.includes('#t=abc'));
  }
});

test('the label email attaches the label and every stored document', async () => {
  let mail;
  stub(emailService, 'send', async (options) => { mail = options; });
  const s = paid(owned());
  s.documents = [{name: 'customs_invoice', base64: 'RE9D'}];
  await emailService.sendLabelDelivery('owner@example.com', s);
  assert.equal(mail.attachments.length, 2);
  assert.equal(mail.attachments[0].content, 'TEFCRUw=');
});

// ── maintenance ─────────────────────────────────────────────────────────────
test('the cleanup job can only delete unpaid, ownerless guest bookings without a carrier order, and closes open card payments first', async () => {
  const finds = [];
  const stale = [{_id: 'a'}, {_id: 'b', payment: {stripeIntentId: 'pi_open'}}, {_id: 'c', payment: {stripeIntentId: 'pi_paid'}}];
  stub(Shipment, 'find', (filter) => { finds.push(filter); const q = {select: () => q, limit: async () => stale}; return q; });
  const deletes = [];
  stub(Shipment, 'deleteOne', async (filter) => { deletes.push(filter); return {deletedCount: 1}; });
  stub(payment.stripe.paymentIntents, 'retrieve', async (intent) => ({id: intent, status: intent === 'pi_paid' ? 'succeeded' : 'requires_payment_method'}));
  let cancelled = [];
  stub(payment.stripe.paymentIntents, 'cancel', async (intent) => { cancelled.push(intent); return {}; });
  const removed = await maintenance.purgeUnpaidGuestBookings(Date.now());
  assert.equal(removed, 2, 'the booking whose card payment already succeeded is kept');
  assert.deepEqual(cancelled, ['pi_open']);
  assert.deepEqual(deletes.map((f) => f._id), ['a', 'b']);
  for (const f of [...finds, ...deletes]) {
    assert.equal(f.isGuest, true);
    assert.equal(f.userId, null);
    assert.equal(f['payment.status'], 'pending');
    assert.equal(f.status, 'pending_payment');
    assert.deepEqual(f.netparcelOrderId, {$exists: false});
  }
  const [noAttempt, abandoned] = finds[0].$or;
  assert.ok(noAttempt['payment.stripeIntentId'], 'bookings with a payment attempt get the longer grace period');
  assert.ok(Math.abs((Date.now() - noAttempt.createdAt.$lt.getTime()) / 3_600_000 - 48) < 0.1);
  assert.ok(Math.abs((Date.now() - abandoned.createdAt.$lt.getTime()) / 3_600_000 - 168) < 0.1);
});

test('reminders go out at 1h, 24h and 7d, once each, even with two servers racing', async () => {
  const hours = (n) => new Date(Date.now() - n * 3_600_000);
  const make = (paidHoursAgo, sent) => {
    const s = paid(guestShipment(token()));
    s.payment.paidAt = hours(paidHoursAgo);
    s.guestRemindersSent = sent;
    return s;
  };
  const due = make(2, 0), tooSoon = make(0.5, 0), second = make(25, 1), waiting = make(10, 1), third = make(400, 2), finished = make(900, 3);
  const candidates = [due, tooSoon, second, waiting, third, finished];
  const claimed = new Set();
  stub(Shipment, 'find', () => ({limit: async () => candidates}));
  stub(Shipment, 'updateOne', async (filter) => {
    const key = `${filter._id}:${filter.guestRemindersSent}`;
    if (claimed.has(key)) return {modifiedCount: 0};
    claimed.add(key);
    return {modifiedCount: 1};
  });
  stub(payment, 'issueRecoveryToken', async () => 'T'.repeat(43));
  const mails = [];
  stub(emailService, 'sendGuestReminder', async (to, shipment, url) => { mails.push(url); });
  // `_id` is shared by the fixtures, so give each its own to tell them apart
  candidates.forEach((c, i) => { c._id = `507f1f77bcf86cd7994390${10 + i}`; });
  const count = await maintenance.sendGuestReminders(Date.now());
  assert.equal(count, 3, 'first (2h), second (25h) and third (400h) reminders; never a fourth');
  assert.equal(await maintenance.sendGuestReminders(Date.now()), 0, 'a second run (another server) sends nothing');
  assert.ok(mails.every((u) => u.includes('#t=')));
});

// ── admin ───────────────────────────────────────────────────────────────────
test('staff can release a label only for a paid, unclaimed guest booking, and only to the booking email', async () => {
  const sent = [];
  stub(emailService, 'sendLabelDelivery', async (to) => { sent.push(to); });
  stub(Shipment, 'updateOne', async () => ({modifiedCount: 1}));
  const serve = (s) => stub(Shipment, 'findById', () => { const p = Promise.resolve(s); p.select = async () => s; return p; });

  const unpaid = guestShipment(token());
  serve(unpaid);
  assert.equal((await invoke(admin.releaseGuestLabel, {user: {userId: 'admin1'}})).status, 409);

  const claimed = paid(guestShipment(token())); claimed.userId = ownerId;
  serve(claimed);
  assert.equal((await invoke(admin.releaseGuestLabel, {user: {userId: 'admin1'}})).status, 404);

  const normal = paid(owned());
  serve(normal);
  assert.equal((await invoke(admin.releaseGuestLabel, {user: {userId: 'admin1'}})).status, 404, 'not a guest shipment');

  const ok = paid(guestShipment(token()));
  serve(ok);
  assert.equal((await invoke(admin.releaseGuestLabel, {user: {userId: 'admin1'}})).status, 200);
  assert.deepEqual(sent, ['guest@example.com']);
  assert.equal((await invoke(admin.releaseGuestLabel, {user: {userId: 'admin1'}, params: {id: 'bad'}})).status, 400);
});

test('staff may cancel an unclaimed guest shipment, other users may not', async () => {
  stub(payment.stripe.paymentIntents, 'retrieve', async () => ({id: 'pi_guest', status: 'canceled'}));
  const s = guestShipment(token());
  s.createdAt = new Date();
  let saved = false;
  stub(s, 'save', async () => { saved = true; return s; });
  stub(Shipment, 'findById', async () => s);
  assert.equal((await invoke(controller.cancelShipment, {user: {userId: otherId, role: 'user'}, body: {reason: 'x'}})).status, 403);
  assert.equal(saved, false);
  assert.equal((await invoke(controller.cancelShipment, {user: {userId: 'admin1', role: 'admin'}, body: {reason: 'x'}})).status, 200);
  assert.equal(s.status, 'cancelled');
  assert.ok(saved);
});

// ── carrier payload ─────────────────────────────────────────────────────────
test('a blank company is sent to the carrier as the person name, never null (carrier rejects it after payment)', async () => {
  let sent;
  stub(carrier, 'createShipment', async (payload) => { sent = payload; return {order_id: 1, master_tracking_num: 'T1', documents: []}; });
  const s = owned();
  s.shipper.company = '';
  s.recipient.company = undefined;
  assert.equal(await controller.generateLabelForShipment(s), true);
  assert.equal(sent.ship.origin.company_name, 'Test Person');
  assert.equal(sent.ship.destination.company_name, 'Test Person');
  const named = owned();
  named.shipper.company = '  Acme Ltd ';
  named.recipient.company = 'Globex';
  await controller.generateLabelForShipment(named);
  assert.equal(sent.ship.origin.company_name, 'Acme Ltd');
  assert.equal(sent.ship.destination.company_name, 'Globex');
});

// ── international bookings ──────────────────────────────────────────────────
const {normalizeHsCode} = require('../dist/utils/hs-code');
const intlBody = (hsCode) => ({
  ...booking, shipmentType: 'international',
  customsInvoice: {currency: 'CAD', products: [{quantity: 2, description: 'Printed books', hsCode, madeIn: 'CA', unitPrice: 20, totalPrice: 40}]},
});

test('HS codes are tidied only when unambiguous, otherwise refused', () => {
  for (const [input, expected] of [
    ['4901.99', '4901.99'], ['490199', '4901.99'], ['4901 99', '4901.99'], ['4901.99.00', '4901.99.00'],
    ['49019900', '4901.99.00'], ['4901.99.0000', '4901.99.0000'], [' 4901-99 ', '4901.99'],
    ['49', null], ['4901', null], ['abcd.ef', null], ['', null], [undefined, null], ['4901.99; DROP', null], ['4901.9', null],
  ]) assert.equal(normalizeHsCode(input), expected, `normalizeHsCode(${JSON.stringify(input)})`);
});

test('an international booking with an unusable HS code is refused before payment, and a tidy-able one is stored tidied', async () => {
  let saved;
  stub(carrier, 'getRates', async () => [raw]);
  stub(Shipment, 'create', async (data) => { saved = data; return new Shipment({_id: id, ...data}); });
  const bad = await invoke(controller.bookShipment, {body: intlBody('49'), user: {userId: ownerId}});
  assert.equal(bad.status, 400);
  assert.match(bad.data.message, /HS code/);
  assert.equal(saved, undefined, 'nothing is created, so nobody can pay for it');
  const ok = await invoke(controller.bookShipment, {body: intlBody('490199'), user: {userId: ownerId}});
  assert.equal(ok.status, 201);
  assert.equal(saved.customsInvoice.products[0].hsCode, '4901.99');
});

test('the carrier request for an international order carries bill_to and an item weight, which the carrier requires', async () => {
  let sent;
  stub(carrier, 'createShipment', async (payload) => { sent = payload; return {order_id: 7, master_tracking_num: 'T7', documents: []}; });
  const s = owned();
  s.shipmentType = 'international';
  s.parcels = [{...parcel, weight: 3, weightUnit: 'kg', quantity: 1}];
  s.customsInvoice = {currency: 'CAD', reasonForExport: 'Sale', products: [
    {quantity: 1, description: 'A', hsCode: '4901.99', madeIn: 'CA', unitPrice: 5, totalPrice: 5},
    {quantity: 1, description: 'B', hsCode: '4901.99', madeIn: 'CA', unitPrice: 5, totalPrice: 5},
  ]};
  assert.equal(await controller.generateLabelForShipment(s), true);
  const invoice = sent.ship.customs_invoice;
  assert.equal(invoice.bill_to, 'Consignee');
  assert.deepEqual(invoice.items.map((i) => [i.weight, i.weightUnit]), [[1.5, 'kgs'], [1.5, 'kgs']]);
  s.parcels = [{...parcel, weight: 0.001, weightUnit: 'lbs', quantity: 1}];
  await controller.generateLabelForShipment(s);
  assert.deepEqual(sent.ship.customs_invoice.items.map((i) => [i.weight, i.weightUnit]), [[0.01, 'lbs'], [0.01, 'lbs']], 'never zero, unit follows the parcel');
});

test('a missing second address line is sent as an empty string, not null (null prints as the word "null" on the customs invoice)', async () => {
  let sent;
  stub(carrier, 'createShipment', async (payload) => { sent = payload; return {order_id: 8, master_tracking_num: 'T8', documents: []}; });
  const s = owned();
  s.shipper.street2 = undefined;
  s.recipient.street2 = ' Suite 5 ';
  await controller.generateLabelForShipment(s);
  assert.equal(sent.ship.origin.address2, '');
  assert.equal(sent.ship.destination.address2, 'Suite 5');
});

// ── who receives the label email ────────────────────────────────────────────
test('a signed-in customer gets the label email at their account address, never at the recipient', async () => {
  const s = owned();
  s.recipient.email = 'recipient@example.com';
  s.guestEmail = undefined;
  const claimed = Object.assign(s, {labelBase64: 'TEFCRUw=', documents: [{name: 'customs_invoice', base64: 'RE9D'}]});
  stub(Shipment, 'findOneAndUpdate', async () => claimed);
  stub(claimed, 'save', async () => claimed);
  stub(carrier, 'createShipment', async () => ({order_id: 5, master_tracking_num: 'T5', documents: []}));
  stub(User, 'findById', () => ({select: async () => ({email: 'owner@example.com'})}));
  const sent = [];
  stub(emailService, 'sendBookingConfirmation', async (to) => { sent.push(to); });
  await payment.settlePayment(claimed, 'stripe', 'pi_owned');
  assert.deepEqual(sent, ['owner@example.com']);
});

test('the confirmation email attaches the label and every stored document', async () => {
  let mail;
  stub(emailService, 'send', async (options) => { mail = options; });
  const s = paid(owned());
  s.documents = [{name: 'customs_invoice', base64: 'RE9D'}];
  await emailService.sendBookingConfirmation('owner@example.com', s);
  assert.equal(mail.to, 'owner@example.com');
  assert.deepEqual(mail.attachments.map((a) => a.content), ['TEFCRUw=', 'RE9D']);
});

test('PayPal accepts only the correct guest token and never releases guest labels',async()=>{
 const axios=require('axios');const t=token();const s=guestShipment(t);s.payment.paypalOrderId='PPGUEST';
 stub(Shipment,'findOne',async filter=>filter.guestTokenHash===guestLib.hashToken(t)?s:null);
 stub(axios,'post',async url=>{assert.ok(url.endsWith('/token'));return{data:{access_token:'test'}}});
 stub(axios,'get',async()=>({data:{id:'PPGUEST',status:'COMPLETED',purchase_units:[{reference_id:s.shipmentNumber,custom_id:id,amount:{currency_code:'CAD',value:'60.00'},payments:{captures:[{status:'COMPLETED',amount:{currency_code:'CAD',value:'60.00'}}]}}]}}));
 stub(payment,'settlePayment',async()=>{s.labelBase64='SECRET';return paid(s)});
 assert.equal((await invoke(payments.capturePayPalOrder,{body:{shipmentId:id,orderId:'PPGUEST'}})).status,401);
 assert.equal((await invoke(payments.capturePayPalOrder,{body:{shipmentId:id,orderId:'PPGUEST'},headers:{'x-guest-token':token()}})).status,404);
 const r=await invoke(payments.capturePayPalOrder,{body:{shipmentId:id,orderId:'PPGUEST'},headers:{'x-guest-token':t}});
 assert.equal(r.status,200);assert.equal(r.data.claimRequired,true);assert.equal(r.data.shipment.labelBase64,undefined);assert.ok(!JSON.stringify(r.data).includes('SECRET'));
});

test('lost PayPal capture response resumes confirmation without creating a second payment',async()=>{
 const axios=require('axios');const t=token();const s=paid(guestShipment(t));s.payment.method='paypal';s.payment.paypalOrderId='PPCOMPLETED';
 stub(Shipment,'findOne',async()=>s);stub(axios,'post',()=>assert.fail('network'));stub(axios,'get',()=>assert.fail('network'));
 const r=await invoke(payments.createPayPalOrder,{body:{shipmentId:id},headers:{'x-guest-token':t}});
 assert.equal(r.status,200);assert.equal(r.data.orderStatus,'COMPLETED');assert.equal(r.data.orderId,'PPCOMPLETED');
 assert.equal(r.data.amount,60);assert.equal(r.data.currency,'CAD');assert.equal(r.data.shipment,undefined);
});

test('PayPal stays unavailable until both real credentials are configured; secret is never public',()=>{
 const keys=['PAYPAL_CLIENT_ID','PAYPAL_CLIENT_SECRET'];const original=keys.map(k=>process.env[k]);
 try {
  for(const [id,secret,expected] of [['your_paypal_client_id','your_paypal_client_secret',null],['public-client','',null],['public-client','private-secret','public-client']]){
   process.env.PAYPAL_CLIENT_ID=id;process.env.PAYPAL_CLIENT_SECRET=secret;const res=response();getPublicConfig({},res);
   assert.equal(res.data.paypalClientId,expected);assert.ok(!JSON.stringify(res.data).includes('private-secret'));
  }
 } finally {keys.forEach((k,i)=>original[i]===undefined?delete process.env[k]:process.env[k]=original[i]);}
});
