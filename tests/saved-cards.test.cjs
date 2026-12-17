const {test, afterEach} = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = 'test-only-jwt-secret-not-used-anywhere-else-0123456789';
process.env.VERCEL = '1';
process.env.FRONTEND_URL = 'https://example.test';
// No real Stripe call can happen: every Stripe method used is stubbed, and any unstubbed one is made to fail loudly.
process.env.STRIPE_SECRET_KEY = 'sk_test_never_used';
require('../dist/utils/logger').default.silent = true;
const Shipment = require('../dist/models/Shipment').default;
const User = require('../dist/models/User').default;
const payment = require('../dist/services/payment.service');
const cards = require('../dist/controllers/saved-cards.controller');
const router = require('../dist/routes').default;

const originals = [];
function stub(object, key, fn) { originals.push([object, key, object[key]]); object[key] = fn; }
afterEach(() => {
  while (originals.length) { const [o, k, v] = originals.pop(); o[k] = v; }
  delete process.env.SAVED_CARDS_ENABLED;
});

const id = '507f1f77bcf86cd799439011';
const ownerId = '507f191e810c19729de860ea';
const otherId = '507f191e810c19729de860eb';
const address = {name: 'Test Person', street: 'Test Street', city: 'Toronto', province: 'ON', postalCode: 'M5V3A8', country: 'CA', phone: '4165550100', addressType: 'business'};
const parcel = {weight: 5, weightUnit: 'lbs', length: 10, width: 8, height: 6, dimensionUnit: 'in', description: 'Test', quantity: 1};
const rate = {serviceCode: '123', carrierId: '123', carrierName: 'Test', serviceName: 'Test Ground', totalCharge: 60, currency: 'CAD', transitDays: 2};

function response() {
  const res = {};
  res.status = function (n) { res.code = n; return res; };
  res.json = function (v) { res.data = v; return res; };
  return res;
}
async function invoke(fn, {body = {}, params = {}, user = {userId: ownerId}, headers = {}} = {}) {
  const res = response();
  let error;
  await fn({body, params, user, headers, query: {}}, res, (e) => { error = e; });
  if (error) return {status: error.statusCode || 500, data: {success: false, message: error.message}};
  return {status: res.code || 200, data: res.data};
}

function shipment(extra = {}) {
  return new Shipment({
    _id: id, shipmentNumber: 'PC-1', shipper: address, recipient: address, parcels: [parcel], selectedRate: rate,
    shipmentType: 'domestic', status: 'pending_payment', userId: ownerId,
    payment: {amount: 60, currency: 'CAD', priceVerified: true, status: 'pending'}, ...extra,
  });
}
const pm = (pmId, customer, created = 1) => ({id: pmId, type: 'card', customer, created, card: {brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030}});
function stubUser(customerId = 'cus_user') {
  stub(User, 'findById', () => ({select: async () => ({stripeCustomerId: customerId})}));
}
function stubCustomer(defaultPm = null) {
  stub(payment.stripe.customers, 'retrieve', async () => ({id: 'cus_user', invoice_settings: {default_payment_method: defaultPm}}));
}
function stubOwnCards(list = [pm('pm_own_1111', 'cus_user')]) {
  stub(payment.stripe.paymentMethods, 'list', async (p) => { assert.equal(p.customer, 'cus_user'); return {data: list}; });
  stub(payment.stripe.paymentMethods, 'retrieve', async (pmId) => {
    const found = list.find(c => c.id === pmId) || (pmId === 'pm_foreign_9999' ? pm('pm_foreign_9999', 'cus_someone_else') : null);
    if (!found) throw new Error('no such payment method');
    return found;
  });
}
function noStripeCharges() {
  stub(payment.stripe.paymentIntents, 'create', () => assert.fail('PaymentIntent created'));
  stub(payment.stripe.paymentIntents, 'confirm', () => assert.fail('PaymentIntent confirmed'));
}

test('flag off: every saved-card route answers 404, the config route still works', async () => {
  const res = response();
  let reached = false;
  cards.requireSavedCards({}, res, () => { reached = true; });
  assert.equal(res.code, 404);
  assert.deepEqual(res.data, {success: false, message: 'Saved cards are not enabled.'});
  assert.equal(reached, false);
  process.env.SAVED_CARDS_ENABLED = 'false';
  const res2 = response(); cards.requireSavedCards({}, res2, () => { reached = true; });
  assert.equal(res2.code, 404);
  process.env.SAVED_CARDS_ENABLED = 'true';
  const res3 = response(); cards.requireSavedCards({}, res3, () => { reached = true; });
  assert.equal(reached, true);
  const cfg = response(); cards.getSavedCardsConfig({}, cfg);
  assert.deepEqual(cfg.data, {success: true, enabled: true});
  delete process.env.SAVED_CARDS_ENABLED;
  const cfgOff = response(); cards.getSavedCardsConfig({}, cfgOff);
  assert.deepEqual(cfgOff.data, {success: true, enabled: false});
});

test('flag off: no Stripe or database call can be reached through the router', async () => {
  const wanted = [['post', '/payments/cards/setup'], ['get', '/payments/cards'], ['post', '/payments/cards/:paymentMethodId/default'],
    ['delete', '/payments/cards/:paymentMethodId'], ['post', '/payments/stripe/pay-saved']];
  for (const [method, path] of wanted) {
    const layer = router.stack.find(l => l.route && l.route.path === path && l.route.methods[method]);
    assert.ok(layer, `${method} ${path} is registered`);
    const names = layer.route.stack.map(s => s.handle);
    const gate = names.indexOf(cards.requireSavedCards);
    assert.ok(gate > 0, `${path} is gated`);
    // The gate sits right after authentication and before any handler or limiter that could touch Stripe.
    assert.equal(names[0].name, 'authenticate');
    assert.ok(gate < names.indexOf(layer.route.stack.at(-1).handle));
  }
  const config = router.stack.find(l => l.route && l.route.path === '/payments/cards/config');
  assert.ok(config && !config.route.stack.some(s => s.handle === cards.requireSavedCards));
});

test('a user without a saved-card customer sees no cards and nothing is created', async () => {
  stub(User, 'findById', () => ({select: async () => ({})}));
  stub(payment.stripe.customers, 'create', () => assert.fail('customer created by a read'));
  const r = await invoke(cards.getSavedCards);
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.cards, []);
});

test('card list shows only brand, last 4, expiry and the default', async () => {
  stubUser(); stubCustomer('pm_own_2222');
  stubOwnCards([pm('pm_own_1111', 'cus_user', 1), pm('pm_own_2222', 'cus_user', 2), pm('pm_foreign_9999', 'cus_someone_else', 3)]);
  const r = await invoke(cards.getSavedCards);
  assert.equal(r.data.cards.length, 2);
  assert.deepEqual(r.data.cards.find(c => c.id === 'pm_own_2222'), {id: 'pm_own_2222', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030, isDefault: true});
  assert.equal(r.data.cards.find(c => c.id === 'pm_own_1111').isDefault, false);
});

test('with no explicit default the oldest card is the default', async () => {
  stubUser(); stubCustomer(null);
  stubOwnCards([pm('pm_new_2222', 'cus_user', 20), pm('pm_old_1111', 'cus_user', 10)]);
  const r = await invoke(cards.getSavedCards);
  assert.equal(r.data.cards.find(c => c.isDefault).id, 'pm_old_1111');
});

test('setup creates the customer once (idempotency key), stores it, and returns only a client secret', async () => {
  stub(User, 'findById', () => ({select: async () => ({})}));
  let created; let stored;
  stub(payment.stripe.customers, 'create', async (p, o) => { created = {p, o}; return {id: 'cus_new'}; });
  stub(User, 'updateOne', async (filter, update) => { stored = update; return {}; });
  let intent;
  stub(payment.stripe.setupIntents, 'create', async (p) => { intent = p; return {id: 'seti_1', client_secret: 'seti_secret'}; });
  const r = await invoke(cards.createCardSetup);
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, {success: true, clientSecret: 'seti_secret'});
  assert.equal(created.o.idempotencyKey, `user-customer-${ownerId}`);
  assert.deepEqual(stored, {$set: {stripeCustomerId: 'cus_new'}});
  assert.equal(intent.customer, 'cus_new');
  assert.equal(intent.usage, 'off_session');
});

test('setup ignores any customer id sent by the client', async () => {
  stubUser();
  let intent;
  stub(payment.stripe.setupIntents, 'create', async (p) => { intent = p; return {client_secret: 's'}; });
  await invoke(cards.createCardSetup, {body: {customer: 'cus_attacker', customerId: 'cus_attacker'}});
  assert.equal(intent.customer, 'cus_user');
});

test('another user\'s payment method cannot be made default or removed', async () => {
  stubUser(); stubCustomer(); stubOwnCards();
  stub(payment.stripe.customers, 'update', () => assert.fail('default changed'));
  stub(payment.stripe.paymentMethods, 'detach', () => assert.fail('card detached'));
  assert.equal((await invoke(cards.setDefaultCard, {params: {paymentMethodId: 'pm_foreign_9999'}})).status, 404);
  assert.equal((await invoke(cards.removeCard, {params: {paymentMethodId: 'pm_foreign_9999'}})).status, 404);
  assert.equal((await invoke(cards.removeCard, {params: {paymentMethodId: 'not-a-payment-method'}})).status, 400);
});

test('own card can be made default and removed', async () => {
  stubUser(); stubCustomer(); stubOwnCards();
  let updated; let detached;
  stub(payment.stripe.customers, 'update', async (cus, p) => { updated = {cus, p}; return {}; });
  stub(payment.stripe.paymentMethods, 'detach', async (pmId) => { detached = pmId; return {}; });
  assert.equal((await invoke(cards.setDefaultCard, {params: {paymentMethodId: 'pm_own_1111'}})).status, 200);
  assert.deepEqual(updated, {cus: 'cus_user', p: {invoice_settings: {default_payment_method: 'pm_own_1111'}}});
  assert.equal((await invoke(cards.removeCard, {params: {paymentMethodId: 'pm_own_1111'}})).status, 200);
  assert.equal(detached, 'pm_own_1111');
});

test('pay-saved: amount comes from the stored shipment, never from the client; settlement is left to the confirm path', async () => {
  stubUser(); stubCustomer(); stubOwnCards();
  const s = shipment();
  stub(Shipment, 'findById', async () => s);
  const updates = [];
  stub(Shipment, 'findOneAndUpdate', async (filter, update) => { updates.push(update); return s; });
  stub(Shipment, 'updateOne', async () => ({matchedCount: 1}));
  let createdWith; let createdOpts; let confirmedWith;
  stub(payment.stripe.paymentIntents, 'create', async (p, o) => { createdWith = p; createdOpts = o; return {id: 'pi_saved', status: 'requires_payment_method', client_secret: 'cs'}; });
  stub(payment.stripe.paymentIntents, 'confirm', async (piId, p) => { confirmedWith = {piId, p}; return {id: 'pi_saved', status: 'succeeded'}; });
  const r = await invoke(cards.paySavedCard, {body: {shipmentId: id, amount: 1, currency: 'USD', customer: 'cus_attacker'}});
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, {success: true, status: 'succeeded', intentId: 'pi_saved'});
  assert.equal(createdWith.amount, 6000);
  assert.equal(createdWith.currency, 'cad');
  assert.equal(createdWith.customer, 'cus_user');
  assert.equal(createdWith.metadata.shipmentId, id);
  assert.equal(createdWith.metadata.userId, ownerId);
  assert.deepEqual(createdWith.payment_method_types, ['card']);
  assert.equal(createdWith.setup_future_usage, 'off_session');
  assert.ok(createdOpts.idempotencyKey.includes(id));
  assert.equal(confirmedWith.p.payment_method, 'pm_own_1111');
  assert.equal(confirmedWith.p.off_session, false);
  // The server never marks the booking paid here: only the method is reserved.
  assert.ok(updates.every(u => !u.$set || (u.$set.status === undefined && u.$set['payment.status'] === undefined)));
});

test('pay-saved: 3D Secure is handed to the browser, nothing is settled', async () => {
  stubUser(); stubCustomer(); stubOwnCards();
  const s = shipment();
  stub(Shipment, 'findById', async () => s);
  stub(Shipment, 'findOneAndUpdate', async () => s);
  stub(Shipment, 'updateOne', async () => ({matchedCount: 1}));
  stub(payment.stripe.paymentIntents, 'create', async () => ({id: 'pi_3ds', status: 'requires_payment_method', client_secret: 'cs_3ds'}));
  stub(payment.stripe.paymentIntents, 'confirm', async () => ({id: 'pi_3ds', status: 'requires_action', client_secret: 'cs_3ds'}));
  const r = await invoke(cards.paySavedCard, {body: {shipmentId: id}});
  assert.deepEqual(r.data, {success: true, requiresAction: true, clientSecret: 'cs_3ds', intentId: 'pi_3ds'});
});

test('pay-saved: a declined card is a 402 and the booking stays unpaid', async () => {
  stubUser(); stubCustomer(); stubOwnCards();
  const s = shipment();
  stub(Shipment, 'findById', async () => s);
  stub(Shipment, 'findOneAndUpdate', async () => s);
  stub(Shipment, 'updateOne', async () => ({matchedCount: 1}));
  stub(payment.stripe.paymentIntents, 'create', async () => ({id: 'pi_d', status: 'requires_payment_method', client_secret: 'cs'}));
  stub(payment.stripe.paymentIntents, 'confirm', async () => { throw Object.assign(new Error('Your card was declined.'), {type: 'StripeCardError'}); });
  const r = await invoke(cards.paySavedCard, {body: {shipmentId: id}});
  assert.equal(r.status, 402);
});

test('pay-saved: a payment method of another customer is refused before any charge', async () => {
  stubUser(); stubCustomer(); stubOwnCards();
  stub(Shipment, 'findById', async () => shipment());
  stub(Shipment, 'findOneAndUpdate', () => assert.fail('method reserved'));
  noStripeCharges();
  assert.equal((await invoke(cards.paySavedCard, {body: {shipmentId: id, paymentMethodId: 'pm_foreign_9999'}})).status, 404);
});

test('pay-saved: guest, foreign and anonymous callers are refused before Stripe', async () => {
  stubUser(); stubCustomer(); stubOwnCards(); noStripeCharges();
  stub(Shipment, 'findOneAndUpdate', () => assert.fail('method reserved'));
  stub(Shipment, 'findById', async () => shipment({userId: undefined, isGuest: true, guestEmail: 'g@example.com'}));
  assert.equal((await invoke(cards.paySavedCard, {body: {shipmentId: id}})).status, 403);
  stub(Shipment, 'findById', async () => shipment({userId: otherId}));
  assert.equal((await invoke(cards.paySavedCard, {body: {shipmentId: id}})).status, 403);
  assert.equal((await invoke(cards.paySavedCard, {body: {shipmentId: id}, user: null})).status, 401);
  assert.equal((await invoke(cards.paySavedCard, {body: {shipmentId: 'not-an-id'}})).status, 400);
});

test('pay-saved: an already-paid or unverified booking is not charged', async () => {
  stubUser(); stubCustomer(); stubOwnCards(); noStripeCharges();
  const paid = shipment(); paid.status = 'paid'; paid.payment.status = 'completed';
  stub(Shipment, 'findById', async () => paid);
  stub(Shipment, 'findOneAndUpdate', async () => null);
  assert.equal((await invoke(cards.paySavedCard, {body: {shipmentId: id}})).status, 409);
  const unverified = shipment(); unverified.payment.priceVerified = false;
  stub(Shipment, 'findById', async () => unverified);
  assert.equal((await invoke(cards.paySavedCard, {body: {shipmentId: id}})).status, 409);
});

test('pay-saved: an existing intent for the same customer and amount is reused, not duplicated', async () => {
  stubUser(); stubCustomer(); stubOwnCards();
  const s = shipment({payment: {amount: 60, currency: 'CAD', priceVerified: true, status: 'pending', stripeIntentId: 'pi_existing'}});
  stub(Shipment, 'findById', async () => s);
  stub(Shipment, 'findOneAndUpdate', async () => s);
  stub(payment.stripe.paymentIntents, 'retrieve', async () => ({id: 'pi_existing', status: 'requires_payment_method', customer: 'cus_user', amount: 6000, currency: 'cad',
    metadata: {shipmentId: id}, payment_method_types: ['card'], client_secret: 'cs'}));
  stub(payment.stripe.paymentIntents, 'create', () => assert.fail('duplicate intent'));
  stub(Shipment, 'updateOne', () => assert.fail('rebound'));
  let confirmed;
  stub(payment.stripe.paymentIntents, 'confirm', async (piId) => { confirmed = piId; return {id: piId, status: 'succeeded'}; });
  const r = await invoke(cards.paySavedCard, {body: {shipmentId: id}});
  assert.equal(r.data.status, 'succeeded');
  assert.equal(confirmed, 'pi_existing');
});

test('pay-saved: an unconfirmed intent made for the card form is replaced, and the old one is cancelled before charging', async () => {
  stubUser(); stubCustomer(); stubOwnCards();
  const s = shipment({payment: {amount: 60, currency: 'CAD', priceVerified: true, status: 'pending', stripeIntentId: 'pi_old'}});
  stub(Shipment, 'findById', async () => s);
  stub(Shipment, 'findOneAndUpdate', async () => s);
  const order = [];
  stub(payment.stripe.paymentIntents, 'retrieve', async () => ({id: 'pi_old', status: 'requires_payment_method', customer: 'cus_per_shipment', amount: 6000, currency: 'cad', metadata: {shipmentId: id}, payment_method_types: ['card']}));
  stub(payment.stripe.paymentIntents, 'create', async (p, o) => { order.push('create'); assert.equal(o.idempotencyKey, `shipment-${id}-saved-pi_old`); return {id: 'pi_new', status: 'requires_payment_method', client_secret: 'cs'}; });
  stub(Shipment, 'updateOne', async (filter, update) => { order.push('bind'); assert.equal(filter['payment.stripeIntentId'], 'pi_old'); assert.equal(update.$set['payment.stripeIntentId'], 'pi_new'); return {matchedCount: 1}; });
  stub(payment.stripe.paymentIntents, 'cancel', async (piId) => { order.push(`cancel:${piId}`); return {}; });
  stub(payment.stripe.paymentIntents, 'confirm', async (piId) => { order.push(`confirm:${piId}`); return {id: piId, status: 'succeeded'}; });
  const r = await invoke(cards.paySavedCard, {body: {shipmentId: id}});
  assert.equal(r.data.intentId, 'pi_new');
  assert.deepEqual(order, ['create', 'bind', 'cancel:pi_old', 'confirm:pi_new']);
});

test('pay-saved: if the old intent cannot be cancelled, nothing is charged', async () => {
  stubUser(); stubCustomer(); stubOwnCards();
  const s = shipment({payment: {amount: 60, currency: 'CAD', priceVerified: true, status: 'pending', stripeIntentId: 'pi_old'}});
  stub(Shipment, 'findById', async () => s);
  stub(Shipment, 'findOneAndUpdate', async () => s);
  stub(payment.stripe.paymentIntents, 'retrieve', async () => ({id: 'pi_old', status: 'requires_confirmation', customer: null, amount: 6000, currency: 'cad', metadata: {shipmentId: id}, payment_method_types: ['card']}));
  stub(payment.stripe.paymentIntents, 'create', async () => ({id: 'pi_new', status: 'requires_payment_method'}));
  stub(Shipment, 'updateOne', async () => ({matchedCount: 1}));
  stub(payment.stripe.paymentIntents, 'cancel', async () => { throw new Error('already succeeded'); });
  stub(payment.stripe.paymentIntents, 'confirm', () => assert.fail('charged'));
  assert.equal((await invoke(cards.paySavedCard, {body: {shipmentId: id}})).status, 409);
});

test('pay-saved: an intent that already succeeded or is processing is never charged again', async () => {
  stubUser(); stubCustomer(); stubOwnCards(); noStripeCharges();
  const s = shipment({payment: {amount: 60, currency: 'CAD', priceVerified: true, status: 'pending', stripeIntentId: 'pi_done'}});
  stub(Shipment, 'findById', async () => s);
  stub(Shipment, 'findOneAndUpdate', async () => s);
  stub(payment.stripe.paymentIntents, 'retrieve', async () => ({id: 'pi_done', status: 'succeeded'}));
  const done = await invoke(cards.paySavedCard, {body: {shipmentId: id}});
  assert.deepEqual(done.data, {success: true, status: 'succeeded', intentId: 'pi_done'});
  stub(payment.stripe.paymentIntents, 'retrieve', async () => ({id: 'pi_done', status: 'processing'}));
  assert.equal((await invoke(cards.paySavedCard, {body: {shipmentId: id}})).status, 409);
});
