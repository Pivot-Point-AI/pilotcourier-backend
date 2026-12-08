/**
 * What a customer is owed when a shipment is cancelled (the client's rule of 8 Dec 2026). A person pays the refund;
 * this only works out the amount to suggest and how to explain it.
 *
 *  - Cancelled on the same (Toronto) day it was booked, before pickup, label not used: full refund.
 *  - Later: staff first ask the carrier. If the carrier gives the cost back, the customer gets it all back; if the
 *    carrier keeps its cost, the customer gets back only our own part (price - carrier cost).
 *  - The dispatch fee applies only to a pickup cancelled less than 1 hour before the pickup time, or once the driver
 *    is already on the way. Cancelling earlier costs nothing.
 *  - After pickup nothing is automatic: a person looks at it (such a shipment cannot be cancelled online).
 */
import { CANCELLATION_DISPATCH_FEE } from './company';

const TZ = 'America/Toronto';
const HOUR_MS = 3_600_000;

export const torontoDay = (d: Date): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

// Offset (ms, local minus UTC) of Toronto at the given instant.
function torontoOffset(at: number): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(at));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(at / 1000) * 1000;
}

/** The instant at which a Toronto wall clock reads `date` (YYYY-MM-DD) `hour`:`min`; null if the input is not usable. */
export function torontoInstant(date: string | undefined, hour: string | undefined, min: string | undefined): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  const h = Number.parseInt(String(hour ?? ''), 10);
  const mi = Number.parseInt(String(min ?? '0'), 10);
  if (!m || !Number.isInteger(h) || h < 0 || h > 23 || !Number.isInteger(mi) || mi < 0 || mi > 59) return null;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), h, mi);
  let guess = wall - torontoOffset(wall);
  guess = wall - torontoOffset(guess);
  return new Date(guess);
}

export interface CancellationInput {
  now: Date;
  createdAt: Date;
  status: string;
  /** What the customer paid (0 when nothing was paid). */
  paid: number;
  /** What the carrier charged us for the order, when known. */
  carrierCost: number | null;
  /** Start of the booked pickup window, when the shipment has a pickup. */
  pickupStart: Date | null;
}

export interface CancellationDecision {
  /** Amount to refund now, per the rule. 0 when staff must first ask the carrier. */
  refundAmount: number;
  /** True when staff must ask the carrier before any money is returned. */
  needsReview: boolean;
  /** Dispatch fee kept (0 when none applies). */
  fee: number;
  /** For a review: what to refund if the carrier gives its cost back / keeps it (null = cost unknown). */
  ifCarrierRefunds: number | null;
  ifCarrierKeeps: number | null;
  note: string;
}

const cents = (n: number) => Math.round(n * 100) / 100;

export function decideCancellation(i: CancellationInput): CancellationDecision {
  const none = { fee: 0, ifCarrierRefunds: null, ifCarrierKeeps: null };
  if (!(i.paid > 0)) return { ...none, refundAmount: 0, needsReview: false, note: 'Nothing was paid, so there is nothing to refund.' };

  // A pickup cancelled with under an hour to go (or after the pickup window has begun) is charged the dispatch fee.
  const lateForPickup = i.status === 'pickup_scheduled' && !!i.pickupStart
    && i.pickupStart.getTime() - i.now.getTime() < HOUR_MS;
  const fee = lateForPickup ? Math.min(CANCELLATION_DISPATCH_FEE, i.paid) : 0;
  const feeNote = fee > 0 ? ` $${fee.toFixed(2)} kept for the driver dispatch (pickup cancelled less than 1 hour before it).` : '';

  if (torontoDay(i.createdAt) === torontoDay(i.now)) {
    return { ...none, fee, refundAmount: cents(i.paid - fee), needsReview: false,
      note: `Full refund: cancelled on the day it was booked, before pickup.${feeNote}` };
  }

  const ifCarrierRefunds = cents(Math.max(0, i.paid - fee));
  const ifCarrierKeeps = i.carrierCost !== null && Number.isFinite(i.carrierCost)
    ? cents(Math.max(0, i.paid - i.carrierCost - fee)) : null;
  return { fee, refundAmount: 0, needsReview: true, ifCarrierRefunds, ifCarrierKeeps,
    note: `Cancelled after the booking day: check with the carrier first. If the carrier returns its cost, refund $${ifCarrierRefunds.toFixed(2)}`
      + (ifCarrierKeeps !== null ? `; if the carrier keeps its cost, refund only our part, $${ifCarrierKeeps.toFixed(2)}.` : '; if it keeps its cost, refund only our part (price minus carrier cost).')
      + feeNote };
}
