import { Request, Response } from 'express';
import { guestMode } from '../utils/guest';
import { liveBookingsEnabled } from '../utils/booking-access';

// GET /api/config/public
// What the website needs to know before it renders: whether guests may start a booking. Nothing secret is returned
// (in "testers" mode the tester list is enforced by the server at booking time and is never sent).
export const getPublicConfig = (_req: Request, res: Response) => {
  const clientId = process.env.PAYPAL_CLIENT_ID?.trim();
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET?.trim();
  const configured = [clientId, clientSecret].every(value => value && !/^(your_|placeholder)/i.test(value));
  res.set('Cache-Control', 'public, max-age=30');
  res.json({ success: true, guestCheckout: guestMode(), liveBookingsEnabled: liveBookingsEnabled(),
    paypalClientId: configured ? clientId : null });
};
