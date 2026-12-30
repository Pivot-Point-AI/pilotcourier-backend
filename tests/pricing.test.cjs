const assert = require('node:assert/strict');
const { test } = require('node:test');
const { shippingCharge, hasLowerMinimumMarkup } = require('../dist/utils/pricing');

delete process.env.SHIPPING_MARKUP_PERCENT;
delete process.env.SHIPPING_MIN_MARKUP;
delete process.env.SHIPPING_MIN_MARKUP_DOMESTIC;

test('domestic charge is NetParcel rate + MAX($10, 20% of the rate)', () => {
  assert.equal(shippingCharge(37.48, true), 47.48);    // 20% = 7.50 -> $10 minimum (client example)
  assert.equal(shippingCharge(101.17, true), 121.4);   // 20% = 20.23 -> 20% (client example)
  assert.equal(shippingCharge(21.21, true), 31.21);    // envelope example
  assert.equal(shippingCharge(50, true), 60);          // 20% = 10 exactly
  assert.equal(shippingCharge(49.99, true), 59.99);    // 20% = 9.998 -> minimum applies
  assert.equal(shippingCharge(100, true), 120);
});

test('international charge keeps the $15 minimum (client examples)', () => {
  assert.equal(shippingCharge(28.34), 43.34);          // 20% = 5.67 -> $15
  assert.equal(shippingCharge(41.41), 56.41);          // 20% = 8.28 -> $15
  assert.equal(shippingCharge(57.0), 72);              // 20% = 11.40 -> $15
  assert.equal(shippingCharge(76.1), 91.32);           // 20% = 15.22 -> 20%
  assert.equal(shippingCharge(28.34, false), 43.34);
});

test('the $10 minimum covers Canada and the USA; everything else is international', () => {
  for (const [from, to] of [['CA', 'CA'], ['ca', ' CA '], ['CA', 'US'], ['US', 'CA'], ['US', 'US']]) {
    assert.equal(hasLowerMinimumMarkup(from, to), true, `${from}-${to}`);
  }
  for (const [from, to] of [['CA', 'GB'], ['US', 'MX'], ['GB', 'CA'], ['GB', 'GB'], [undefined, 'CA'], ['CA', '']]) {
    assert.equal(hasLowerMinimumMarkup(from, to), false, `${from}-${to}`);
  }
});

test('domestic minimum can be overridden by environment', () => {
  process.env.SHIPPING_MIN_MARKUP_DOMESTIC = '4';
  assert.equal(shippingCharge(10, true), 14);
  process.env.SHIPPING_MIN_MARKUP_DOMESTIC = 'junk';
  assert.equal(shippingCharge(10, true), 20);          // invalid -> falls back to $10
  delete process.env.SHIPPING_MIN_MARKUP_DOMESTIC;
});

test('charge is NetParcel rate + MAX($15, 20% of the rate)', () => {
  assert.equal(shippingCharge(10), 25);          // 20% = 2 -> $15 minimum markup
  assert.equal(shippingCharge(50), 65);          // 20% = 10 -> $15 minimum markup
  assert.equal(shippingCharge(74.99), 89.99);    // 20% = 14.998 -> minimum applies
  assert.equal(shippingCharge(75), 90);          // 20% = 15.00 exactly
  assert.equal(shippingCharge(75.05), 90.06);    // just above the minimum, rounded to cents
  assert.equal(shippingCharge(100), 120);
  assert.equal(shippingCharge(328.1), 393.72);
  assert.equal(shippingCharge(1642.28), 1970.74);
});

test('charge is never below the NetParcel rate', () => {
  for (const rate of [0, 0.01, 5, 14.99, 15, 74.99, 75, 99.99, 250, 1885.41]) {
    assert.ok(shippingCharge(rate) >= rate, `rate ${rate}`);
  }
});

test('percent and minimum can be overridden by environment', () => {
  process.env.SHIPPING_MARKUP_PERCENT = '50';
  process.env.SHIPPING_MIN_MARKUP = '5';
  assert.equal(shippingCharge(8), 13);   // 50% = 4 -> $5 minimum
  assert.equal(shippingCharge(40), 60);  // 50% = 20
  process.env.SHIPPING_MARKUP_PERCENT = 'junk';
  process.env.SHIPPING_MIN_MARKUP = '-3';
  assert.equal(shippingCharge(100), 120); // invalid values fall back to 20% / $15
  delete process.env.SHIPPING_MARKUP_PERCENT;
  delete process.env.SHIPPING_MIN_MARKUP;
});
