const {test, afterEach} = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = 'test-only-jwt-secret-not-used-anywhere-else-0123456789';
process.env.VERCEL = '1';
process.env.FRONTEND_URL = 'https://pilotcourier.test';
require('../dist/utils/logger').default.silent = true;
const Shipment = require('../dist/models/Shipment').default;
const carrier = require('../dist/services/netparcel.service').default;
const controller = require('../dist/controllers/shipment.controller');
const payment = require('../dist/services/payment.service');
const payments = require('../dist/controllers/payment.controller');
const refunds = require('../dist/services/refund.service');
const access = require('../dist/utils/shipment-access');
const admin = require('../dist/controllers/admin.controller');
const emailService = require('../dist/services/email.service').default;

const originals = [];
function stub(object, key, fn) { originals.push([object, key, object[key]]); object[key] = fn; }
afterEach(() => {
  while (originals.length) { const [o, k, v] = originals.pop(); o[k] = v; }
  delete process.env.AUTO_REFUND_ORPHAN_PAYMENTS;
});

const id = '507f1f77bcf86cd799439011';
const ownerId = '507f191e810c19729de860ea';
function response() {
  const res = {};
  res.status = (n) => { res.code = n; return res; };
  res.json = (v) => { res.data = v; return res; };
  return res;
}
async function invoke(fn, {body = {}, params = {id}, user = null, headers = {}, query = {}} = {}) {
  const res = response();
  let error;
  await fn({body, params, user, headers, query}, res, (e) => { error = e; });
  if (error) return {status: error.statusCode || 500, data: {message: error.message}};
  return {status: res.code || 200, data: res.data};
}

test('weight and size units must belong to the same system', () => {
  const r = controller.resolveUnitPair;
  assert.equal(r('kg', 'cm'), 'metric');
  assert.equal(r('lbs', 'in'), 'imperial');
  assert.equal(r(undefined, undefined), 'imperial');
  assert.equal(r('kg', undefined), 'metric');
  assert.equal(r(undefined, 'cm'), 'metric');
  assert.equal(r('kg', 'in'), null, 'kilograms with inches is refused');
  assert.equal(r('lbs', 'cm'), null);
  assert.equal(r('stone', 'cm'), null);
});

test('a payment is only ours when it carries this site\'s own host', () => {
  assert.equal(refunds.ownOrigin(), 'pilotcourier.test');
  assert.equal(refunds.intentBelongsToThisSite({metadata: {origin: 'pilotcourier.test'}}), true);
  assert.equal(refunds.intentBelongsToThisSite({metadata: {origin: 'PilotCourier.test'}}), true);
  assert.equal(refunds.intentBelongsToThisSite({metadata: {origin: 'localhost:3000'}}), false, 'a developer computer on the same Stripe account');
  assert.equal(refunds.intentBelongsToThisSite({metadata: {}}), true, 'payments made before the stamp existed');
});

const intent = (extra = {}) => ({id: 'pi_x', status: 'succeeded', currency: 'cad', amount: 6000, amount_received: 6000,
  metadata: {shipmentId: id, userId: ownerId, shipmentNumber: 'PC-1', origin: 'pilotcourier.test'}, ...extra});

test('webhook: a payment from another environment is ignored, nothing is touched', async () => {
  stub(Shipment, 'findById', () => assert.fail('database'));
  stub(payment.stripe.refunds, 'create', () => assert.fail('refund'));
  assert.equal(await payments.handleSucceededIntent(intent({metadata: {shipmentId: id, origin: 'localhost:3000'}})), 'ignored');
});

test('webhook: a payment for a missing or cancelled booking is reported to staff and not refunded unless switched on', async () => {
  let alerts = [];
  stub(emailService, 'sendOpsAlert', async (subject, lines) => { alerts.push([subject, lines]); });
  stub(payment.stripe.refunds, 'create', () => assert.fail('refund'));
  stub(Shipment, 'findById', async () => null);
  assert.equal(await payments.handleSucceededIntent(intent()), 'needs_staff');
  const cancelled = new Shipment({_id: id, userId: ownerId, shipmentNumber: 'PC-1', status: 'cancelled', shipper: {}, recipient: {}, parcels: [],
    selectedRate: {}, payment: {amount: 60, currency: 'CAD', priceVerified: true, status: 'pending', stripeIntentId: 'pi_x'}});
  Shipment.findById = async () => cancelled;
  assert.equal(await payments.handleSucceededIntent(intent()), 'needs_staff');
  assert.equal(alerts.length, 2);
  assert.match(alerts[0][1].join(' '), /no longer exists/);
  assert.match(alerts[1][1].join(' '), /cancelled/);
});

test('webhook: automatic refunds only happen when switched on, only for this site\'s own stamped payments, with an idempotency key', async () => {
  process.env.AUTO_REFUND_ORPHAN_PAYMENTS = 'true';
  stub(emailService, 'sendOpsAlert', async () => {});
  stub(Shipment, 'findById', async () => null);
  const calls = [];
  stub(payment.stripe.refunds, 'create', async (params, options) => { calls.push([params, options]); return {id: 're_1', amount: 6000}; });
  assert.equal(await payments.handleSucceededIntent(intent()), 'refunded');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].payment_intent, 'pi_x');
  assert.equal(calls[0][1].idempotencyKey, 'orphan-pi_x');
  // no stamp: could be another environment, so staff are told instead of refunding
  assert.equal(await payments.handleSucceededIntent(intent({metadata: {shipmentId: id}})), 'needs_staff');
  assert.equal(calls.length, 1);
});

test('NetParcel label answers are classified as refused or uncertain', async () => {
  const post = (impl) => stub(carrier.client, 'post', impl);
  post(async () => ({data: {errors: [{errorMessage: 'Consignee Name Cannot be blank'}]}}));
  await assert.rejects(carrier.createShipment({}), (e) => e.outcome === 'rejected' && /Consignee/.test(e.message));
  post(async () => { throw Object.assign(new Error('bad'), {response: {status: 422, data: {message: 'No'}}}); });
  await assert.rejects(carrier.createShipment({}), (e) => e.outcome === 'rejected');
  post(async () => { throw Object.assign(new Error('timeout of 30000ms exceeded'), {code: 'ECONNABORTED'}); });
  await assert.rejects(carrier.createShipment({}), (e) => e.outcome === 'uncertain');
  post(async () => { throw Object.assign(new Error('bad gateway'), {response: {status: 502}}); });
  await assert.rejects(carrier.createShipment({}), (e) => e.outcome === 'uncertain');
});

test('a failed label records why, and whether booking again is safe', async () => {
  const s = new Shipment({_id: id, userId: ownerId, shipmentNumber: 'PC-1', shipper: {name: 'A', street: 'x', city: 'y', province: 'ON', postalCode: 'M5V3A8', country: 'CA'},
    recipient: {name: 'B', street: 'x', city: 'y', province: 'BC', postalCode: 'V6B1A1', country: 'CA'}, parcels: [{weight: 1, weightUnit: 'lbs', length: 1, width: 1, height: 1, dimensionUnit: 'in'}],
    selectedRate: {serviceCode: '1', serviceName: 'A', carrierName: 'A', carrierId: '1', totalCharge: 1, currency: 'CAD'}, shipmentType: 'domestic', status: 'paid'});
  stub(carrier, 'createShipment', async () => { throw Object.assign(new Error('Unable to process'), {outcome: 'rejected'}); });
  assert.equal(await controller.generateLabelForShipment(s), false);
  assert.equal(s.status, 'label_pending');
  assert.equal(s.labelFailure, 'rejected');
  assert.equal(s.labelAttempts, 1);
  stub(carrier, 'createShipment', async () => { throw new Error('timeout'); });
  await controller.generateLabelForShipment(s);
  assert.equal(s.labelFailure, 'uncertain');
  assert.equal(s.labelAttempts, 2);
  stub(carrier, 'createShipment', async () => ({order_id: 7, master_tracking_num: 'T1', documents: []}));
  assert.equal(await controller.generateLabelForShipment(s), true);
  assert.equal(s.labelFailure, undefined);
});

test('staff retry: an uncertain label needs explicit confirmation, a refused one does not, and a double click books once', async () => {
  const mk = (failure) => new Shipment({_id: id, userId: ownerId, shipmentNumber: 'PC-1', status: 'label_pending', labelFailure: failure, shipper: {}, recipient: {},
    parcels: [], selectedRate: {}, payment: {amount: 60, currency: 'CAD', priceVerified: true, status: 'completed'}});
  let s = mk('uncertain');
  stub(Shipment, 'findById', async () => s);
  const r1 = await invoke(admin.retryLabel, {user: {role: 'admin'}});
  assert.equal(r1.status, 409);
  assert.equal(r1.data.needsConfirmation, true);
  let booked = 0;
  stub(Shipment, 'findOneAndUpdate', async () => { s.status = 'paid'; return s; });
  stub(s, 'save', async () => s);
  stub(carrier, 'createShipment', async () => { booked++; return {order_id: 9, master_tracking_num: 'T9', documents: []}; });
  stub(require('../dist/models/User').default, 'findById', () => ({select: async () => ({email: 'o@example.com'})}));
  stub(emailService, 'sendBookingConfirmation', async () => {});
  const r2 = await invoke(admin.retryLabel, {user: {role: 'admin'}, body: {confirmNotBooked: true}});
  assert.equal(r2.status, 200);
  assert.equal(booked, 1);
  // someone else already took the retry: no second booking
  Shipment.findOneAndUpdate = async () => null;
  s = mk('rejected');
  assert.equal((await invoke(admin.retryLabel, {user: {role: 'admin'}})).status, 409);
  assert.equal(booked, 1);
  s = new Shipment({...s.toObject(), status: 'label_generated'});
  assert.equal((await invoke(admin.retryLabel, {user: {role: 'admin'}})).status, 409, 'only paid shipments waiting for a label');
});

test('customer text is escaped in every email, and the tracking link is encoded', async () => {
  const sent = [];
  stub(emailService.transporter, 'sendMail', async (m) => { sent.push(m); });
  const evil = '<img src=x onerror=alert(1)>';
  const s = {shipmentNumber: evil, trackingNumber: 'A&B"C', selectedRate: {carrierName: evil, serviceName: evil, estimatedDelivery: evil},
    shipper: {city: evil, province: 'ON'}, recipient: {city: evil, province: 'BC'}, payment: {amount: 10, currency: 'CAD'}};
  await emailService.sendBookingConfirmation('a@example.com', s);
  await emailService.sendStatusUpdate('a@example.com', s, 'in_transit');
  await emailService.sendCancellationConfirmation('a@example.com', s, 10, 'USD');
  await emailService.sendCancellationConfirmation('a@example.com', s, 0);
  assert.equal(sent.length, 4);
  for (const m of sent) {
    assert.ok(!m.html.includes('<img src=x'), m.subject);
    assert.ok(!m.html.includes('number=A&B"C'));
  }
  assert.match(sent[0].html, /number=A%26B%22C/);
  assert.match(sent[2].html, /\$10\.00 USD/, 'refund shows its own currency');
  assert.match(sent[3].html, /None/, 'no refund amount is claimed when there is none');
  assert.ok(!/Refund Processing/.test(sent[3].html));
});

test('a guest token stops working after it expires; older shipments without an expiry keep working', async () => {
  let filter;
  stub(Shipment, 'findOne', async (f) => { filter = f; return null; });
  const t = require('../dist/utils/guest').newToken();
  await assert.rejects(access.ownedOrGuestShipment ? access.ownedOrGuestShipment({headers: {'x-guest-token': t}, user: null}, id) : access.payableShipment({headers: {'x-guest-token': t}, user: null}, id), /not found/i);
  assert.ok(Array.isArray(filter.$or));
  assert.deepEqual(filter.$or[0], {guestTokenExpiresAt: {$exists: false}});
  assert.ok(filter.$or[1].guestTokenExpiresAt.$gt instanceof Date);
});

test('dashboard revenue skips cancelled shipments and never adds different currencies together', async () => {
  let pipeline;
  stub(Shipment, 'countDocuments', async () => 3);
  stub(require('../dist/models/User').default, 'countDocuments', async () => 1);
  let n = 0;
  stub(Shipment, 'aggregate', async (p) => { n++; if (n === 1) { pipeline = p; return [{_id: 'CAD', total: 100.456}, {_id: 'USD', total: 40}]; } return []; });
  const r = await invoke(admin.getDashboardStats);
  assert.equal(r.data.stats.totalRevenue, 100.456);
  assert.deepEqual(r.data.stats.revenueByCurrency, [{currency: 'CAD', total: 100.46}, {currency: 'USD', total: 40}]);
  assert.deepEqual(pipeline[0].$match.status, {$nin: ['cancelled', 'refunded', 'refund_requested']});
  assert.ok(pipeline[1].$group._id, 'grouped by currency');
});

test('admin status update validates the status and mails the account owner, not nobody', async () => {
  assert.equal((await invoke(admin.updateShipmentStatus, {body: {status: 'nonsense'}})).status, 400);
  assert.equal((await invoke(admin.updateShipmentStatus, {params: {id: 'bad'}, body: {status: 'delivered'}})).status, 400);
  const s = {shipmentNumber: 'PC-1', trackingNumber: 'T', userId: ownerId, selectedRate: {carrierName: 'A'}};
  stub(Shipment, 'findByIdAndUpdate', async () => s);
  stub(require('../dist/models/User').default, 'findById', () => ({select: async () => ({email: 'owner@example.com'})}));
  const to = [];
  stub(emailService, 'sendStatusUpdate', async (email) => { to.push(email); });
  assert.equal((await invoke(admin.updateShipmentStatus, {body: {status: 'delivered'}})).status, 200);
  assert.deepEqual(to, ['owner@example.com']);
});

test('quote rates say whether the transit time is business days or counted from calendar dates', async () => {
  stub(carrier, 'getRates', async () => [
    {service_code: '1', service_name: 'A Ground', total_price: '10.00', currency: 'CAD', transit_days: 3},
    {service_code: '2', service_name: 'B Ground', total_price: '12.00', currency: 'CAD', max_delivery_date: new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10)}]);
  const body = {originPostal: 'M5V3A8', originCountry: 'CA', originProvince: 'ON', originCity: 'Toronto', destinationPostal: 'V6B1A1', destinationCountry: 'CA',
    destinationProvince: 'BC', destinationCity: 'Vancouver', weight: 5, length: 10, width: 8, height: 6, weightUnit: 'lbs', dimensionUnit: 'in', packages: [{weight: 5, length: 10, width: 8, height: 6, weightUnit: 'lbs', dimensionUnit: 'in'}]};
  const r = await invoke(controller.getRates, {body});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const units = Object.fromEntries(r.data.rates.map((x) => [x.serviceCode, x.transitDaysUnit]));
  assert.equal(units['1'], 'business');
  assert.equal(units['2'], 'calendar');
});

test('a mixed kg + inches quote is refused with a clear message', async () => {
  stub(carrier, 'getRates', () => assert.fail('carrier'));
  const body = {originPostal: 'M5V3A8', originCountry: 'CA', originProvince: 'ON', originCity: 'Toronto', destinationPostal: 'V6B1A1', destinationCountry: 'CA',
    destinationProvince: 'BC', destinationCity: 'Vancouver', weight: 5, length: 10, width: 8, height: 6, weightUnit: 'kg', dimensionUnit: 'in'};
  const r = await invoke(controller.getRates, {body});
  assert.equal(r.status, 400);
  assert.match(r.data.message, /kilograms with centimetres/);
});

test('going back from payment and booking again retires the earlier unpaid booking, but never a paid one or someone else\'s', async () => {
  const old = {_id: '507f1f77bcf86cd799439022', payment: {stripeIntentId: 'pi_old'}};
  let filter, update, closed = [];
  stub(Shipment, 'findOne', async (f) => { filter = f; return old; });
  stub(Shipment, 'updateOne', async (f, u) => { update = u; return {modifiedCount: 1}; });
  stub(payment.stripe.paymentIntents, 'retrieve', async () => ({id: 'pi_old', status: 'requires_payment_method'}));
  stub(payment.stripe.paymentIntents, 'cancel', async (i) => { closed.push(i); return {}; });
  assert.equal(await controller.supersedeUnpaidShipment(old._id, ownerId, id), true);
  assert.equal(filter.userId, ownerId, 'only the same customer\'s booking');
  assert.equal(filter.status, 'pending_payment');
  assert.equal(filter['payment.status'], 'pending');
  assert.deepEqual(closed, ['pi_old'], 'its card payment can no longer succeed');
  assert.equal(update.$set.status, 'cancelled');
  // paid in the meantime: leave it alone
  stub(payment.stripe.paymentIntents, 'retrieve', async () => ({id: 'pi_old', status: 'succeeded'}));
  update = null;
  assert.equal(await controller.supersedeUnpaidShipment(old._id, ownerId, id), false);
  assert.equal(update, null);
  assert.equal(await controller.supersedeUnpaidShipment('bad', ownerId, id), false);
  assert.equal(await controller.supersedeUnpaidShipment(id, ownerId, id), false, 'never itself');
});
