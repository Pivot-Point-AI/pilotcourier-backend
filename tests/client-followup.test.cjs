const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
process.env.VERCEL = '1';
require('../dist/utils/logger').default.silent = true;
const Shipment = require('../dist/models/Shipment').default;
const Adjustment = require('../dist/models/Adjustment').default;
const payments = require('../dist/services/payment.service');
const controller = require('../dist/controllers/adjustment.controller');
const labels = require('../dist/controllers/shipment.controller');
const customs = require('../dist/services/customs.service');
const carrier = require('../dist/services/netparcel.service').default;
const email = require('../dist/services/email.service').default;
const originals = [];
function stub(o,k,fn) { originals.push([o,k,o[k]]); o[k]=fn; }
afterEach(() => { while(originals.length) { const [o,k,v]=originals.pop(); o[k]=v; } });
test('adjustment adds exactly 20 percent with cent rounding and no minimum or business cap', () => {
  for (const [cost, total] of [[0.01,0.01],[1,1.2],[10.05,12.06],[10000,12000]]) assert.equal(controller.adjustmentAmount(cost), total);
  for (const bad of [0,-1,NaN,Infinity,'10',1.001]) assert.throws(() => controller.adjustmentAmount(bad));
});
test('unmatched products and customer-selected codes require review', () => {
  const rows = [{ description:'Ladies coat', hsCode:'6109100004', catalogueId:'forged' }];
  assert.equal(customs.classifyProducts(rows), true);
  assert.equal(rows[0].hsCode,'6109.10.0004');
  assert.equal(rows[0].classificationSource,'customer');
  assert.equal(rows[0].catalogueId,undefined);
});
test('catalogue derives hidden code on the server and enforces material and audience', () => {
  const item = {id:'test',name:'Test fixture',hsCode:'6109100004',material:'cotton',audience:'women'};
  customs.catalogue.push(item);
  try {
    const rows = [{catalogueId:'test',material:'cotton',audience:'women',hsCode:'9999999999'}];
    assert.equal(customs.classifyProducts(rows),false);
    assert.equal(rows[0].hsCode,'6109.10.0004');
    assert.equal(customs.classifyProducts([{catalogueId:'test',material:'leather'}]),true);
  } finally { customs.catalogue.pop(); }
});
test('customs review prevents any carrier booking after payment', async () => {
  stub(carrier,'createShipment',() => assert.fail('Carrier must not be called'));
  const shipment = { customsReview:{required:true} };
  assert.equal(await labels.generateLabelForShipment(shipment),false);
  assert.equal(shipment.status,'label_pending');
  assert.match(shipment.labelFailureMessage,/review/);
});
test('NetParcel HTTP rejection retains exact error array details', async () => {
  stub(carrier.client,'post',async () => { throw { response:{status:422,data:{errors:[{errorMessage:'Invalid pickup date'}]}} }; });
  await assert.rejects(carrier.createShipment({}), e => e.outcome === 'rejected' && e.message === 'Invalid pickup date');
});
const id='507f1f77bcf86cd799439011';
function shipment() { return { _id:id, shipmentNumber:'PC-1001', guestEmail:'customer@example.test', payment:{status:'completed',method:'stripe',stripeIntentId:'pi_booking',currency:'CAD'}, weightAdjustmentAgreement:{acceptedAt:new Date()}, parcels:[{weight:2,quantity:1,weightUnit:'kg'}] }; }
async function invoke(body={invoiceReference:'INV-1-LINE-1',carrierAmount:10,carrierWeight:'3 kg'}) {
  let status=200,data;
  await controller.chargeAdjustment({params:{id},body,user:{userId:'admin'}},{status(n){status=n;return this},json(v){data=v;return this}},e=>{status=e.statusCode||500;data={message:e.message};});
  return {status,data};
}
function setup(existing=null) {
  const s=shipment();
  stub(Shipment,'findById',() => ({select:async()=>s}));
  stub(Adjustment,'findOne',async()=>existing);
  stub(email,'sendOpsAlert',async()=>{});
  stub(email,'sendAdjustmentReceipt',async()=>{});
  stub(Adjustment,'create',async data=>({...data,_id:'adj1',status:'processing',save:async()=>{}}));
  return s;
}
test('charge uses saved original card off-session with durable invoice idempotency', async () => {
  setup();
  stub(payments.stripe.paymentIntents,'retrieve',async()=>({customer:'cus1',payment_method:'pm1',setup_future_usage:'off_session'}));
  stub(payments.stripe.paymentIntents,'create',async(p,o)=>{assert.equal(p.amount,1200);assert.equal(p.off_session,true);assert.equal(p.payment_method,'pm1');assert.equal(o.idempotencyKey,'adjustment-adj1');return{id:'pi_adj',status:'succeeded'};});
  assert.equal((await invoke()).status,200);
});
test('repeat click on completed invoice never charges again', async () => {
  setup({status:'succeeded',amount:12,carrierWeight:'3 kg',emailedAt:new Date()});
  stub(payments.stripe.paymentIntents,'create',()=>assert.fail('duplicate charge'));
  assert.equal((await invoke()).status,200);
});
test('unknown provider outcome cannot be blindly charged again', async () => {
  setup({status:'needs_attention',amount:12,carrierWeight:'3 kg'});
  stub(payments.stripe.paymentIntents,'create',()=>assert.fail('duplicate charge'));
  assert.equal((await invoke()).status,409);
});
test('old bookings without consent cannot be charged', async () => {
  const s=setup();s.weightAdjustmentAgreement=undefined;
  stub(payments.stripe.paymentIntents,'create',()=>assert.fail('charge without consent'));
  assert.equal((await invoke()).status,409);
});

test('public bookings default closed for guests and signed-in customers while approved testers and staff retain access', async () => {
  const access = require('../dist/utils/booking-access');
  const User = require('../dist/models/User').default;
  const saved = Object.fromEntries(['LIVE_BOOKINGS_ENABLED','GUEST_CHECKOUT_ENABLED','GUEST_CHECKOUT_TEST_EMAILS'].map(k=>[k,process.env[k]]));
  try {
    delete process.env.LIVE_BOOKINGS_ENABLED;
    process.env.GUEST_CHECKOUT_ENABLED='testers';
    process.env.GUEST_CHECKOUT_TEST_EMAILS='approved@example.test';
    stub(User,'findById',()=>({select:async()=>({email:'public@example.test',role:'customer',isActive:true})}));
    assert.equal(access.liveBookingsEnabled(),false);
    await assert.rejects(access.assertBookingAccess('customer'),{statusCode:403});
    await assert.rejects(access.assertBookingAccess(undefined,'public@example.test'),{statusCode:403});
    await access.assertBookingAccess(undefined,'approved@example.test');
    User.findById=()=>({select:async()=>({email:'approved@example.test',role:'customer',isActive:true})});
    await access.assertBookingAccess('tester');
    User.findById=()=>({select:async()=>({role:'admin',isActive:true})});
    await access.assertBookingAccess('admin');
    process.env.LIVE_BOOKINGS_ENABLED='true';
    await access.assertBookingAccess('customer');
  } finally { for(const [k,v] of Object.entries(saved)) { if(v===undefined)delete process.env[k]; else process.env[k]=v; } }
});
