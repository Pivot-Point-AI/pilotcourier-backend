const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = 'test-only-jwt-secret-not-used-anywhere-else-0123456789';
process.env.VERCEL = '1';
require('../dist/utils/logger').default.silent = true;
const Shipment = require('../dist/models/Shipment').default;
const { labelShipDate } = require('../dist/controllers/shipment.controller');
const { approveCustoms } = require('../dist/controllers/customs.controller');

const originals = [];
function stub(object, key, fn) { originals.push([object, key, object[key]]); object[key] = fn; }
afterEach(() => { while (originals.length) { const [o, k, v] = originals.pop(); o[k] = v; } });

// ── Ship date ─────────────────────────────────────────────────────────────────
const at = (iso) => new Date(iso);

test('a booked date that is today or later is sent exactly as booked', () => {
  assert.equal(labelShipDate('2026-12-17', at('2026-12-17T15:00:00Z')), '2026-12-17');
  assert.equal(labelShipDate('2026-12-22', at('2026-12-17T15:00:00Z')), '2026-12-22');
});

test('the 9 Dec orders retried on 17 Dec get today, not the stale 9 Dec date', () => {
  assert.equal(labelShipDate('2026-12-09', at('2026-12-17T17:09:55Z')), '2026-12-17');
});

test('a missing or malformed date becomes today in Toronto', () => {
  assert.equal(labelShipDate(undefined, at('2026-12-17T15:00:00Z')), '2026-12-17');
  assert.equal(labelShipDate('tomorrow', at('2026-12-17T15:00:00Z')), '2026-12-17');
  assert.equal(labelShipDate('2026-13-45', at('2026-12-17T15:00:00Z')), '2026-12-17');
});

test('"today" follows Toronto, not UTC (22:00 Toronto is already tomorrow in UTC)', () => {
  assert.equal(labelShipDate('2026-12-16', at('2026-12-17T03:00:00Z')), '2026-12-16'); // Toronto: 16 Dec 22:00
  assert.equal(labelShipDate('2026-12-15', at('2026-12-17T03:00:00Z')), '2026-12-16');
});

test('when the date has to be replaced, a Sunday becomes Monday', () => {
  assert.equal(labelShipDate('2026-12-01', at('2026-12-20T15:00:00Z')), '2026-12-21'); // 20 Dec 2026 is a Sunday
  assert.equal(labelShipDate('2026-12-20', at('2026-12-20T15:00:00Z')), '2026-12-20'); // still valid as booked, left alone
});

// ── Customs codes on an order whose label was rejected ────────────────────────
const fakeShipment = (over = {}) => {
  const s = {
    status: 'label_pending', labelFailure: 'rejected', labelFailureMessage: '10 Digit HTS Code Required', payment: { status: 'completed' },
    customsReview: { required: false },
    recipient: { country: 'US' }, selectedRate: { carrierName: 'UPS' },
    customsInvoice: { products: [{ hsCode: '9999.99' }] },
    saved: false, async save() { this.saved = true; },
    ...over,
  };
  return s;
};
const response = () => { const r = {}; r.json = (v) => { r.data = v; return r; }; return r; };
async function approve(shipment, codes) {
  stub(Shipment, 'findById', async () => shipment);
  const res = response(); let error;
  await approveCustoms({ params: { id: '507f1f77bcf86cd799439011' }, body: { codes }, user: { userId: 'admin1' } }, res, (e) => { error = e; });
  return { res, error };
}

test('staff can replace 9999.99 with a real 10-digit code on a rejected paid label', async () => {
  const s = fakeShipment();
  const { res, error } = await approve(s, ['6109.10.0004']);
  assert.equal(error, undefined);
  assert.equal(res.data.success, true);
  assert.equal(s.customsInvoice.products[0].hsCode, '6109.10.0004');
  assert.equal(s.customsInvoice.products[0].classificationSource, 'staff');
  assert.equal(s.labelFailureMessage, undefined);
  assert.equal(s.saved, true);
});

test('a US UPS order still needs 10 digits, and six digits are refused', async () => {
  const { error } = await approve(fakeShipment(), ['6109.10']);
  assert.equal(error.statusCode, 400);
  assert.match(error.message, /10 digits/);
});

test('an ordinary shipment (not in review, label not rejected) still cannot be edited here', async () => {
  for (const over of [{ status: 'paid' }, { labelFailure: 'uncertain' }, { payment: { status: 'pending' } }]) {
    const { error } = await approve(fakeShipment(over), ['6109.10.0004']);
    assert.equal(error.statusCode, 409, JSON.stringify(over));
  }
});

test('the original path still works: a shipment flagged for review', async () => {
  const s = fakeShipment({ status: 'paid', labelFailure: undefined, customsReview: { required: true } });
  const { res, error } = await approve(s, ['6109.10.0004']);
  assert.equal(error, undefined); assert.equal(res.data.success, true);
  assert.equal(s.customsReview.required, false);
});
