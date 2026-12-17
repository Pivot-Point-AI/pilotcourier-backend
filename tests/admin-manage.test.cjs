const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
process.env.JWT_SECRET = 'test-only-jwt-secret-not-used-anywhere-else-0123456789';
process.env.VERCEL = '1';
require('../dist/utils/logger').default.silent = true;
const User = require('../dist/models/User').default;
const ContactMessage = require('../dist/models/ContactMessage').default;
const manage = require('../dist/controllers/admin-manage.controller');
const contact = require('../dist/controllers/contact.controller');
const emailService = require('../dist/services/email.service').default;

const originals = [];
function stub(object, key, fn) { originals.push([object, key, object[key]]); object[key] = fn; }
afterEach(() => { while (originals.length) { const [o, k, v] = originals.pop(); o[k] = v; } });

const ID = '507f1f77bcf86cd799439011';
const OTHER = '507f1f77bcf86cd799439012';
const response = () => { const r = {}; r.status = (n) => { r.code = n; return r; }; r.json = (v) => { r.data = v; return r; }; return r; };
async function call(fn, req) { const res = response(); let error; await fn({ body: {}, headers: {}, params: {}, query: {}, ...req }, res, (e) => { error = e; }); return { res, error }; }
const lean = (v) => ({ lean: async () => v });

test('every new admin route is behind authenticate and requireAdmin', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/index.ts'), 'utf8');
  for (const route of ['inbox-counts', 'users/:id', 'users/:id/active', 'tickets', 'tickets/:userId/:ticketId', 'messages', 'messages/:id', 'adjustments', 'netparcel/orders/:orderId']) {
    const line = src.split('\n').find((l) => l.includes(`'/admin/${route}'`));
    assert.ok(line, route + ' is registered');
    assert.match(line, /authenticate, requireAdmin/, route + ' is admin only');
  }
});

test('a deactivation needs a real boolean, a valid id, and cannot target yourself', async () => {
  let r = await call(manage.setCustomerActive, { params: { id: 'nope' }, body: { isActive: false }, user: { userId: OTHER } });
  assert.equal(r.error.statusCode, 400);
  r = await call(manage.setCustomerActive, { params: { id: ID }, body: { isActive: 'false' }, user: { userId: OTHER } });
  assert.equal(r.error.statusCode, 400);
  r = await call(manage.setCustomerActive, { params: { id: ID }, body: { isActive: false }, user: { userId: ID } });
  assert.equal(r.error.statusCode, 400);
  assert.match(r.error.message, /your own account/);
});

test('deactivation only touches customers, never admins', async () => {
  let filter;
  stub(User, 'findOneAndUpdate', (f) => { filter = f; return lean({ isActive: false }); });
  const r = await call(manage.setCustomerActive, { params: { id: ID }, body: { isActive: false }, user: { userId: OTHER } });
  assert.equal(r.res.data.isActive, false);
  assert.equal(filter.role, 'customer');
  stub(User, 'findOneAndUpdate', () => lean(null));
  const missing = await call(manage.setCustomerActive, { params: { id: ID }, body: { isActive: true }, user: { userId: OTHER } });
  assert.equal(missing.error.statusCode, 404);
});

test('ticket updates accept only known statuses and whitelist what is written', async () => {
  let bad = await call(manage.updateTicket, { params: { userId: ID, ticketId: OTHER }, body: { status: 'deleted' } });
  assert.equal(bad.error.statusCode, 400);
  bad = await call(manage.updateTicket, { params: { userId: ID, ticketId: OTHER }, body: {} });
  assert.equal(bad.error.statusCode, 400);
  let update;
  stub(User, 'updateOne', async (f, u) => { update = u; return { matchedCount: 1 }; });
  const ok = await call(manage.updateTicket, { params: { userId: ID, ticketId: OTHER }, body: { status: 'closed', adminNote: '  Refunded  ', role: 'admin' } });
  assert.equal(ok.res.data.success, true);
  assert.deepEqual(Object.keys(update.$set).sort(), ['tickets.$.adminNote', 'tickets.$.handledAt', 'tickets.$.status', 'tickets.$.updatedAt']);
  assert.equal(update.$set['tickets.$.adminNote'], 'Refunded');
  stub(User, 'updateOne', async () => ({ matchedCount: 0 }));
  const missing = await call(manage.updateTicket, { params: { userId: ID, ticketId: OTHER }, body: { status: 'open' } });
  assert.equal(missing.error.statusCode, 404);
});

test('message updates validate status and note', async () => {
  let bad = await call(manage.updateMessage, { params: { id: ID }, body: { status: 'spam' } });
  assert.equal(bad.error.statusCode, 400);
  bad = await call(manage.updateMessage, { params: { id: 'x' }, body: { status: 'handled' } });
  assert.equal(bad.error.statusCode, 400);
  let set;
  stub(ContactMessage, 'findByIdAndUpdate', (id, u) => { set = u.$set; return lean({ _id: id }); });
  const ok = await call(manage.updateMessage, { params: { id: ID }, body: { status: 'handled', note: 'Called back' }, user: { userId: OTHER } });
  assert.equal(ok.res.data.success, true);
  assert.equal(set.status, 'handled'); assert.equal(set.handledBy, OTHER); assert.equal(set.note, 'Called back');
});

test('the contact form still answers the same way, and keeps a copy', async () => {
  const body = { name: 'Sam', email: 'sam@example.com', subject: 'Hello', message: 'Where is my parcel?' };
  let stored;
  stub(ContactMessage, 'create', async (doc) => { stored = doc; });
  stub(emailService, 'sendContactMessage', async () => {});
  let r = await call(contact.submitContact, { body });
  assert.equal(r.res.data.success, true);
  assert.equal(stored.emailSent, true);

  // e-mail failure: same 502 as before, but the message is still kept and flagged
  stub(emailService, 'sendContactMessage', async () => { throw new Error('smtp down'); });
  r = await call(contact.submitContact, { body });
  assert.equal(r.res.code, 502);
  assert.equal(stored.emailSent, false);

  // storing fails: the visitor must not notice
  stub(emailService, 'sendContactMessage', async () => {});
  stub(ContactMessage, 'create', async () => { throw new Error('db down'); });
  r = await call(contact.submitContact, { body });
  assert.equal(r.res.data.success, true);

  // bots (hidden field) are answered but nothing is stored
  stored = undefined; stub(ContactMessage, 'create', async (d) => { stored = d; });
  r = await call(contact.submitContact, { body: { ...body, website: 'http://spam' } });
  assert.equal(r.res.data.success, true); assert.equal(stored, undefined);
});

test('the netParcel order lookup needs a real order number and hides label documents', async () => {
  const carrier = require('../dist/services/netparcel.service').default;
  let r = await call(manage.getNetparcelOrder, { params: { orderId: 'abc' } });
  assert.equal(r.error.statusCode, 400);
  stub(carrier, 'getOrderRaw', async (id) => ({ order: { order_id: id, total_price: 14.8, billed_price: 20, documents: [{ base64_encoded_string: 'AAAA' }] } }));
  r = await call(manage.getNetparcelOrder, { params: { orderId: '9057441' } });
  assert.equal(r.res.data.netparcel.order.billed_price, 20);
  assert.equal(r.res.data.netparcel.order.documents, undefined);
});
