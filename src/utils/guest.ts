import crypto from 'crypto';
import { Request } from 'express';

/**
 * Guest checkout building blocks.
 *
 * A guest booking is protected by a random 256-bit token. Only its SHA-256 hash is stored, the raw token is
 * shown to the browser once and travels in a request header (never in a URL). The token can pay for and
 * claim that one shipment; it can never read a label.
 */
export const GUEST_TOKEN_HEADER = 'x-guest-token';
export const RECOVERY_TOKEN_HEADER = 'x-recovery-token';

export const GUEST_UNPAID_TTL_HOURS = 48;
export const RECOVERY_TOKEN_DAYS = 30;
// The browser's guest token stops working after this long. Shipments created before this limit existed keep working.
export const GUEST_TOKEN_DAYS = 30;
export const MAX_RECOVERY_TOKENS = 5;
export const GUEST_BODY_LIMIT_BYTES = 200_000;

// 32 random bytes, base64url without padding = exactly 43 characters.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const newToken = (): string => crypto.randomBytes(32).toString('base64url');
export const hashToken = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

/** The token in the given header, or null when it is missing or malformed. */
export const readToken = (req: Request, header: string): string | null => {
  const value = req.headers[header];
  return typeof value === 'string' && TOKEN_PATTERN.test(value) ? value : null;
};

export type GuestMode = 'off' | 'testers' | 'on';

/**
 * GUEST_CHECKOUT_ENABLED:
 *   off      (default) guests cannot start a booking.
 *   testers  only the addresses in GUEST_CHECKOUT_TEST_EMAILS can book as a guest.
 *   on       every visitor can book as a guest.
 * Shipments that already exist keep working (pay, claim) whatever the mode.
 */
export const guestMode = (): GuestMode => {
  const raw = String(process.env.GUEST_CHECKOUT_ENABLED ?? '').trim().toLowerCase();
  if (raw === 'on' || raw === 'true') return 'on';
  if (raw === 'testers') return 'testers';
  return 'off';
};

const testerEmails = (): string[] =>
  String(process.env.GUEST_CHECKOUT_TEST_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);

export const guestBookingAllowed = (email: string): boolean => {
  const mode = guestMode();
  if (mode === 'on') return true;
  if (mode === 'testers') return testerEmails().includes(email.trim().toLowerCase());
  return false;
};

// One mailbox only: no commas, semicolons, spaces, angle brackets or quotes (a list would mail several people).
const EMAIL_PATTERN = /^[^\s@,;<>"'()[\]\\]+@[^\s@,;<>"'()[\]\\]+\.[^\s@,;<>"'()[\]\\]+$/;
export const normalizeEmail = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && EMAIL_PATTERN.test(email) ? email : null;
};

/** The value stored in a Stripe PaymentIntent's metadata for this shipment's owner. */
export const intentOwnerMarker = (shipment: { isGuest?: boolean; userId?: unknown }): string =>
  shipment.isGuest ? 'guest' : String(shipment.userId);

export const recoveryUrl = (shipmentId: unknown, token: string): string =>
  `${(process.env.FRONTEND_URL || '').replace(/\/$/, '')}/booking/claim?s=${String(shipmentId)}#t=${token}`;
