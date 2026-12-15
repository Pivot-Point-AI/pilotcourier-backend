import { sendPendingAdjustmentReceipts } from './adjustment-notifications';
import Shipment from '../models/Shipment';
import emailService from './email.service';
import { issueRecoveryToken } from './payment.service';
import { GUEST_UNPAID_TTL_HOURS, recoveryUrl } from '../utils/guest';
import { closePaymentIntent } from './refund.service';
import logger from '../utils/logger';

const HOUR = 3_600_000;
// A reminder is sent this many hours after payment while the shipment is still unclaimed.
export const REMINDER_AFTER_HOURS = [1, 24, 168] as const;
// Guests who started paying (a payment intent exists) get longer before their unpaid booking is removed.
const UNPAID_WITH_PAYMENT_ATTEMPT_DAYS = 7;

/**
 * Deletes guest bookings that were never paid. Paid shipments are never touched, and neither is any booking
 * that already created a carrier order.
 */
export async function purgeUnpaidGuestBookings(now = Date.now()): Promise<number> {
  const unpaid = { isGuest: true, userId: null, status: 'pending_payment', 'payment.status': 'pending', netparcelOrderId: { $exists: false } };
  const stale = await Shipment.find({
    $or: [
      { 'payment.stripeIntentId': { $exists: false }, createdAt: { $lt: new Date(now - GUEST_UNPAID_TTL_HOURS * HOUR) } },
      { createdAt: { $lt: new Date(now - UNPAID_WITH_PAYMENT_ATTEMPT_DAYS * 24 * HOUR) } },
    ], ...unpaid,
  }).select('_id payment.stripeIntentId').limit(500);
  let removed = 0;
  for (const booking of stale) {
    try {
      // A card payment that is still open must be closed first, or the customer could pay for a booking that no
      // longer exists. If it was paid in the meantime, the booking is kept (the webhook settles it).
      const intentId = booking.payment?.stripeIntentId;
      if (intentId) {
        const outcome = await closePaymentIntent(intentId);
        if (outcome === 'succeeded' || outcome === 'processing') continue;
      }
      const gone = await Shipment.deleteOne({ _id: booking._id, ...unpaid });
      removed += gone.deletedCount || 0;
    } catch (error) {
      logger.warn(`Could not remove unpaid guest booking ${booking._id}`, error);
    }
  }
  if (removed) logger.info(`Removed ${removed} unpaid guest booking(s).`);
  return removed;
}

/**
 * Reminds guests who paid but never registered. Each reminder carries a fresh recovery link; older links stay
 * valid until they expire. A conditional update on the reminder counter makes sure each reminder goes out once,
 * even if the job runs on more than one server.
 */
export async function sendGuestReminders(now = Date.now()): Promise<number> {
  let sent = 0;
  const candidates = await Shipment.find({
    isGuest: true, userId: null, 'payment.status': 'completed', guestRemindersSent: { $lt: REMINDER_AFTER_HOURS.length },
    guestEmail: { $exists: true },
  }).limit(200);

  for (const shipment of candidates) {
    const sentSoFar = shipment.guestRemindersSent || 0;
    if (sentSoFar >= REMINDER_AFTER_HOURS.length) continue;
    const paidAt = shipment.payment.paidAt ? new Date(shipment.payment.paidAt).getTime() : 0;
    if (!paidAt || !shipment.guestEmail) continue;
    if (now - paidAt < REMINDER_AFTER_HOURS[sentSoFar] * HOUR) continue;
    const taken = await Shipment.updateOne(
      { _id: shipment._id, isGuest: true, userId: null, guestRemindersSent: sentSoFar },
      { $inc: { guestRemindersSent: 1 } },
    );
    if (taken.modifiedCount !== 1) continue;
    try {
      const token = await issueRecoveryToken(shipment._id);
      await emailService.sendGuestReminder(shipment.guestEmail, shipment, recoveryUrl(shipment._id, token));
      sent += 1;
    } catch (error) {
      logger.warn(`Guest reminder failed for shipment ${shipment._id}`, error);
    }
  }
  return sent;
}

/** Runs both jobs now and then hourly. The timer never keeps the process alive on its own. */
export function startGuestMaintenance(): void {
  const run = () => {
    sendPendingAdjustmentReceipts().catch(error => logger.error('Adjustment receipt retry failed', error));
    purgeUnpaidGuestBookings().catch((error) => logger.error('Guest booking cleanup failed', error));
    sendGuestReminders().catch((error) => logger.error('Guest reminders failed', error));
  };
  setTimeout(run, 60_000).unref();
  setInterval(run, HOUR).unref();
}
