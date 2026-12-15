import { Request, Response, NextFunction } from 'express';
import axios from 'axios';
import Shipment from '../models/Shipment';
import User from '../models/User';
import Adjustment from '../models/Adjustment';
import { stripe, toMinorUnits, paypalAmount } from '../services/payment.service';
import { paypalBase, paypalHeaders } from '../services/paypal';
import email from '../services/email.service';
import { requestError } from '../utils/shipment-access';

export function adjustmentAmount(cost: number): number {
  if (!Number.isFinite(cost) || cost <= 0 || Math.round(cost * 100) / 100 !== cost) throw requestError(400, 'Enter the carrier adjustment in dollars and cents.');
  return Math.round(Math.round(cost * 100) * 120 / 100) / 100;
}
export const chargeAdjustment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) throw requestError(400, 'Invalid shipment.');
    const shipment = await Shipment.findById(req.params.id).select('+payment.paypalVaultId');
    if (!shipment || shipment.payment.status !== 'completed') throw requestError(409, 'A paid booking is required.');
    if (!shipment.weightAdjustmentAgreement?.acceptedAt) throw requestError(409, 'This booking has no recorded adjustment agreement.');
    const { invoiceReference, carrierWeight, carrierAmount } = req.body;
    if (typeof invoiceReference !== 'string' || !invoiceReference.trim() || invoiceReference.length > 120 || typeof carrierWeight !== 'string' || !carrierWeight.trim() || carrierWeight.length > 100) throw requestError(400, 'Enter the carrier invoice line reference and carrier weight with its unit.');
    const amount = adjustmentAmount(carrierAmount);
    toMinorUnits(amount, shipment.payment.currency);
    let adjustment = await Adjustment.findOne({ shipmentId: shipment._id, invoiceReference: invoiceReference.trim() });
    if (adjustment && (adjustment.amount !== amount || adjustment.carrierWeight !== carrierWeight.trim())) throw requestError(409, 'This invoice line already has different recorded details.');
    if (adjustment && adjustment.status !== 'succeeded') throw requestError(409, `This invoice line is ${adjustment.status}. Check its payment before attempting another charge.`);
    if (!adjustment) {
      const bookedWeight = shipment.parcels.map(p => `${p.weight * (p.quantity || 1)} ${p.weightUnit}`).join(' + ');
      try { adjustment = await Adjustment.create({ shipmentId: shipment._id, invoiceReference: invoiceReference.trim(), carrierAmount, amount, currency: shipment.payment.currency, bookedWeight, carrierWeight: carrierWeight.trim(), adminId: (req as any).user.userId }); }
      catch (e: any) { if (e.code === 11000) throw requestError(409, 'This invoice line is already being processed.'); throw e; }
      try {
        if (shipment.payment.method === 'stripe' && shipment.payment.stripeIntentId) {
          const original = await stripe.paymentIntents.retrieve(shipment.payment.stripeIntentId);
          if (!original.customer || !original.payment_method || original.setup_future_usage !== 'off_session') throw requestError(409, 'The original card was not saved for later charges.');
          const intent = await stripe.paymentIntents.create({ amount: toMinorUnits(amount, shipment.payment.currency), currency: shipment.payment.currency.toLowerCase(), customer: typeof original.customer === 'string' ? original.customer : original.customer.id, payment_method: typeof original.payment_method === 'string' ? original.payment_method : original.payment_method.id, confirm: true, off_session: true, metadata: { adjustmentId: String(adjustment._id) }, description: `Pilot Courier weight adjustment ${shipment.shipmentNumber}` }, { idempotencyKey: `adjustment-${adjustment._id}` });
          adjustment.providerId = intent.id;
          adjustment.status = intent.status === 'succeeded' ? 'succeeded' : 'needs_attention';
        } else if (shipment.payment.method === 'paypal' && shipment.payment.paypalVaultId) {
          const result = await axios.post(`${paypalBase()}/v2/checkout/orders`, { intent: 'CAPTURE', purchase_units: [{ amount: { currency_code: shipment.payment.currency, value: paypalAmount(amount, shipment.payment.currency) }, description: `Pilot Courier weight adjustment ${shipment.shipmentNumber}` }], payment_source: { paypal: { vault_id: shipment.payment.paypalVaultId, stored_credential: { payment_initiator: 'MERCHANT', payment_type: 'UNSCHEDULED', usage: 'SUBSEQUENT' } } } }, { headers: { ...await paypalHeaders(), 'PayPal-Request-Id': `adj-${adjustment._id}` }, timeout: 15000 });
          adjustment.providerId = result.data.id;
          const capture = result.data.purchase_units?.[0]?.payments?.captures?.[0];
          adjustment.status = result.data.status === 'COMPLETED' && capture?.status === 'COMPLETED' && capture.amount?.currency_code === shipment.payment.currency && Number(capture.amount?.value) === amount ? 'succeeded' : 'needs_attention';
        } else throw requestError(409, 'This payment method has no saved authorization for a later charge.');
      } catch (e: any) {
        adjustment.status = e.statusCode === 409 ? 'unavailable' : 'needs_attention';
        adjustment.reason = String(e.statusCode === 409 ? e.message : 'Payment could not be confirmed. Check the provider before retrying.');
      }
      await adjustment.save();
    }
    if (adjustment.status !== 'succeeded') {
      await email.sendOpsAlert(`Weight adjustment needs attention for ${shipment.shipmentNumber}`, [adjustment.reason || 'Check the payment provider.', `Adjustment ${adjustment._id}`]);
      return res.status(409).json({ success: false, message: adjustment.reason || 'Payment needs attention. Check the provider.', adjustment });
    }
    if (!adjustment.emailedAt) {
      const owner = shipment.userId ? await User.findById(shipment.userId).select('email') : null;
      const to = owner?.email || shipment.guestEmail;
      if (to) { try { await email.sendAdjustmentReceipt(to, shipment.shipmentNumber, adjustment.bookedWeight || '', adjustment.carrierWeight || '', amount, shipment.payment.currency); adjustment.emailedAt = new Date(); await adjustment.save(); } catch { /* Durable receipt job retries within the hour. */ } }
    }
    res.json({ success: true, message: 'Adjustment charged.', adjustment });
  } catch (error) { next(error); }
};
