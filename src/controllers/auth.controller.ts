import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import User, { STORE_PLATFORMS, MAX_STORE_REQUESTS } from '../models/User';
import SavedQuote from '../models/SavedQuote';
import { attachmentsByTicket } from './ticket-attachment.controller';
import emailService from '../services/email.service';
import logger from '../utils/logger';
import { jwtSecret } from '../config/env';
import { asString, isSingleEmail } from '../utils/sanitize';
import { serializeSettings, parseSettingsInput } from '../utils/user-settings';
import { siteUrl } from '../utils/site-url';
import {
  cleanAddress, cleanProduct, cleanPackage, importCsv, ADDRESS_CSV_COLUMNS, PRODUCT_CSV_COLUMNS,
  MAX_SAVED_ADDRESSES, MAX_SAVED_PRODUCTS, MAX_SAVED_PACKAGES,
} from '../utils/saved-items';



const generateToken = (userId: string, role: string): string => {
  return jwt.sign(
    { userId, role },
    jwtSecret(),
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d', algorithm: 'HS256' } as any
  );
};


export const register = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // Cast everything to plain strings: a JSON body can carry objects ({"$ne": ""}) that Mongo would treat as operators.
    const firstName = asString(req.body?.firstName, 80);
    const lastName = asString(req.body?.lastName, 80);
    const email = asString(req.body?.email).toLowerCase();
    const phone = asString(req.body?.phone, 40);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!firstName || !lastName || !phone) {
      return res.status(400).json({ success: false, message: 'First name, last name and phone are required.' });
    }
    // Exactly one mailbox. "a@x.com,b@y.com" would otherwise be mailed to both recipients by the welcome email.
    if (!isSingleEmail(email)) {
      return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ success: false, message: 'Password must be between 8 and 128 characters.' });
    }

    const existing = await User.findOne({ email });
    if (existing) {
      return res.status(400).json({ success: false, message: 'An account with this email already exists.' });
    }

    const user = await User.create({ firstName, lastName, email, phone, password });
    const token = generateToken(user._id.toString(), user.role);

    await emailService.sendWelcomeEmail(email, firstName);

    res.status(201).json({
      success: true,
      message: 'Account created successfully.',
      token,
      user: {
        id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        phone: user.phone,
        role: user.role,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const login = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const email = asString(req.body?.email).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password.slice(0, 128) : '';
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required.' });
    }

    const user = await User.findOne({ email }).select('+password');
    if (!user || !(await user.comparePassword(password))) {
      return res.status(401).json({ success: false, message: 'Invalid email or password.' });
    }

    if (!user.isActive) {
      return res.status(403).json({ success: false, message: 'Your account has been deactivated. Please contact support.' });
    }

    // Once the admin site is live, admins sign in there (password plus authenticator code), never through this door.
    if (user.role === 'admin' && process.env.ADMIN_LOGIN_ONLY_VIA_ADMIN_SITE === 'true') {
      return res.status(401).json({ success: false, message: 'Invalid email or password.' });
    }

    const token = generateToken(user._id.toString(), user.role);

    res.json({
      success: true,
      token,
      user: {
        id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        phone: user.phone,
        role: user.role,
        settings: serializeSettings(user),
      },
    });
  } catch (error) {
    next(error);
  }
};

// ── POST /api/auth/forgot-password ───────────────────────────────────────────
export const forgotPassword = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const email = asString(req.body?.email).toLowerCase();
    const genericResponse = {
      success: true,
      message: 'If an account with that email exists, a password reset link has been sent.',
    };

    if (!email) return res.json(genericResponse);

    const user = await User.findOne({ email });
    if (!user) return res.json(genericResponse);

    const rawToken = crypto.randomBytes(32).toString('hex');
    user.resetPasswordToken = crypto.createHash('sha256').update(rawToken).digest('hex');
    user.resetPasswordExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    await user.save();

    const resetUrl = `${siteUrl()}/auth/reset-password?token=${rawToken}`;
    await emailService.sendPasswordResetEmail(user.email, user.firstName, resetUrl);

    res.json(genericResponse);
  } catch (error) {
    next(error);
  }
};

// ── POST /api/auth/reset-password ────────────────────────────────────────────
export const resetPassword = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const token = asString(req.body?.token, 200);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!token || !password) {
      return res.status(400).json({ success: false, message: 'Token and new password are required.' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ success: false, message: 'Password must be between 8 and 128 characters.' });
    }

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
    const user = await User.findOne({
      resetPasswordToken: hashedToken,
      resetPasswordExpires: { $gt: new Date() },
    }).select('+resetPasswordToken +resetPasswordExpires');

    if (!user) {
      return res.status(400).json({ success: false, message: 'This reset link is invalid or has expired.' });
    }

    user.password = password;
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    await user.save();

    res.json({ success: true, message: 'Your password has been reset successfully. You can now sign in.' });
  } catch (error) {
    next(error);
  }
};

export const getMe = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

    res.json({
      success: true,
      user: {
        id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        phone: user.phone,
        role: user.role,
        company: user.company,
        invoicingEmail: user.invoicingEmail,
        address: user.address,
        savedAddresses: user.savedAddresses,
        settings: serializeSettings(user),
      },
    });
  } catch (error) {
    next(error);
  }
};

export const updateProfile = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { firstName, lastName, phone } = req.body;
    const user = await User.findByIdAndUpdate(
      (req as any).user.userId,
      { firstName, lastName, phone },
      { new: true, runValidators: true }
    );

    res.json({ success: true, message: 'Profile updated.', user });
  } catch (error) {
    next(error);
  }
};

// Only one contact can be the Default From and one the Default To; setting it on one clears it on the others.
const applyAddressDefaults = (addresses: any[], keep: any) => {
  for (const a of addresses) {
    if (a === keep) continue;
    if (keep.isDefaultFrom) { a.isDefaultFrom = false; a.isDefault = false; }
    if (keep.isDefaultTo) a.isDefaultTo = false;
  }
};

export const addSavedAddress = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

    const parsed = cleanAddress(req.body);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    if (user.savedAddresses.length >= MAX_SAVED_ADDRESSES) {
      return res.status(400).json({ success: false, message: `You can save up to ${MAX_SAVED_ADDRESSES} contacts. Delete some before adding more.` });
    }

    user.savedAddresses.push({ ...parsed.value, isDefault: parsed.value!.isDefaultFrom } as any);
    applyAddressDefaults(user.savedAddresses as any[], user.savedAddresses[user.savedAddresses.length - 1]);
    await user.save();

    res.json({ success: true, message: 'Address saved.', addresses: user.savedAddresses });
  } catch (error) {
    next(error);
  }
};

// ── PUT /api/auth/addresses/:addressId ───────────────────────────────────────
export const updateSavedAddress = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    const addr: any = user.savedAddresses.find((a: any) => a._id.toString() === req.params.addressId);
    if (!addr) return res.status(404).json({ success: false, message: 'Contact not found.' });

    const parsed = cleanAddress(req.body);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });

    addr.set({ ...parsed.value, isDefault: parsed.value!.isDefaultFrom });
    applyAddressDefaults(user.savedAddresses as any[], addr);
    await user.save();
    res.json({ success: true, message: 'Contact updated.', addresses: user.savedAddresses });
  } catch (error) { next(error); }
};

// ── POST /api/auth/addresses/import ──────────────────────────────────────────
// Body: { csv: string, erase?: boolean }. The whole file must be valid or nothing is imported.
export const importSavedAddresses = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    const { rows, errors } = importCsv(req.body?.csv, ADDRESS_CSV_COLUMNS, cleanAddress, ['company', 'name', 'phone', 'street', 'city']);
    if (errors.length) return res.status(400).json({ success: false, message: errors[0], errors });

    const erase = req.body?.erase === true;
    const total = (erase ? 0 : user.savedAddresses.length) + rows.length;
    if (total > MAX_SAVED_ADDRESSES) {
      return res.status(400).json({ success: false, message: `That would make ${total} contacts. The limit is ${MAX_SAVED_ADDRESSES}.` });
    }
    // Defaults inside an import: keep only the first Default From / Default To row.
    let seenFrom = false, seenTo = false;
    const fresh = rows.map((r) => {
      const row = { ...r, isDefault: false };
      if (row.isDefaultFrom) { if (seenFrom) row.isDefaultFrom = false; seenFrom = true; row.isDefault = row.isDefaultFrom; }
      if (row.isDefaultTo) { if (seenTo) row.isDefaultTo = false; seenTo = true; }
      return row;
    });
    if (erase) user.savedAddresses = [] as any;
    for (const row of fresh) {
      user.savedAddresses.push(row as any);
      if (row.isDefaultFrom || row.isDefaultTo) applyAddressDefaults(user.savedAddresses as any[], user.savedAddresses[user.savedAddresses.length - 1]);
    }
    await user.save();
    res.json({ success: true, message: `${fresh.length} contact${fresh.length === 1 ? '' : 's'} imported.`, imported: fresh.length, addresses: user.savedAddresses });
  } catch (error) { next(error); }
};

// ── DELETE /api/auth/addresses/:addressId ────────────────────────────────────
export const deleteSavedAddress = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    user.savedAddresses = user.savedAddresses.filter(
      (a: any) => a._id.toString() !== req.params.addressId
    );
    await user.save();
    res.json({ success: true, message: 'Address removed.', addresses: user.savedAddresses });
  } catch (error) { next(error); }
};

// ── Packages ─────────────────────────────────────────────────────────────────
export const getPackages = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    res.json({ success: true, packages: user?.savedPackages || [] });
  } catch (error) { next(error); }
};

// The unit a person works in is their saved Settings choice (default metric, same as netParcel).
const packageUnits = (user: any) =>
  user?.settings?.unit === 'imperial'
    ? { dimensionUnit: 'in', weightUnit: 'lbs' }
    : { dimensionUnit: 'cm', weightUnit: 'kg' };

export const addPackage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    const parsed = cleanPackage(req.body);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    if (user.savedPackages.length >= MAX_SAVED_PACKAGES) {
      return res.status(400).json({ success: false, message: `You can save up to ${MAX_SAVED_PACKAGES} packages. Delete some before adding more.` });
    }
    user.savedPackages.push({ ...parsed.value, ...packageUnits(user) } as any);
    await user.save();
    res.json({ success: true, message: 'Package saved.', packages: user.savedPackages });
  } catch (error) { next(error); }
};

// ── PUT /api/auth/packages/:packageId ────────────────────────────────────────
// A saved package keeps the units it was created with, so its numbers never change meaning on edit.
export const updatePackage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    const pkg: any = user.savedPackages.find((p: any) => p._id.toString() === req.params.packageId);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package not found.' });
    const parsed = cleanPackage(req.body);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    pkg.set(parsed.value);
    await user.save();
    res.json({ success: true, message: 'Package updated.', packages: user.savedPackages });
  } catch (error) { next(error); }
};

export const deletePackage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    user.savedPackages = user.savedPackages.filter(
      (p: any) => p._id.toString() !== req.params.packageId
    );
    await user.save();
    res.json({ success: true, message: 'Package removed.', packages: user.savedPackages });
  } catch (error) { next(error); }
};

// ── Products ──────────────────────────────────────────────────────────────────
export const getProducts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    res.json({ success: true, products: user?.savedProducts || [] });
  } catch (error) { next(error); }
};

export const addProduct = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    const parsed = cleanProduct(req.body);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    if (user.savedProducts.length >= MAX_SAVED_PRODUCTS) {
      return res.status(400).json({ success: false, message: `You can save up to ${MAX_SAVED_PRODUCTS} products. Delete some before adding more.` });
    }
    user.savedProducts.push(parsed.value as any);
    await user.save();
    res.json({ success: true, message: 'Product saved.', products: user.savedProducts });
  } catch (error) { next(error); }
};

// ── PUT /api/auth/products/:productId ────────────────────────────────────────
export const updateProduct = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    const prod: any = user.savedProducts.find((p: any) => p._id.toString() === req.params.productId);
    if (!prod) return res.status(404).json({ success: false, message: 'Product not found.' });
    const parsed = cleanProduct(req.body);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    prod.set(parsed.value);
    await user.save();
    res.json({ success: true, message: 'Product updated.', products: user.savedProducts });
  } catch (error) { next(error); }
};

// ── POST /api/auth/products/import ───────────────────────────────────────────
// Body: { csv: string, erase?: boolean }. The whole file must be valid or nothing is imported.
export const importProducts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    const { rows, errors } = importCsv(req.body?.csv, PRODUCT_CSV_COLUMNS, cleanProduct, ['productName', 'productCode', 'description', 'harmonizedCode']);
    if (errors.length) return res.status(400).json({ success: false, message: errors[0], errors });
    const erase = req.body?.erase === true;
    const total = (erase ? 0 : user.savedProducts.length) + rows.length;
    if (total > MAX_SAVED_PRODUCTS) {
      return res.status(400).json({ success: false, message: `That would make ${total} products. The limit is ${MAX_SAVED_PRODUCTS}.` });
    }
    if (erase) user.savedProducts = [] as any;
    for (const row of rows) user.savedProducts.push(row as any);
    await user.save();
    res.json({ success: true, message: `${rows.length} product${rows.length === 1 ? '' : 's'} imported.`, imported: rows.length, products: user.savedProducts });
  } catch (error) { next(error); }
};

export const deleteProduct = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    user.savedProducts = user.savedProducts.filter(
      (p: any) => p._id.toString() !== req.params.productId
    );
    await user.save();
    res.json({ success: true, message: 'Product removed.', products: user.savedProducts });
  } catch (error) { next(error); }
};

// ── Tickets ───────────────────────────────────────────────────────────────────
// Customer-facing vocabulary follows netParcel: Types Billing / Tech Support / Others, Status Initiated / In Progress / Closed.
// Stored values are unchanged ('open' | 'in_progress' | 'closed', free-text type) because the admin Support page and its
// counters read them. Old tickets are mapped on the way out, so nothing needs migrating.
const TICKET_TYPES = ['Billing', 'Tech Support', 'Others'] as const;
const TICKET_STATUS_LABEL: Record<string, string> = { open: 'Initiated', in_progress: 'In Progress', closed: 'Closed' };
const ticketTypeLabel = (raw: unknown): string => {
  const t = String(raw || '').toLowerCase();
  if (t.includes('bill') || t.includes('rate dispute')) return 'Billing';
  if (t.includes('tech')) return 'Tech Support';
  return 'Others';
};
/** Older tickets have no number: they are numbered by position (the list only ever grows at the end). */
const effectiveTicketNumber = (t: any, index: number): number => (typeof t.ticketNumber === 'number' ? t.ticketNumber : index + 1);

const serializeTicket = (t: any, index: number) => ({
  _id: t._id,
  ticketNumber: effectiveTicketNumber(t, index),
  subject: t.subject,
  type: ticketTypeLabel(t.type),
  status: t.status,
  statusLabel: TICKET_STATUS_LABEL[t.status] || 'Initiated',
  orderNumber: t.orderNumber || '',
  contactEmail: t.contactEmail || '',
  message: t.message,
  adminNote: t.adminNote || '',
  handledAt: t.handledAt,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
});

const startOfDay = (v: unknown, offsetMin: number, end: boolean): Date | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(asString(v, 10));
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], end ? 23 : 0, end ? 59 : 0, end ? 59 : 0, end ? 999 : 0) + offsetMin * 60000;
  return Number.isFinite(ms) ? new Date(ms) : null;
};

// GET /api/auth/tickets?dateFrom&dateTo&ticketNumber&orderNumber&type&status&tzOffset — every filter optional.
export const getTickets = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    const q = req.query;
    const offset = Math.max(-840, Math.min(840, parseInt(String(q.tzOffset ?? '0'), 10) || 0));
    const from = startOfDay(q.dateFrom, offset, false);
    const to = startOfDay(q.dateTo, offset, true);
    const number = asString(q.ticketNumber, 12).replace(/^#/, '');
    const order = asString(q.orderNumber, 40).toLowerCase();
    const type = asString(q.type, 20);
    const statusWanted = asString(q.status, 20).toLowerCase().replace(/\s+/g, '_');
    const statusKey = Object.entries(TICKET_STATUS_LABEL).find(([k, v]) => k === statusWanted || v.toLowerCase().replace(/\s+/g, '_') === statusWanted)?.[0];

    const attachments = await attachmentsByTicket(user ? [user._id] : []);
    const tickets = (user?.tickets || [])
      .map((t: any, i: number) => ({ ...serializeTicket(t, i), attachments: attachments.get(String(t._id)) || [] }))
      .filter((t: any) => {
        if (from && new Date(t.createdAt) < from) return false;
        if (to && new Date(t.createdAt) > to) return false;
        if (number && String(t.ticketNumber) !== number) return false;
        if (order && !t.orderNumber.toLowerCase().includes(order)) return false;
        if (type && type !== 'All' && t.type !== type) return false;
        if (statusKey && t.status !== statusKey) return false;
        return true;
      })
      .sort((a: any, b: any) => b.ticketNumber - a.ticketNumber);
    res.json({ success: true, tickets });
  } catch (error) { next(error); }
};

export const createTicket = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

    // Whitelisted fields only: the body never decides status, number or notes.
    const subject = asString(req.body?.subject, 150);
    const message = asString(req.body?.message, 400);
    const type = asString(req.body?.type, 20);
    const orderNumber = asString(req.body?.orderNumber, 40);
    const email = asString(req.body?.contactEmail, 254).toLowerCase();
    if (!subject || !message) return res.status(400).json({ success: false, message: 'Subject and comments are required.' });
    if (!(TICKET_TYPES as readonly string[]).includes(type)) return res.status(400).json({ success: false, message: 'Please choose a ticket type.' });
    if (email && !isSingleEmail(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });

    const ticketNumber = user.tickets.reduce((max: number, t: any, i: number) => Math.max(max, effectiveTicketNumber(t, i)), 0) + 1;
    user.tickets.push({ ticketNumber, subject, type, message, orderNumber: orderNumber || undefined, contactEmail: email || user.email, status: 'open' } as any);
    await user.save();
    const created = serializeTicket(user.tickets[user.tickets.length - 1], user.tickets.length - 1);
    res.json({ success: true, message: 'Ticket submitted.', ticket: created });
  } catch (error) { next(error); }
};

// ── Stores (connection requests) ──────────────────────────────────────────────
// Saving a store does not connect anything. It records the request on the account and our team finishes the integration.
const serializeStore = (s: any) => ({ _id: s._id, platform: s.platform, storeName: s.storeName, storeUrl: s.storeUrl, status: s.status || 'Pending setup', createdAt: s.createdAt });

const cleanStoreUrl = (raw: string): string | null => {
  const text = raw.trim();
  if (!text || /\s/.test(text)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.includes('.') || url.username || url.password) return null;
    return url.toString().replace(/\/$/, '').slice(0, 200);
  } catch { return null; }
};

export const getStores = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    res.json({ success: true, stores: (user?.storeRequests || []).map(serializeStore) });
  } catch (error) { next(error); }
};

export const addStore = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const platform = asString(req.body?.platform, 40);
    const storeName = asString(req.body?.storeName, 80);
    const storeUrl = cleanStoreUrl(asString(req.body?.storeUrl, 200));
    if (!(STORE_PLATFORMS as readonly string[]).includes(platform)) return res.status(400).json({ success: false, message: 'Please choose a platform.' });
    if (!storeName) return res.status(400).json({ success: false, message: 'Store name is required.' });
    if (!storeUrl) return res.status(400).json({ success: false, message: 'Please enter a valid store URL, for example https://mystore.com.' });

    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    if (user.storeRequests.length >= MAX_STORE_REQUESTS) return res.status(400).json({ success: false, message: `You can save up to ${MAX_STORE_REQUESTS} stores. Remove one first.` });
    if (user.storeRequests.some((s: any) => s.platform === platform && s.storeUrl.toLowerCase() === storeUrl.toLowerCase())) {
      return res.status(409).json({ success: false, message: 'This store is already saved.' });
    }
    user.storeRequests.push({ platform, storeName, storeUrl, status: 'Pending setup' } as any);
    await user.save();
    res.json({ success: true, message: 'Store saved. Our team will contact you to finish the integration.', stores: user.storeRequests.map(serializeStore) });
  } catch (error) { next(error); }
};

export const deleteStore = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    user.storeRequests = user.storeRequests.filter((s: any) => String(s._id) !== req.params.storeId) as any;
    await user.save();
    res.json({ success: true, message: 'Store removed.', stores: user.storeRequests.map(serializeStore) });
  } catch (error) { next(error); }
};

// ── Saved Quotes ──────────────────────────────────────────────────────────────
export const getSavedQuotes = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(parseInt(String(req.query.page || '1'), 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '10'), 10) || 10, 1), 50);
    const filter = { user: (req as any).user.userId };

    const [quotes, total] = await Promise.all([
      SavedQuote.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
      SavedQuote.countDocuments(filter),
    ]);

    res.json({
      success: true,
      quotes,
      pagination: { page, limit, total, pages: Math.max(Math.ceil(total / limit), 1) },
    });
  } catch (error) { next(error); }
};

export const deleteSavedQuote = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await SavedQuote.deleteOne({ _id: req.params.quoteId, user: (req as any).user.userId });
    res.json({ success: true, message: 'Quote removed.' });
  } catch (error) { next(error); }
};

// ── Update full profile (incl. company + address) ───────────────────────────
export const updateFullProfile = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { firstName, lastName, phone, company, address, invoicingEmail } = req.body;
    const invoicing = invoicingEmail === undefined ? undefined : asString(invoicingEmail, 254).toLowerCase();
    if (invoicing && !isSingleEmail(invoicing)) return res.status(400).json({ success: false, message: 'Enter a valid invoicing email.' });
    // Plain strings only, so objects like {"$ne":""} never reach the update.
    const addr = address && typeof address === 'object' ? {
      street: asString(address.street, 200), street2: asString(address.street2, 200), city: asString(address.city, 100),
      province: asString(address.province, 50), postalCode: asString(address.postalCode, 20), country: asString(address.country, 2) || 'CA',
    } : undefined;
    const user = await User.findByIdAndUpdate(
      (req as any).user.userId,
      { firstName, lastName, phone, company: typeof company === 'string' ? company.trim().slice(0, 120) : undefined, address: addr, invoicingEmail: invoicing },
      { new: true, runValidators: true }
    );
    res.json({ success: true, message: 'Profile updated.', user });
  } catch (error) { next(error); }
};

// ── System Settings (netParcel "Settings" page) ──────────────────────────────
export const getSettings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    res.json({ success: true, settings: serializeSettings(user) });
  } catch (error) { next(error); }
};

export const updateSettings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = parseSettingsInput(req.body);
    if (!input) return res.status(400).json({ success: false, message: 'One of the settings has an invalid value.' });

    // Only whitelisted keys are written, one by one, so nothing else on the account can be touched from here.
    const $set: Record<string, any> = { settingsSavedAt: new Date() };
    for (const [key, value] of Object.entries(input)) $set[`settings.${key}`] = value;

    const user = await User.findByIdAndUpdate((req as any).user.userId, { $set }, { new: true, runValidators: true });
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    res.json({ success: true, message: 'Settings saved.', settings: serializeSettings(user) });
  } catch (error) { next(error); }
};
