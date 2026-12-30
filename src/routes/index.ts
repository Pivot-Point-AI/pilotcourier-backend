import Adjustment from '../models/Adjustment';
import { chargeAdjustment } from '../controllers/adjustment.controller';
import { approveCustoms } from '../controllers/customs.controller';
import { catalogue } from '../services/customs.service';
import subdivisions from '../data/subdivisions.json';
import { downloadInvoice, listInvoices, getInvoice } from '../controllers/invoice.controller';
import {
  getInboxCounts, getCustomerDetail, setCustomerActive, listTickets, updateTicket, listMessages, updateMessage, listAdjustments, getNetparcelOrder,
} from '../controllers/admin-manage.controller';
import express, { Router } from 'express';
import { uploadTicketAttachment, downloadTicketAttachment, adminDownloadTicketAttachment, ATTACHMENT_BODY_LIMIT } from '../controllers/ticket-attachment.controller';
import rateLimit from 'express-rate-limit';
import { getPostal } from '../controllers/geo.controller';
import { submitContact, subscribeNewsletter } from '../controllers/contact.controller';
import {
  register, login, getMe, updateProfile, updateFullProfile,
  forgotPassword, resetPassword,
  addSavedAddress, deleteSavedAddress, updateSavedAddress, importSavedAddresses,
  getPackages, addPackage, deletePackage, updatePackage,
  getProducts, addProduct, deleteProduct, updateProduct, importProducts,
  getTickets, createTicket,
  getStores, addStore, deleteStore,
  getSavedQuotes, deleteSavedQuote,
  getSettings, updateSettings,
} from '../controllers/auth.controller';
import {
  getRates, bookShipment, bookGuestShipment, confirmPayment, claimShipment, trackShipment, cancelShipment,
  getMyShipments, getMyShipment, downloadLabel, downloadDocuments, resumeShipment,
} from '../controllers/shipment.controller';
import { getPublicConfig } from '../controllers/config.controller';
import { createStripeIntent, stripeWebhook, createPayPalOrder, capturePayPalOrder } from '../controllers/payment.controller';
import { getStripeKeyAccess, updateStripeKey } from '../controllers/stripe-key.controller';
import { getPaymentHistory } from '../controllers/payment-history.controller';
import { requireSavedCards, getSavedCardsConfig, createCardSetup, getSavedCards, setDefaultCard, paySavedCard } from '../controllers/saved-cards.controller';
import {
  getAllShipments, getDashboardStats, updateShipmentStatus, overridePrice, getAllUsers, getNewsletterSubscribers,
  getUnclaimedShipments, releaseGuestLabel, retryLabel, refundCancelledShipment, getAuditLog,
} from '../controllers/admin.controller';
import {
  adminLogin, adminVerifyCode, adminSetupStart, adminSetupConfirm, adminMe, adminChangePassword,
} from '../controllers/admin-auth.controller';
import { authenticate, optionalAuth, requireAdmin, requireStripeKeyOwner, auditAdmin, auditAdminActions } from '../middleware/auth.middleware';

const router = Router();

// ── Auth rate limits ──────────────────────────────────────────────────────────
// The global limiter (200 / 15 min) is far too loose for credential endpoints. Failed sign-ins are counted
// per IP and, separately, per account, so one IP cannot guess passwords and a botnet cannot hammer one
// account. After the limit the account is locked for the rest of the window (HTTP 429).
const tooMany = (message: string) => ({ success: false, message });
const emailKey = (req: any) => `acct:${String(req.body?.email ?? '').trim().toLowerCase().slice(0, 254)}`;
// Sign-in lockout is per account AND per IP: otherwise a stranger could lock any customer out by failing logins for their email.
const emailIpKey = (req: any) => `${req.ip}|${emailKey(req)}`;

const loginIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, skipSuccessfulRequests: true,
  standardHeaders: true, legacyHeaders: false,
  message: tooMany('Too many sign-in attempts. Please try again in 15 minutes.'),
});
const loginAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 8, skipSuccessfulRequests: true,
  keyGenerator: emailIpKey,
  standardHeaders: true, legacyHeaders: false,
  message: tooMany('Too many failed sign-in attempts for this account. Please try again in 15 minutes or reset your password.'),
});
// The authenticator code is only six digits, so wrong guesses are limited hard, per IP and per sign-in attempt.
const codeIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 15, skipSuccessfulRequests: true,
  standardHeaders: true, legacyHeaders: false,
  message: tooMany('Too many wrong codes. Please try again in 15 minutes.'),
});
const codeAttemptLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, max: 5, skipSuccessfulRequests: true,
  keyGenerator: (req: any) => `code:${String(req.body?.challengeToken ?? req.headers?.authorization ?? '').slice(-64)}`,
  standardHeaders: true, legacyHeaders: false,
  message: tooMany('Too many wrong codes. Sign in again in a few minutes.'),
});
const adminPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 5, skipSuccessfulRequests: true,
  keyGenerator: (req: any) => `pw:${req.user?.userId || req.ip}`,
  standardHeaders: true, legacyHeaders: false,
  message: tooMany('Too many attempts. Please try again in 15 minutes.'),
});
const stripeKeyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10,
  keyGenerator: (req: any) => `stripekey:${req.user?.userId || req.ip}`,
  standardHeaders: true, legacyHeaders: false,
  message: tooMany('Too many attempts. Please try again in 15 minutes.'),
});
const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: tooMany('Too many sign-up attempts. Please try again later.'),
});
// forgot/reset each send an email or burn a token guess, so keep them tight.
const resetIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: tooMany('Too many password reset requests. Please try again later.'),
});
const resetAccountLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 3,
  keyGenerator: emailKey,
  standardHeaders: true, legacyHeaders: false,
  // Same body as a success so this cannot be used to tell which addresses are registered.
  handler: (_req, res) => res.json({ success: true, message: 'If an account with that email exists, a password reset link has been sent.' }),
});

// ── Auth ──────────────────────────────────────────────────────────────────────
router.post('/auth/register', registerLimiter, register);
router.post('/auth/login', loginIpLimiter, loginAccountLimiter, login);

// ── Admin sign-in (admin.pilotcourier.com) ────────────────────────────────────
router.post('/admin-auth/login', loginIpLimiter, loginAccountLimiter, adminLogin);
router.post('/admin-auth/verify', codeIpLimiter, codeAttemptLimiter, adminVerifyCode);
router.post('/admin-auth/2fa/start', codeIpLimiter, adminSetupStart);
router.post('/admin-auth/2fa/confirm', codeIpLimiter, codeAttemptLimiter, adminSetupConfirm);
router.get('/admin-auth/me', authenticate, requireAdmin, adminMe);
router.post('/admin-auth/password', authenticate, requireAdmin, adminPasswordLimiter, adminChangePassword);
router.post('/auth/forgot-password', resetIpLimiter, resetAccountLimiter, forgotPassword);
router.post('/auth/reset-password', resetIpLimiter, resetPassword);
router.get('/auth/me', authenticate, getMe);
router.patch('/auth/profile', authenticate, updateProfile);
router.get('/auth/settings', authenticate, getSettings);
router.put('/auth/settings', authenticate, updateSettings);
router.patch('/auth/profile/full', authenticate, updateFullProfile);
router.post('/auth/addresses', authenticate, addSavedAddress);
router.delete('/auth/addresses/:addressId', authenticate, deleteSavedAddress);
router.put('/auth/addresses/:addressId', authenticate, updateSavedAddress);
router.post('/auth/addresses/import', authenticate, importSavedAddresses);

// ── Saved Packages ────────────────────────────────────────────────────────────
router.get('/auth/packages', authenticate, getPackages);
router.post('/auth/packages', authenticate, addPackage);
router.delete('/auth/packages/:packageId', authenticate, deletePackage);
router.put('/auth/packages/:packageId', authenticate, updatePackage);

// ── Saved Products ────────────────────────────────────────────────────────────
router.get('/auth/products', authenticate, getProducts);
router.post('/auth/products', authenticate, addProduct);
router.delete('/auth/products/:productId', authenticate, deleteProduct);
router.put('/auth/products/:productId', authenticate, updateProduct);
router.post('/auth/products/import', authenticate, importProducts);

// ── Tickets ───────────────────────────────────────────────────────────────────
router.get('/auth/tickets', authenticate, getTickets);
router.post('/auth/tickets', authenticate, createTicket);
// Document upload: base64 in JSON, parsed here with a larger limit and only after the caller is authenticated.
router.post('/auth/tickets/:ticketId/attachments', authenticate, express.json({ limit: ATTACHMENT_BODY_LIMIT }), uploadTicketAttachment);
router.get('/auth/tickets/attachments/:id', authenticate, downloadTicketAttachment);

// ── Store connection requests ─────────────────────────────────────────────────
router.get('/auth/stores', authenticate, getStores);
router.post('/auth/stores', authenticate, addStore);
router.delete('/auth/stores/:storeId', authenticate, deleteStore);

// ── Saved Quotes ──────────────────────────────────────────────────────────────
router.get('/auth/quotes', authenticate, getSavedQuotes);
router.delete('/auth/quotes/:quoteId', authenticate, deleteSavedQuote);

// ── Guest checkout limits ─────────────────────────────────────────────────────
// A guest booking creates a record, a payment attempt opens a Stripe intent, and a claim tests a secret.
// Each gets its own strict per-IP limit so none of them can be used for bulk junk, card testing or guessing.
const guestBookLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
  message: tooMany('Too many booking attempts. Please try again later or contact support.'),
});
const paymentAttemptLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false,
  message: tooMany('Too many payment attempts. Please wait a few minutes and try again.'),
});
const claimLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
  message: tooMany('Too many attempts. Please try again in a few minutes.'),
});

// ── Public config ─────────────────────────────────────────────────────────────
router.get('/config/public', getPublicConfig);

// ── Shipments ─────────────────────────────────────────────────────────────────
router.post('/shipments/rates', optionalAuth, getRates);
router.post('/shipments/book', authenticate, bookShipment);
router.post('/shipments/guest/book', guestBookLimiter, bookGuestShipment);
// Owner (signed in) or guest-token holder; the controller decides what a guest may receive back.
router.post('/shipments/:id/confirm-payment', optionalAuth, paymentAttemptLimiter, confirmPayment);
router.post('/shipments/:id/claim', authenticate, claimLimiter, claimShipment);
router.post('/shipments/:id/resume', authenticate, paymentAttemptLimiter, resumeShipment);
router.get('/shipments/track/:trackingNumber', trackShipment);
router.post('/shipments/:id/cancel', authenticate, auditAdminActions, cancelShipment);
router.get('/shipments/my', authenticate, getMyShipments);
router.get('/shipments/:id', authenticate, getMyShipment);
router.get('/shipments/:id/invoice', authenticate, downloadInvoice);
router.get('/invoices', authenticate, listInvoices);
router.get('/invoices/:id', authenticate, getInvoice);
router.get('/shipments/:id/label', authenticate, downloadLabel);
router.get('/shipments/:id/documents', authenticate, downloadDocuments);

// ── Payments ──────────────────────────────────────────────────────────────────
router.post('/payments/stripe/intent', optionalAuth, paymentAttemptLimiter, createStripeIntent);
router.post('/payments/stripe/webhook', stripeWebhook);
router.get('/payments/history', authenticate, getPaymentHistory);
router.post('/payments/paypal/order', optionalAuth, paymentAttemptLimiter, createPayPalOrder);
router.post('/payments/paypal/capture', optionalAuth, paymentAttemptLimiter, capturePayPalOrder);

// Saved cards: every route except /config answers 404 unless SAVED_CARDS_ENABLED=true. Card data stays with Stripe.
const cardSetupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req: any) => `cards:${req.user?.userId || req.ip}`,
  message: tooMany('Too many attempts to add a card. Please wait a few minutes and try again.'),
});
const cardManageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req: any) => `cardsm:${req.user?.userId || req.ip}`,
  message: tooMany('Too many requests. Please wait a few minutes and try again.'),
});
router.get('/payments/cards/config', getSavedCardsConfig);
router.post('/payments/cards/setup', authenticate, requireSavedCards, cardSetupLimiter, createCardSetup);
router.get('/payments/cards', authenticate, requireSavedCards, cardManageLimiter, getSavedCards);
router.post('/payments/cards/:paymentMethodId/default', authenticate, requireSavedCards, cardManageLimiter, setDefaultCard);
router.post('/payments/stripe/pay-saved', authenticate, requireSavedCards, paymentAttemptLimiter, paySavedCard);

// ── Admin ─────────────────────────────────────────────────────────────────────
// Every change an admin makes, and every refused attempt, is recorded (see AdminAudit).
router.use('/admin', auditAdmin);
router.get('/admin/audit', authenticate, requireAdmin, getAuditLog);
// Write-only: the Stripe secret key can be replaced here (by the owner only) but never read back.
router.get('/admin/stripe-key/access', authenticate, requireAdmin, getStripeKeyAccess);
router.post('/admin/stripe-key', authenticate, requireAdmin, requireStripeKeyOwner, stripeKeyLimiter, updateStripeKey);
router.get('/admin/dashboard', authenticate, requireAdmin, getDashboardStats);
router.get('/admin/shipments', authenticate, requireAdmin, getAllShipments);
router.get('/admin/shipments/unclaimed', authenticate, requireAdmin, getUnclaimedShipments);
router.post('/admin/shipments/:id/release-label', authenticate, requireAdmin, releaseGuestLabel);
router.post('/admin/shipments/:id/retry-label', authenticate, requireAdmin, retryLabel);
router.get('/admin/shipments/:id/adjustments', authenticate, requireAdmin, async (req, res, next) => {
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid shipment.',});
    res.json({ adjustments: await Adjustment.find({ shipmentId: req.params.id }).sort({ createdAt: -1 }).lean() });
  } catch (error) { next(error); }
});
router.post('/admin/shipments/:id/charge-adjustment', authenticate, requireAdmin, chargeAdjustment);
router.post('/admin/shipments/:id/approve-customs', authenticate, requireAdmin, approveCustoms);
router.post('/admin/shipments/:id/refund', authenticate, requireAdmin, refundCancelledShipment);
router.patch('/admin/shipments/:id/status', authenticate, requireAdmin, updateShipmentStatus);
router.patch('/admin/shipments/:id/price', authenticate, requireAdmin, overridePrice);
router.get('/admin/users', authenticate, requireAdmin, getAllUsers);
router.get('/admin/newsletter', authenticate, requireAdmin, getNewsletterSubscribers);
router.get('/admin/inbox-counts', authenticate, requireAdmin, getInboxCounts);
router.get('/admin/users/:id', authenticate, requireAdmin, getCustomerDetail);
router.patch('/admin/users/:id/active', authenticate, requireAdmin, setCustomerActive);
router.get('/admin/tickets', authenticate, requireAdmin, listTickets);
router.patch('/admin/tickets/:userId/:ticketId', authenticate, requireAdmin, updateTicket);
router.get('/admin/tickets/attachments/:id', authenticate, requireAdmin, adminDownloadTicketAttachment);
router.get('/admin/messages', authenticate, requireAdmin, listMessages);
router.patch('/admin/messages/:id', authenticate, requireAdmin, updateMessage);
router.get('/admin/adjustments', authenticate, requireAdmin, listAdjustments);
router.get('/admin/netparcel/orders/:orderId', authenticate, requireAdmin, getNetparcelOrder);

// ── Public forms (contact, newsletter) ───────────────────────────────────────
// Stricter than the global limit: each submission can send an email to support.
const formLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many submissions. Please try again later.' },
});
router.post('/contact', formLimiter, submitContact);
router.post('/newsletter/subscribe', formLimiter, subscribeNewsletter);

// ── Geo lookups (proxy to netParcel) ─────────────────────────────────────────
// Exact lookup first; Canadian FSA fallback fills gaps in provider coverage.
router.get('/geo/postal', getPostal);

// Country ISO code → full name map for countriesnow API
const COUNTRY_NAMES: Record<string, string> = Object.fromEntries(subdivisions.map(c => [c.code, c.name]));

router.get('/geo/provinces', (req, res) => {
  if (typeof req.query.country !== 'string' || !/^[A-Za-z]{2}$/.test(req.query.country)) {
    return res.status(400).json({ error: 'Valid country required' });
  }
  const country = req.query.country.toUpperCase();
  const entry = subdivisions.find(c => c.code === country);
  if (!entry) return res.status(400).json({ error: 'Unsupported country' });
  return res.json(entry.states.map(s => ({ label: s.name, value: s.state_code?.replace(new RegExp('^' + country + '-'), '') || s.name })));
});

router.get('/geo/cities', async (req, res) => {
  const { country = 'CA', q = '' } = req.query as { country?: string; q?: string };
  if (typeof country !== 'string' || typeof q !== 'string') return res.status(400).json({ error: 'Invalid query' });
  const countryName = COUNTRY_NAMES[country.toUpperCase()];
  if (!countryName) return res.json([]);
  try {
    const r = await fetch('https://countriesnow.space/api/v0.1/countries/cities', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ country: countryName }),
      signal: AbortSignal.timeout(5000), // a slow third-party service must not hold the request open
    });
    const data = await r.json() as any;
    const cities: string[] = data?.data || [];
    const filtered = q
      ? cities.filter((c: string) => c.toLowerCase().startsWith((q as string).toLowerCase())).slice(0, 50)
      : cities.slice(0, 50);
    res.json(filtered);
  } catch {
    res.json([]);
  }
});

// ── Health ────────────────────────────────────────────────────────────────────
router.get('/customs/items', (_req, res) => res.json({ items: catalogue.map(({ hsCode, ...item }) => item) }));

router.get('/health', (_req, res) => res.json({ status: 'ok', service: 'Pilot Courier API', timestamp: new Date() }));

export default router;
