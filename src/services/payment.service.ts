import Stripe from 'stripe';
import User from '../models/User';
import Shipment, { IShipment } from '../models/Shipment';
import { requestError } from '../utils/shipment-access';
import logger from '../utils/logger';
import { RECOVERY_TOKEN_DAYS, MAX_RECOVERY_TOKENS, hashToken, newToken, intentOwnerMarker, recoveryUrl } from '../utils/guest';

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_placeholder', { apiVersion: '2024-04-10' as any });
// Stripe amounts use currency minor units, including its ISK/UGX compatibility rules.
// https://docs.stripe.com/currencies
export function toMinorUnits(amount: number, currency = 'CAD'): number {
  const code = currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(code) || !Number.isFinite(amount) || amount <= 0) {
    throw requestError(400, 'Invalid payment amount or currency.');
  }
  const wholeOnly = ['ISK', 'UGX'].includes(code);
  const digits = wholeOnly ? 2 : (new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits ?? 2);
  const units = Math.round(amount * 10 ** digits);
  if (!Number.isSafeInteger(units) || Math.abs(units / 10 ** digits - amount) > 1e-8 || (wholeOnly && !Number.isInteger(amount))) {
    throw requestError(400, 'Invalid payment amount for this currency.');
  }
  return units;
}
export function paypalAmount(amount: number, currency: string): string {
  const digits = ['HUF', 'JPY', 'TWD'].includes(currency.toUpperCase()) ? 0 : 2;
  if (!Number.isFinite(amount) || amount <= 0 || Number(amount.toFixed(digits)) !== amount) throw requestError(400, 'Invalid PayPal amount for this currency.');
  return amount.toFixed(digits);
}
export function requirePayable(shipment: IShipment) {
  if (!shipment.payment.priceVerified) throw requestError(409, 'Please obtain a fresh quote and create a new booking before payment.');
  if (shipment.status !== 'pending_payment' || shipment.payment.status !== 'pending') throw requestError(409, 'Shipment is not awaiting payment.');
  toMinorUnits(shipment.payment.amount, shipment.payment.currency);
}
export function checkStripeIntent(pi: Stripe.PaymentIntent, shipment: IShipment): { ok: boolean } {
  return { ok: !!shipment.payment.priceVerified && pi.id === shipment.payment.stripeIntentId &&
    pi.metadata?.shipmentId === String(shipment._id) && pi.metadata?.userId === intentOwnerMarker(shipment) &&
    pi.status === 'succeeded' && pi.currency === shipment.payment.currency.toLowerCase() &&
    pi.amount === toMinorUnits(shipment.payment.amount, shipment.payment.currency) && pi.amount_received === pi.amount };
}
export function checkPayPalCapture(order: any, shipment: IShipment): { ok: boolean } {
  const units = order?.purchase_units;
  const unit = units?.[0];
  const captures = unit?.payments?.captures;
  const capture = captures?.[0];
  return { ok: !!shipment.payment.priceVerified && order?.id === shipment.payment.paypalOrderId &&
    units?.length === 1 && unit.custom_id === String(shipment._id) && unit.reference_id === shipment.shipmentNumber &&
    order.status === 'COMPLETED' && captures?.length === 1 && capture.status === 'COMPLETED' &&
    capture.amount?.currency_code === shipment.payment.currency &&
    /^\d+(?:\.\d{1,2})?$/.test(capture.amount?.value || '') &&
    Number(capture.amount.value) === shipment.payment.amount };
}
// Copies only brand, last 4 digits and expiry (non-sensitive, shown on the account page) from the confirmed Stripe
// payment. Any failure is swallowed: this must never affect a payment or a label.
export async function recordCardDisplay(shipmentId: unknown, intentId: string): Promise<void> {
  try {
    const pi: any = await stripe.paymentIntents.retrieve(intentId, { expand: ['payment_method'] });
    const card = pi?.payment_method && typeof pi.payment_method === 'object' ? pi.payment_method.card : null;
    if (!card || !/^\d{4}$/.test(String(card.last4 || ''))) return;
    const set: Record<string, unknown> = { 'payment.cardLast4': String(card.last4) };
    if (typeof card.brand === 'string') set['payment.cardBrand'] = card.brand.slice(0, 20);
    if (Number.isInteger(card.exp_month)) set['payment.cardExpMonth'] = card.exp_month;
    if (Number.isInteger(card.exp_year)) set['payment.cardExpYear'] = card.exp_year;
    await Shipment.updateOne({ _id: shipmentId }, { $set: set });
  } catch (error) {
    logger.warn('Card display details not stored', (error as Error)?.message);
  }
}

// Claim completion once in MongoDB, shared by client confirmation and webhooks.
// An uncertain carrier response is left for reconciliation, never blindly rebooked.
export async function settlePayment(shipment: IShipment, method: 'stripe' | 'paypal', transactionId: string): Promise<IShipment> {
  const binding = method === 'stripe' ? 'stripeIntentId' : 'paypalOrderId';
  if (!shipment.payment.priceVerified || shipment.payment[binding] !== transactionId) throw requestError(400, 'Payment does not belong to this shipment.');
  const claimed = await Shipment.findOneAndUpdate({
    _id: shipment._id, status: 'pending_payment', 'payment.status': 'pending',
    'payment.priceVerified': true, [`payment.${binding}`]: transactionId,
    'payment.amount': shipment.payment.amount, 'payment.currency': shipment.payment.currency,
  }, { $set: { status: 'paid', 'payment.status': 'completed', 'payment.method': method,
    'payment.transactionId': transactionId, 'payment.paidAt': new Date() },
    $push: { statusHistory: { status: 'paid', timestamp: new Date(), note: 'Provider payment verified' } },
  }, { new: true });
  if (!claimed) {
    const current = await Shipment.findById(shipment._id);
    if (current?.payment.status === 'completed' && current.payment.transactionId === transactionId) return current;
    throw requestError(409, 'Shipment payment state has changed.');
  }
  // Display-only card details: best effort, never awaited, can never fail or delay the payment.
  if (method === 'stripe') void recordCardDisplay(claimed._id, transactionId);
  const { generateLabelForShipment } = await import('../controllers/shipment.controller');
  const labelOk = await generateLabelForShipment(claimed);
  await claimed.save();
  if (!labelOk) {
    // The customer has paid but the carrier order is not confirmed: staff must act (retry, or check the carrier first).
    try {
      await (await import('./email.service')).default.sendOpsAlert(`Paid booking without a label: ${claimed.shipmentNumber}`, [
        `Shipment ${claimed._id} (${claimed.shipmentNumber}) is paid but the label could not be bought.`,
        claimed.customsReview?.required ? 'Confirm the customs classification, approve it in Admin, then issue the label.' : claimed.labelFailure === 'uncertain'
          ? 'The carrier did not answer, so the order may exist. Check NetParcel before retrying, to avoid a second booking.'
          : 'The carrier refused the order. Correct the cause and retry the label.',
        `Reason: ${claimed.labelFailureMessage || 'unknown'}`]);
    } catch (error) { logger.warn('Ops alert email failed', error); }
  }
  // Email failure must not undo a verified payment or trigger a second booking.
  try {
    const emailService = (await import('./email.service')).default;
    if (claimed.isGuest && !claimed.userId) {
      // A guest receipt never carries the label: documents are released only after the customer registers.
      if (claimed.guestEmail) {
        const token = await issueRecoveryToken(claimed._id);
        await emailService.sendGuestReceipt(claimed.guestEmail, claimed, recoveryUrl(claimed._id, token));
      }
    } else {
      // The label belongs to the customer who paid, so it goes to their own account address. It is never mailed to
      // the recipient (netParcel already sends the recipient its own delivery notice).
      const owner = claimed.userId ? await User.findById(claimed.userId).select('email') : null;
      const email = owner?.email || claimed.guestEmail;
      if (email) await emailService.sendBookingConfirmation(email, claimed, claimed.guestPhone);
      else logger.warn(`No account email to send the confirmation for shipment ${claimed._id}`);
    }
  } catch (error) { logger.warn('Booking confirmation email failed', error); }
  return claimed;
}

// A single-purpose link token that can only reopen "register or sign in" for one shipment. It is hashed at
// rest, expires after RECOVERY_TOKEN_DAYS and is destroyed when the shipment is claimed.
export async function issueRecoveryToken(shipmentId: unknown): Promise<string> {
  const token = newToken();
  await Shipment.updateOne({ _id: shipmentId, isGuest: true, userId: null }, {
    $push: { recoveryTokens: { $each: [{ hash: hashToken(token), expiresAt: new Date(Date.now() + RECOVERY_TOKEN_DAYS * 86_400_000) }], $slice: -MAX_RECOVERY_TOKENS } },
  });
  return token;
}
