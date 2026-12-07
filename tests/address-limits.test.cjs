// Regression tests for the Dec 2026 audit finding: regexes over long address text stalled the single-threaded API.
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = 'test-only-jwt-secret-not-used-anywhere-else-0123456789';
process.env.VERCEL = '1';
require('../dist/utils/logger').default.silent = true;

const { getRates, overlongAddressField } = require('../dist/controllers/shipment.controller');

const base = {
  originCountry: 'CA', originPostal: 'M5V 3L9', originProvince: 'ON', originCity: 'Toronto',
  destinationCountry: 'CA', destinationPostal: 'T2P 1J9', destinationProvince: 'AB', destinationCity: 'Calgary',
  weight: 2, length: 25, width: 20, height: 15, weightUnit: 'kg', dimensionUnit: 'cm',
};

const call = async (body) => {
  const out = { status: 200, body: undefined };
  const res = { status(c) { out.status = c; return this; }, json(d) { out.body = d; return this; } };
  const started = Date.now();
  await getRates({ body, headers: {} }, res, (e) => { throw e; });
  out.ms = Date.now() - started;
  return out;
};

test('overlongAddressField accepts normal address text and flags oversized or non-text values', () => {
  assert.equal(overlongAddressField(base), null);
  assert.equal(overlongAddressField({ ...base, originStreet: '290 Bremner Blvd', destinationStreet2: 'Suite 400' }), null);
  assert.equal(overlongAddressField({ ...base, originStreet: 'x'.repeat(201) }), 'originStreet');
  assert.equal(overlongAddressField({ ...base, destinationCity: 'y'.repeat(151) }), 'destinationCity');
  assert.equal(overlongAddressField({ ...base, originName: { $ne: '' } }), 'originName');
  assert.equal(overlongAddressField({ ...base, destinationEmail: ['a@b.co'] }), 'destinationEmail');
});

test('getRates rejects a huge street or city at once instead of running regexes over it', async () => {
  for (const patch of [
    { originStreet: 'box' + ' '.repeat(200000) },
    { destinationStreet2: 'box' + ' '.repeat(200000) },
    { originCity: 'a' + ' '.repeat(200000) },
    { destinationCity: 'a' + ' '.repeat(200000) },
  ]) {
    const r = await call({ ...base, ...patch });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /too long|not text/i);
    assert.ok(r.ms < 250, `rejected in ${r.ms} ms`);
  }
});

test('P.O. Box check still catches boxes, including spaced and numbered forms', async () => {
  // These are all rejected before any request to NetParcel is made.
  for (const street of ['PO Box 12', 'P.O. Box 12', 'box #12', 'box # 12', 'box' + ' '.repeat(100) + '#  7']) {
    const r = await call({ ...base, originStreet: street });
    assert.equal(r.status, 400, street);
    assert.match(r.body.message, /P\.O\. Box/, street);
    assert.ok(r.ms < 250, `${r.ms} ms`);
  }
});
