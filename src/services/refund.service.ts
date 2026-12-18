import Stripe from 'stripe';
import axios from 'axios';
import Shipment, { IShipment } from '../models/Shipment';
import { stripe, toMinorUnits, paypalAmount } from './payment.service';
import { paypalBase, paypalHeaders } from './paypal';
import logger from '../utils/logger';

/**
 * Money going back to a customer, and unpaid payments that must never be allowed to succeed later.
 * Every Stripe/PayPal call here carries an idempotency key, so a retry or a double click can never refund twice.
 */

// The site's own host (from FRONTEND_URL). It is stamped on every payment intent this site creates, so a server
// only ever refunds payments that belong to it: the same Stripe account can be shared with another environment
// (for example a developer's computer) whose bookings this server knows nothing about.
export const ownOrigin = (): string => {
  try { return new URL(process.env.FRONTEND_URL || '').host.toLowerCase(); } catch { return ''; }
};
export const intentBelongsToThisSite = (pi: Pick<Stripe.PaymentIntent, 'metadata'>): boolean => {
  const origin = String(pi.metadata?.origin || '').toLowerCase();
  const mine = ownOrigin();
  return !origin || !mine || origin === mine;
};

export type IntentOutcome = 'cancelled' | 'succeeded' | 'processing' | 'gone';
const CANCELLABLE = new Set(['requires_payment_method', 'requires_confirmation', 'requires_action', 'requires_capture']);

/** Stops an unpaid card payment from ever succeeding. Tells the caller if it was paid (or is being paid) meanwhile. */
export async function closePaymentIntent(intentId: string): Promise<IntentOutcome> {
  try {
    const pi = await stripe.paymentIntents.retrieve(intentId);
    if (pi.status === 'succeeded') return 'succeeded';
    if (pi.status === 'canceled') return 'cancelled';
    if (pi.status === 'processing') return 'processing';
    if (CANCELLABLE.has(pi.status)) {
      try {
        await stripe.paymentIntents.cancel(intentId);
        return 'cancelled';
      } catch (error) {
        // It may have succeeded between the two calls.
        const again = await stripe.paymentIntents.retrieve(intentId);
        if (again.status === 'succeeded') return 'succeeded';
        if (again.status === 'processing') return 'processing';
        if (again.status === 'canceled') return 'cancelled';
        throw error;
      }
    }
    return 'cancelled';
  } catch (error: any) {
    if (error?.code === 'resource_missing') return 'gone';
    throw error;
  }
}

export interface RefundResult { id: string; amount: number }

export async function refundStripeIntent(intentId: string, amount: number | undefined, currency: string, key: string, note: string): Promise<RefundResult> {
  const params: Stripe.RefundCreateParams = { payment_intent: intentId, reason: 'requested_by_customer', metadata: { note: note.slice(0, 300) } };
  if (amount !== undefined) params.amount = toMinorUnits(amount, currency);
  const refund = await stripe.refunds.create(params, { idempotencyKey: key });
  return { id: refund.id, amount: refund.amount };
}

export async function refundPayPalOrder(orderId: string, amount: number | undefined, currency: string, key: string): Promise<RefundResult> {
  const headers = await paypalHeaders();
  const order = await axios.get(`${paypalBase()}/v2/checkout/orders/${encodeURIComponent(orderId)}`, { headers, timeout: 15000 });
  const captureId = order.data?.purchase_units?.[0]?.payments?.captures?.[0]?.id;
  if (!captureId) throw new Error('PayPal capture not found for this order.');
  const body = amount === undefined ? {} : { amount: { currency_code: currency, value: paypalAmount(amount, currency) } };
  const refund = await axios.post(`${paypalBase()}/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, body,
    { headers: { ...headers, 'PayPal-Request-Id': key }, timeout: 15000 });
  return { id: String(refund.data?.id || ''), amount: Number(refund.data?.amount?.value ?? amount ?? 0) };
}

/**
 * Refunds part or all of what the customer paid for a shipment, to the original payment method, and records it on
 * the shipment (not saved here). Throws if the provider refuses, so the caller can flag it for staff.
 */
export async function refundShipmentPayment(shipment: IShipment, amount: number, note: string): Promise<RefundResult> {
  const cents = Math.round(amount * 100);
  if (!(cents > 0)) throw new Error('Nothing to refund.');
  if (amount > shipment.payment.amount + 0.001) throw new Error('Refund is larger than the payment.');
  const key = `refund-${shipment._id}-${cents}`;
  const full = cents >= Math.round(shipment.payment.amount * 100);
  let result: RefundResult;
  if (shipment.payment.method === 'stripe' && (shipment.payment.stripeIntentId || shipment.payment.transactionId)) {
    result = await refundStripeIntent((shipment.payment.stripeIntentId || shipment.payment.transactionId) as string,
      full ? undefined : amount, shipment.payment.currency, key, note);
  } else if (shipment.payment.method === 'paypal' && shipment.payment.paypalOrderId) {
    result = await refundPayPalOrder(shipment.payment.paypalOrderId, full ? undefined : amount, shipment.payment.currency, key);
  } else {
    throw new Error(`No automatic refund is available for payment method "${shipment.payment.method || 'unknown'}".`);
  }
  shipment.payment.refundId = result.id;
  shipment.payment.refundedAmount = amount;
  if (full) shipment.payment.status = 'refunded';
  logger.info(`Refunded ${amount} ${shipment.payment.currency} for shipment ${shipment._id} (${result.id}).`);
  return result;
}

/** A card payment arrived for a booking that cannot be fulfilled (deleted, cancelled, or already paid another way). */
export async function refundOrphanIntent(pi: Stripe.PaymentIntent, why: string): Promise<RefundResult | null> {
  // Only a payment explicitly stamped with this site's own host is refunded automatically. A payment with no stamp
  // may belong to another environment on the same Stripe account, so staff are told instead.
  const mine = ownOrigin();
  if (!mine || String(pi.metadata?.origin || '').toLowerCase() !== mine) return null;
  const refund = await refundStripeIntent(pi.id, undefined, pi.currency, `orphan-${pi.id}`, why);
  logger.error(`Refunded payment ${pi.id} (${(pi.amount / 100).toFixed(2)} ${pi.currency.toUpperCase()}) because ${why}.`);
  return refund;
}

/**
 * A same-day cancellation owed in full is refunded without waiting for staff when nothing can still be used:
 * either the carrier never produced an order, or netParcel has just confirmed the order CANCELLED, which voids the
 * label with the carrier (JSON API guide, "The Cancel Request"). An unclear carrier answer, or a tracking number
 * without a carrier order to cancel, stays with staff. Set AUTO_REFUND_UNUSED_SAME_DAY=false to switch this off.
 */
export function isAutoRefundableCancellation(
  shipment: IShipment, decision: { refundAmount: number; needsReview: boolean }, carrierConfirmedCancel = false,
): boolean {
  if (process.env.AUTO_REFUND_UNUSED_SAME_DAY === 'false') return false;
  if (shipment.payment.status !== 'completed' || shipment.payment.refundId) return false;
  if (decision.needsReview || !(decision.refundAmount > 0) || shipment.labelFailure === 'uncertain') return false;
  if (shipment.netparcelOrderId) return carrierConfirmedCancel;
  return !shipment.trackingNumber;
}

/** Refunds a just-cancelled shipment the way staff would. Never throws: on any failure staff are left to do it by hand. */
export async function autoRefundCancelledShipment(shipmentId: unknown, amount: number, carrierConfirmedCancel = false): Promise<'refunded' | 'failed'> {
  const why = carrierConfirmedCancel ? 'the carrier confirmed the cancellation' : 'no label or carrier order existed';
  const claimed = await Shipment.findOneAndUpdate(
    { _id: shipmentId, status: 'cancelled', 'payment.status': 'completed', 'payment.refundId': { $exists: false } },
    { $set: { 'payment.refundId': 'in-progress' } }, { new: true });
  if (!claimed) return 'failed';
  try {
    await refundShipmentPayment(claimed, amount, `Automatic refund: cancelled the day it was booked, ${why} (${claimed.shipmentNumber})`);
    if (claimed.cancellation) {
      claimed.cancellation.processedAt = new Date();
      claimed.cancellation.needsReview = false;
      claimed.cancellation.notes = `${claimed.cancellation.notes || ''} Refunded automatically: ${why}.`.trim();
    }
    claimed.statusHistory.push({ status: claimed.status, timestamp: new Date(),
      note: `Refund of ${amount.toFixed(2)} ${claimed.payment.currency} paid automatically (same-day cancellation, ${why})` });
    await claimed.save();
    return 'refunded';
  } catch (error: any) {
    await Shipment.updateOne({ _id: shipmentId, 'payment.refundId': 'in-progress' }, { $unset: { 'payment.refundId': '' } });
    logger.error(`Automatic refund failed for shipment ${shipmentId}: ${error?.message || error}`);
    return 'failed';
  }
}
