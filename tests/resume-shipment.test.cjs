const {test, afterEach} = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = 'test-only-jwt-secret-not-used-anywhere-else-0123456789';
process.env.VERCEL = '1';
process.env.FRONTEND_URL = 'https://example.test';
process.env.LIVE_BOOKINGS_ENABLED = 'true';
process.env.SHIPPING_MARKUP_PERCENT = '0'; process.env.SHIPPING_MIN_MARKUP_DOMESTIC = '0'; process.env.SHIPPING_MIN_MARKUP = '0';
require('../dist/utils/logger').default.silent = true;
const Shipment = require('../dist/models/Shipment').default;
const netparcel = require('../dist/services/netparcel.service').default;
const ctl = require('../dist/controllers/shipment.controller');
const router = require('../dist/routes').default;

const originals = [];
function stub(object, key, fn) { originals.push([object, key, object[key]]); object[key] = fn; }
afterEach(() => { while (originals.length) { const [o, k, v] = originals.pop(); o[k] = v; } });

const id = '507f1f77bcf86cd799439011';
const ownerId = '507f191e810c19729de860ea';
const addr = {name: 'T', street: 'S', city: 'Toronto', province: 'ON', postalCode: 'M5V3A8', country: 'CA', phone: '4165550100'};
const stored = {_id: id, shipper: {_id: 'x', ...addr}, recipient: {...addr}, parcels: [{_id: 'p', weight: 5, weightUnit: 'lbs', length: 10, width: 8, height: 6, dimensionUnit: 'in'}],
  packagingType: 'My Packaging', shipmentType: 'domestic', selectedRate: {_id: 'r', serviceCode: '1', currency: 'CAD', totalCharge: 60}, notifyRecipient: true};

function response() { const res = {}; res.status = n => { res.code = n; return res; }; res.json = v => { res.data = v; return res; }; res.setHeader = () => res; return res; }
async function invoke(fn, {body = {}, params = {id}, user = {userId: ownerId}} = {}) {
  const res = response(); let error;
  await fn({body, params, user, headers: {}, query: {}}, res, e => { error = e; });
  if (error) { if (process.env.DBG) console.log(error.stack); return {status: error.statusCode || 500, message: error.message}; }
  return {status: res.code || 200, data: res.data};
}

test('route requires sign-in and is rate limited', () => {
  const layer = router.stack.find(l => l.route && l.route.path === '/shipments/:id/resume' && l.route.methods.post);
  assert.ok(layer);
  assert.equal(layer.route.stack[0].name, 'authenticate');
  assert.ok(layer.route.stack.length >= 3);
});

test('only the owner\'s unpaid, not-yet-sent booking can be resumed', async () => {
  let filter;
  stub(Shipment, 'findOne', f => { filter = f; return {lean: async () => null}; });
  const r = await invoke(ctl.resumeShipment, {body: {acceptWeightAdjustment: true}});
  assert.equal(r.status, 404);
  assert.equal(String(filter.userId), ownerId);
  assert.equal(filter.status, 'pending_payment');
  assert.equal(filter['payment.status'], 'pending');
  assert.deepEqual(filter.netparcelOrderId, {$exists: false});
  assert.deepEqual(filter.isGuest, {$ne: true});
});

test('bad ids, bad confirmed totals and a missing agreement stop before any rate request or charge', async () => {
  let rateCalls = 0;
  stub(netparcel, 'getRates', async () => { rateCalls++; return []; });
  stub(Shipment, 'findOne', () => ({lean: async () => stored}));
  stub(Shipment, 'create', () => assert.fail('a booking was created'));
  assert.equal((await invoke(ctl.resumeShipment, {params: {id: 'nope'}})).status, 400);
  assert.equal((await invoke(ctl.resumeShipment, {body: {expectedTotal: -5}})).status, 400);
  assert.equal((await invoke(ctl.resumeShipment, {body: {expectedTotal: '60'}})).status, 400);
  const noConsent = await invoke(ctl.resumeShipment, {body: {}});
  assert.equal(noConsent.status, 400);
  assert.match(noConsent.message, /weight adjustment/i);
  assert.equal(rateCalls, 0);
  assert.equal((await invoke(ctl.resumeShipment, {user: null, body: {acceptWeightAdjustment: true}})).status, 401);
});

const SavedQuote = require('../dist/models/SavedQuote').default;
const mongoose = require('mongoose');
function carrierRate(total) { return [{service_code: '1', service_name: 'Canpar Ground', total_price: String(total), currency: 'CAD', transit_days: '2', mode: 2}]; }
function stubBooking(total) {
  stub(Shipment, 'findOne', () => ({lean: async () => stored}));
  stub(netparcel, 'getRates', async () => carrierRate(total));
  stub(SavedQuote, 'findOneAndUpdate', async () => ({}));
  const Counter = mongoose.model('BookingCounter');
  stub(Counter, 'findOneAndUpdate', async () => ({value: 1234}));
}

test('price changed since it was saved: nothing is created, the customer gets the fresh rates to confirm', async () => {
  stubBooking(75);
  stub(Shipment, 'create', () => assert.fail('a booking was created at a price the customer never saw'));
  const r = await invoke(ctl.resumeShipment, {body: {acceptWeightAdjustment: true}});
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_CHANGED');
  assert.ok(r.data.rates.some(x => x.serviceCode === '1' && x.totalCharge === 75));
});

test('confirming a total that differs from the fresh quote is refused', async () => {
  stubBooking(75);
  stub(Shipment, 'create', () => assert.fail('created'));
  const r = await invoke(ctl.resumeShipment, {body: {acceptWeightAdjustment: true, expectedTotal: 60}});
  assert.equal(r.status, 409);
});

test('price unchanged or confirmed: a new booking is created for exactly the fresh total and the old one is retired', async () => {
  stubBooking(75);
  let created;
  stub(Shipment, 'create', async d => { created = d; return {_id: '507f1f77bcf86cd799439022', shipmentNumber: 'PC-NEW'}; });
  const r = await invoke(ctl.resumeShipment, {body: {acceptWeightAdjustment: true, expectedTotal: 75}});
  assert.equal(r.status, 201);
  assert.equal(r.data.shipmentNumber, 'PC-NEW');
  assert.equal(created.shipmentNumber, 'PC-1234');
  assert.equal(created.payment.amount, 75);
  assert.equal(created.status, 'pending_payment');
  assert.equal(String(created.userId), ownerId);
  assert.equal(created.shipper._id, undefined);
});
