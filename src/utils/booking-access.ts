import User from '../models/User';
import { requestError } from './shipment-access';
import { guestMode } from './guest';

export const liveBookingsEnabled = (): boolean => process.env.LIVE_BOOKINGS_ENABLED === 'true';
const isTester = (email: string): boolean => String(process.env.GUEST_CHECKOUT_TEST_EMAILS || '').split(',').some(value => value.trim().toLowerCase() === email.trim().toLowerCase());

export async function assertBookingAccess(userId?: string, guestEmail?: string): Promise<void> {
  if (liveBookingsEnabled()) return;
  if (guestEmail && guestMode() === 'testers' && isTester(guestEmail)) return;
  if (userId) {
    const account = await User.findById(userId).select('email role isActive');
    if (account && account.isActive !== false && (account.role === 'admin' || (guestMode() === 'testers' && isTester(account.email)))) return;
  }
  throw requestError(403, 'Public bookings are not open yet. Please contact Pilot Courier for assistance.');
}
