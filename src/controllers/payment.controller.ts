import { Request, Response, NextFunction } from 'express';
import Stripe from 'stripe';
import axios from 'axios';
import Shipment from '../models/Shipment';
import { payableShipment, requestError } from '../utils/shipment-access';
import { intentOwnerMarker } from '../utils/guest';
import { stripe, toMinorUnits, paypalAmount, requirePayable, checkStripeIntent, checkPayPalCapture, settlePayment } from '../services/payment.service';
import logger from '../utils/logger';
import { paypalBase, paypalHeaders } from '../services/paypal';
import { ownOrigin, intentBelongsToThisSite, refundOrphanIntent } from '../services/refund.service';

async function reserveMethod(shipment: any, method: 'stripe' | 'paypal') {
  requirePayable(shipment);
  const reserved = await Shipment.findOneAndUpdate({ _id: shipment._id, status: 'pending_payment',
    'payment.status': 'pending', $or: [{ 'payment.method': { $exists: false } }, { 'payment.method': method }],
  }, { $set: { 'payment.method': method } }, { new: true });
  if (!reserved) throw requestError(409, 'This booking already has a different payment method or is no longer payable.');
  return reserved;
}
export const createStripeIntent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // Card payment is open to the signed-in owner and to the holder of a guest shipment's token.
    const shipment = await reserveMethod(await payableShipment(req, req.body.shipmentId), 'stripe');
    const pi = shipment.payment.stripeIntentId
      ? await stripe.paymentIntents.retrieve(shipment.payment.stripeIntentId)
      : await stripe.paymentIntents.create({
        amount: toMinorUnits(shipment.payment.amount, shipment.payment.currency), currency: shipment.payment.currency.toLowerCase(),
        metadata: { shipmentId: String(shipment._id), userId: intentOwnerMarker(shipment), shipmentNumber: shipment.shipmentNumber, origin: ownOrigin() },
        payment_method_types: ['card'],
      }, { idempotencyKey: `shipment-${shipment._id}-stripe` });
    // An unpaid intent created before the switch may still offer other Stripe methods.
    if (pi.payment_method_types.some(type => type !== 'card')) {
      if (!['requires_payment_method', 'requires_confirmation'].includes(pi.status)) {
        throw requestError(409, 'This payment is already in progress. Contact support before starting another payment.');
      }
      await stripe.paymentIntents.update(pi.id, { payment_method_types: ['card'] });
    }
    const bound = await Shipment.updateOne({ _id: shipment._id, status: 'pending_payment', 'payment.status': 'pending' }, { $set: { 'payment.stripeIntentId': pi.id } });
    if (bound.matchedCount !== 1) throw requestError(409, 'Shipment is no longer awaiting payment.');
    res.json({ success: true, clientSecret: pi.client_secret, intentId: pi.id, amount: shipment.payment.amount, currency: shipment.payment.currency });
  } catch (error) { next(error); }
};
/** Tells the support inbox about a payment that needs a person. Never throws. */
async function alertOps(subject: string, lines: string[]) {
  try { await (await import('../services/email.service')).default.sendOpsAlert(subject, lines); }
  catch (error) { logger.warn('Ops alert email failed', error); }
}

/**
 * A card payment succeeded. Settle the booking it belongs to; if that booking cannot be fulfilled (deleted,
 * cancelled, or paid another way) give the money back instead of keeping it, and tell staff either way.
 */
export async function handleSucceededIntent(pi: Stripe.PaymentIntent): Promise<'ignored' | 'settled' | 'refunded' | 'needs_staff'> {
  // The same Stripe account can serve other environments (a developer's computer). Their payments are not ours.
  if (!intentBelongsToThisSite(pi)) return 'ignored';
  const shipmentId = pi.metadata?.shipmentId || '';
  if (!/^[a-f\d]{24}$/i.test(shipmentId)) return 'ignored';
  const money = `${(pi.amount_received / 100).toFixed(2)} ${pi.currency.toUpperCase()}`;
  const shipment = await Shipment.findById(shipmentId);
  let reason = '';
  if (!shipment) reason = 'the booking no longer exists';
  else if (shipment.payment.stripeIntentId !== pi.id && shipment.payment.transactionId !== pi.id) reason = 'the booking is tied to a different payment';
  else if (shipment.status === 'cancelled') reason = 'the booking was cancelled before the payment arrived';
  else if (shipment.payment.status === 'completed' && shipment.payment.transactionId !== pi.id) reason = 'the booking was already paid another way';
  if (!reason && shipment) {
    if (!checkStripeIntent(pi, shipment).ok) reason = 'the payment does not match the booking';
    else {
      try { await settlePayment(shipment, 'stripe', pi.id); return 'settled'; }
      catch (error: any) {
        // Another request may have settled it a moment ago: that is a success, not a failure.
        const now = await Shipment.findById(shipmentId);
        if (now?.payment.status === 'completed' && now.payment.transactionId === pi.id) return 'settled';
        if (error?.statusCode !== 409 && error?.status !== 409) throw error;
        reason = 'the booking could no longer be paid';
      }
    }
  }
  try {
    // Refunds are done by staff by default. Automatic refunding of such a payment is opt-in.
    const refund = process.env.AUTO_REFUND_ORPHAN_PAYMENTS === 'true' ? await refundOrphanIntent(pi, reason) : null;
    if (refund) {
      await alertOps(`Payment refunded automatically (${money})`, [`Payment ${pi.id} for booking ${shipmentId} was refunded in full because ${reason}.`, `Refund ${refund.id}.`]);
      return 'refunded';
    }
  } catch (error) {
    logger.error(`Automatic refund of ${pi.id} failed`, error);
  }
  await alertOps(`Payment needs review (${money})`, [`Payment ${pi.id} for booking ${shipmentId} arrived but ${reason}.`, 'Please review it in Stripe and refund it if the booking cannot go ahead.']);
  return 'needs_staff';
}

export const stripeWebhook = async (req: Request, res: Response) => {
  // Never verify against an empty secret: a signature computed with '' would pass. Refuse instead.
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!webhookSecret) {
    logger.error('STRIPE_WEBHOOK_SECRET is not set; rejecting Stripe webhook.');
    return res.status(503).json({ success: false, message: 'Webhook is not configured.' });
  }
  let event: Stripe.Event;
  try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'] as string, webhookSecret); }
  catch { return res.status(400).json({ success: false, message: 'Invalid webhook signature.' }); }
  try {
    if (event.type === 'payment_intent.succeeded') await handleSucceededIntent(event.data.object as Stripe.PaymentIntent);
    return res.json({ received: true });
  } catch (error) {
    logger.error('Webhook processing failed', error);
    return res.status(500).json({ success: false, message: 'Webhook processing failed.' });
  }
};
export const createPayPalOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const payable = await payableShipment(req, req.body.shipmentId);
    // A capture response can be lost after settlement. Let that customer resume confirmation safely.
    if (payable.payment.status === 'completed' && payable.payment.method === 'paypal' && payable.payment.paypalOrderId) {
      res.json({ success: true, orderId: payable.payment.paypalOrderId, orderStatus: 'COMPLETED', amount: payable.payment.amount, currency: payable.payment.currency });
      return;
    }
    const shipment = await reserveMethod(payable, 'paypal');
    const headers = await paypalHeaders();
    const order = shipment.payment.paypalOrderId
      ? await axios.get(`${paypalBase()}/v2/checkout/orders/${encodeURIComponent(shipment.payment.paypalOrderId)}`, { headers, timeout: 15000 })
      : await axios.post(`${paypalBase()}/v2/checkout/orders`, {
        intent: 'CAPTURE', purchase_units: [{ reference_id: shipment.shipmentNumber, custom_id: String(shipment._id),
          amount: { currency_code: shipment.payment.currency, value: paypalAmount(shipment.payment.amount, shipment.payment.currency) },
          description: `Pilot Courier ${shipment.shipmentNumber}` }],
      }, { headers: { ...headers, 'PayPal-Request-Id': `pc-${shipment._id}` }, timeout: 15000 });
    const bound = await Shipment.updateOne({ _id: shipment._id, status: 'pending_payment', 'payment.status': 'pending' }, { $set: { 'payment.paypalOrderId': order.data.id } });
    if (bound.matchedCount !== 1) throw requestError(409, 'Shipment is no longer awaiting payment.');
    res.json({ success: true, orderId: order.data.id, orderStatus: order.data.status, amount: shipment.payment.amount, currency: shipment.payment.currency });
  } catch (error) { next(error); }
};
export const capturePayPalOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const shipment = await payableShipment(req, req.body.shipmentId);
    const { orderId } = req.body;
    if (typeof orderId !== 'string' || orderId !== shipment.payment.paypalOrderId) throw requestError(400, 'Payment does not belong to this shipment.');
    if (shipment.payment.status !== 'completed') requirePayable(shipment);
    const headers = await paypalHeaders();
    const url = `${paypalBase()}/v2/checkout/orders/${encodeURIComponent(orderId)}`;
    let { data } = await axios.get(url, { headers, timeout: 15000 });
    const unit = data?.purchase_units?.[0];
    if (data?.id !== orderId || data.purchase_units?.length !== 1 || unit?.custom_id !== String(shipment._id) ||
      unit?.reference_id !== shipment.shipmentNumber || unit?.amount?.currency_code !== shipment.payment.currency ||
      Number(unit?.amount?.value) !== shipment.payment.amount) throw requestError(400, 'Payment verification failed.');
    if (data.status !== 'COMPLETED') {
      if (data.status !== 'APPROVED') throw requestError(400, 'PayPal payment has not been approved.');
      ({ data } = await axios.post(`${url}/capture`, {}, { headers: { ...headers, 'PayPal-Request-Id': `capture-${shipment._id}` }, timeout: 15000 }));
    }
    if (!checkPayPalCapture(data, shipment).ok) throw requestError(400, 'Payment verification failed.');
    const settled = await settlePayment(shipment, 'paypal', orderId);
    const releaseLabel = !!settled.userId && String(settled.userId) === (req as any).user?.userId;
    res.json({ success: true, ...(releaseLabel ? {} : { claimRequired: true }), shipment: {
      shipmentNumber: settled.shipmentNumber, trackingNumber: settled.trackingNumber, status: settled.status,
      ...(releaseLabel ? { labelUrl: settled.labelUrl, labelBase64: settled.labelBase64 ? `data:application/pdf;base64,${settled.labelBase64}` : null } : {}),
    } });
  } catch (error) { next(error); }
};
