import { Request, Response, NextFunction } from 'express';
import Stripe from 'stripe';
import User from '../models/User';
import Shipment from '../models/Shipment';
import { ownedShipment, requestError } from '../utils/shipment-access';
import { intentOwnerMarker } from '../utils/guest';
import { stripe, toMinorUnits } from '../services/payment.service';
import { ownOrigin } from '../services/refund.service';
import { reserveMethod } from './payment.controller';
import logger from '../utils/logger';

/**
 * Saved cards ("My Payment Information" and "Skip Payment Confirmation Page"). Everything here is behind
 * SAVED_CARDS_ENABLED and purely additive: the per-shipment Stripe flow in payment.controller.ts is untouched.
 * Card numbers never reach this server; Stripe holds them and we only ever handle Stripe ids.
 */
export const savedCardsEnabled = (): boolean => process.env.SAVED_CARDS_ENABLED === 'true';

export const requireSavedCards = (_req: Request, res: Response, next: NextFunction) => {
  if (!savedCardsEnabled()) return res.status(404).json({ success: false, message: 'Saved cards are not enabled.' });
  next();
};

/** Works with the flag off, so the browser can decide whether to show anything. */
export const getSavedCardsConfig = (_req: Request, res: Response) => res.json({ success: true, enabled: savedCardsEnabled() });

const callerId = (req: Request): string => {
  const id = (req as any).user?.userId;
  if (typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id)) throw requestError(401, 'Authentication required.');
  return id;
};

const idOf = (value: unknown): string => typeof value === 'string' ? value : (value && typeof value === 'object' && typeof (value as any).id === 'string' ? (value as any).id : '');

const paymentMethodParam = (value: unknown): string => {
  if (typeof value !== 'string' || !/^pm_[A-Za-z0-9_]{6,100}$/.test(value)) throw requestError(400, 'Invalid payment method.');
  return value;
};

/** The Stripe Customer that belongs to this user, or null when none has been created yet. */
async function existingCustomerId(userId: string): Promise<string | null> {
  const user: any = await User.findById(userId).select('stripeCustomerId');
  const id = user?.stripeCustomerId;
  return typeof id === 'string' && id.startsWith('cus_') ? id : null;
}

/** The user's Stripe Customer, created once on first use. The idempotency key makes concurrent first calls share one. */
async function ensureCustomerId(userId: string): Promise<string> {
  const known = await existingCustomerId(userId);
  if (known) return known;
  const created = await stripe.customers.create({ metadata: { userId } }, { idempotencyKey: `user-customer-${userId}` });
  await User.updateOne(
    { _id: userId, $or: [{ stripeCustomerId: { $exists: false } }, { stripeCustomerId: null }, { stripeCustomerId: '' }] },
    { $set: { stripeCustomerId: created.id } },
  );
  // Another request may have stored its own first; whichever is stored is the one we use from here on.
  return (await existingCustomerId(userId)) || created.id;
}

/** A card payment method that belongs to THIS customer. Anything else is refused as if it did not exist. */
async function ownedCard(customerId: string, paymentMethodId: string): Promise<Stripe.PaymentMethod> {
  let pm: Stripe.PaymentMethod;
  try { pm = await stripe.paymentMethods.retrieve(paymentMethodId); }
  catch { throw requestError(404, 'Saved card not found.'); }
  if (!pm || pm.type !== 'card' || idOf(pm.customer) !== customerId) throw requestError(404, 'Saved card not found.');
  return pm;
}

async function listCards(customerId: string): Promise<{ cards: Stripe.PaymentMethod[]; defaultId: string | null }> {
  const [list, customer] = await Promise.all([
    stripe.paymentMethods.list({ customer: customerId, type: 'card', limit: 20 }),
    stripe.customers.retrieve(customerId),
  ]);
  const cards = (list.data || []).filter(pm => pm.type === 'card' && idOf(pm.customer) === customerId);
  const chosen = (customer as any)?.deleted ? '' : idOf((customer as any)?.invoice_settings?.default_payment_method);
  // No explicit default: the oldest saved card, so it does not change when another card is added.
  const oldest = [...cards].sort((a, b) => (a.created || 0) - (b.created || 0))[0];
  const defaultId = cards.some(pm => pm.id === chosen) ? chosen : (oldest ? oldest.id : null);
  return { cards, defaultId };
}

const display = (pm: Stripe.PaymentMethod, defaultId: string | null) => ({
  id: pm.id, brand: pm.card?.brand || 'card', last4: pm.card?.last4 || '', expMonth: pm.card?.exp_month || 0, expYear: pm.card?.exp_year || 0,
  isDefault: pm.id === defaultId,
});

// POST /payments/cards/setup: a SetupIntent so the browser can save a card straight to Stripe.
export const createCardSetup = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = await ensureCustomerId(callerId(req));
    const intent = await stripe.setupIntents.create({ customer: customerId, usage: 'off_session', payment_method_types: ['card'], metadata: { userId: callerId(req), origin: ownOrigin() } });
    res.json({ success: true, clientSecret: intent.client_secret });
  } catch (error) { next(error); }
};

// GET /payments/cards
export const getSavedCards = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = await existingCustomerId(callerId(req));
    if (!customerId) return res.json({ success: true, cards: [] });
    const { cards, defaultId } = await listCards(customerId);
    res.json({ success: true, cards: cards.map(pm => display(pm, defaultId)) });
  } catch (error) { next(error); }
};

// POST /payments/cards/:paymentMethodId/default
export const setDefaultCard = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const paymentMethodId = paymentMethodParam(req.params.paymentMethodId);
    const customerId = await existingCustomerId(callerId(req));
    if (!customerId) throw requestError(404, 'Saved card not found.');
    await ownedCard(customerId, paymentMethodId);
    await stripe.customers.update(customerId, { invoice_settings: { default_payment_method: paymentMethodId } });
    res.json({ success: true });
  } catch (error) { next(error); }
};

// DELETE /payments/cards/:paymentMethodId
export const removeCard = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const paymentMethodId = paymentMethodParam(req.params.paymentMethodId);
    const customerId = await existingCustomerId(callerId(req));
    if (!customerId) throw requestError(404, 'Saved card not found.');
    await ownedCard(customerId, paymentMethodId);
    await stripe.paymentMethods.detach(paymentMethodId);
    res.json({ success: true });
  } catch (error) { next(error); }
};

const OPEN_STATES = ['requires_payment_method', 'requires_confirmation', 'requires_action'];

// POST /payments/stripe/pay-saved: pays an unpaid booking with a card the user saved earlier.
// The amount is read from the stored shipment only. Settlement is NOT done here: the browser then calls the normal
// confirm-payment endpoint (and the webhook does the same), which verify the intent with Stripe and settle once.
export const paySavedCard = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = callerId(req);
    const found = await ownedShipment(req, req.body?.shipmentId); // signed-in owner only: no guests, no foreign shipments
    // A lost response after a successful payment: let the browser go on to confirm instead of failing.
    if (found.payment.status === 'completed' && found.payment.method === 'stripe' && found.payment.stripeIntentId && found.payment.transactionId === found.payment.stripeIntentId) {
      return res.json({ success: true, status: 'succeeded', intentId: found.payment.stripeIntentId });
    }
    const customerId = await existingCustomerId(userId);
    if (!customerId) throw requestError(404, 'No saved card found.');
    const requested = req.body?.paymentMethodId;
    const { cards, defaultId } = await listCards(customerId);
    const paymentMethodId = requested === undefined || requested === null || requested === '' ? defaultId : paymentMethodParam(requested);
    if (!paymentMethodId || !cards.some(pm => pm.id === paymentMethodId)) throw requestError(404, 'Saved card not found.');
    await ownedCard(customerId, paymentMethodId);

    const shipment = await reserveMethod(found, 'stripe');
    const amount = toMinorUnits(shipment.payment.amount, shipment.payment.currency); // from the database, never from the client
    const currency = shipment.payment.currency.toLowerCase();
    const metadata = { shipmentId: String(shipment._id), userId: intentOwnerMarker(shipment), shipmentNumber: shipment.shipmentNumber, origin: ownOrigin() };

    let pi: Stripe.PaymentIntent | null = null;
    const existingId = shipment.payment.stripeIntentId;
    if (existingId) {
      const old = await stripe.paymentIntents.retrieve(existingId);
      if (old.status === 'succeeded') return res.json({ success: true, status: 'succeeded', intentId: old.id });
      if (old.status === 'processing') throw requestError(409, 'This payment is already in progress. Please wait a moment.');
      const reusable = OPEN_STATES.includes(old.status) && idOf(old.customer) === customerId && old.amount === amount && old.currency === currency
        && old.metadata?.shipmentId === String(shipment._id) && old.payment_method_types.every(type => type === 'card')
        && (old.status !== 'requires_action' || idOf(old.payment_method) === paymentMethodId);
      if (reusable) pi = old;
      else if (!OPEN_STATES.includes(old.status)) throw requestError(409, 'This payment can no longer be used. Contact support before starting another payment.');
      else {
        // An unconfirmed intent made earlier (for the card form, with a different customer) is replaced by one on the user's customer.
        const replacement = await stripe.paymentIntents.create({
          amount, currency, metadata, payment_method_types: ['card'], customer: customerId, setup_future_usage: 'off_session',
        }, { idempotencyKey: `shipment-${shipment._id}-saved-${old.id}` });
        const bound = await Shipment.updateOne({ _id: shipment._id, status: 'pending_payment', 'payment.status': 'pending', 'payment.stripeIntentId': old.id }, { $set: { 'payment.stripeIntentId': replacement.id } });
        if (bound.matchedCount !== 1) {
          await stripe.paymentIntents.cancel(replacement.id).catch(() => undefined);
          throw requestError(409, 'Shipment is no longer awaiting payment.');
        }
        // The old one must be dead before anything is charged, or the customer could be charged twice.
        try { await stripe.paymentIntents.cancel(old.id); }
        catch (error) {
          logger.error(`Could not cancel replaced intent ${old.id}`, (error as Error)?.message);
          throw requestError(409, 'This payment is already in progress. Contact support before starting another payment.');
        }
        pi = replacement;
      }
    } else {
      pi = await stripe.paymentIntents.create({
        amount, currency, metadata, payment_method_types: ['card'], customer: customerId, setup_future_usage: 'off_session',
      }, { idempotencyKey: `shipment-${shipment._id}-saved-new` });
      const bound = await Shipment.updateOne({ _id: shipment._id, status: 'pending_payment', 'payment.status': 'pending', 'payment.stripeIntentId': { $exists: false } }, { $set: { 'payment.stripeIntentId': pi.id } });
      if (bound.matchedCount !== 1) {
        await stripe.paymentIntents.cancel(pi.id).catch(() => undefined);
        throw requestError(409, 'Shipment is no longer awaiting payment.');
      }
    }

    if (pi.status === 'requires_action') return res.json({ success: true, requiresAction: true, clientSecret: pi.client_secret, intentId: pi.id });
    let confirmed: Stripe.PaymentIntent;
    try {
      // No idempotency key on purpose: a replayed decline would block a retry, and Stripe refuses to confirm twice.
      confirmed = await stripe.paymentIntents.confirm(pi.id, { payment_method: paymentMethodId, off_session: false });
    } catch (error: any) {
      if (error?.type === 'StripeCardError') throw requestError(402, error.message || 'Your card was declined.');
      throw error;
    }
    if (confirmed.status === 'requires_action') return res.json({ success: true, requiresAction: true, clientSecret: confirmed.client_secret, intentId: confirmed.id });
    if (confirmed.status === 'succeeded' || confirmed.status === 'processing') return res.json({ success: true, status: confirmed.status, intentId: confirmed.id });
    throw requestError(402, 'The payment was not completed. Please try another card.');
  } catch (error) { next(error); }
}
