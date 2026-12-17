import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import User from '../models/User';
import Shipment from '../models/Shipment';
import Adjustment from '../models/Adjustment';
import ContactMessage from '../models/ContactMessage';
import { attachmentsByTicket } from './ticket-attachment.controller';
import { asString, clampInt, escapeRegex } from '../utils/sanitize';
import { requestError } from '../utils/shipment-access';
import netparcelService from '../services/netparcel.service';

// Admin-only management routes: customers, support tickets, contact messages and weight adjustments.
// Every route is mounted behind authenticate + requireAdmin, and every change is written to the admin audit log.

const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);
const pages = (page: number, limit: number, total: number) => ({ page, limit, total, pages: Math.max(Math.ceil(total / limit), 1) });
const TICKET_STATUSES = ['open', 'in_progress', 'closed'] as const;

// ── Counts for the menu badges ────────────────────────────────────────────────
// GET /api/admin/inbox-counts
export const getInboxCounts = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [tickets, newMessages, failedAdjustments] = await Promise.all([
      User.aggregate([{ $unwind: '$tickets' }, { $match: { 'tickets.status': { $in: ['open', 'in_progress'] } } }, { $count: 'n' }]),
      ContactMessage.countDocuments({ status: 'new' }),
      Adjustment.countDocuments({ status: 'needs_attention' }),
    ]);
    res.json({ success: true, openTickets: tickets[0]?.n || 0, newMessages, failedAdjustments });
  } catch (error) { next(error); }
};

// ── Customers ─────────────────────────────────────────────────────────────────
// GET /api/admin/users/:id — the account, its tickets and its recent shipments.
export const getCustomerDetail = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    if (!isId(id)) throw requestError(400, 'Invalid customer.');
    const user: any = await User.findById(id).lean();
    if (!user || user.role !== 'customer') throw requestError(404, 'Customer not found.');

    const [shipments, totals] = await Promise.all([
      Shipment.find({ userId: id })
        .select('shipmentNumber trackingNumber status selectedRate.carrierName selectedRate.serviceName payment.amount payment.currency payment.status shipper.city shipper.country recipient.city recipient.country createdAt')
        .sort({ createdAt: -1 }).limit(50).lean(),
      Shipment.aggregate([
        { $match: { userId: new mongoose.Types.ObjectId(id) } },
        { $group: {
          _id: null,
          shipments: { $sum: 1 },
          paid: { $sum: { $cond: [{ $eq: ['$payment.status', 'completed'] }, 1, 0] } },
          spent: { $sum: { $cond: [{ $eq: ['$payment.status', 'completed'] }, { $ifNull: ['$payment.amount', 0] }, 0] } },
        } },
      ]),
    ]);

    res.json({
      success: true,
      customer: {
        id: user._id, firstName: user.firstName, lastName: user.lastName, email: user.email, phone: user.phone,
        company: user.company, address: user.address, isActive: user.isActive !== false, emailVerified: !!user.emailVerified,
        createdAt: user.createdAt, savedAddresses: (user.savedAddresses || []).length,
        savedPackages: (user.savedPackages || []).length, savedProducts: (user.savedProducts || []).length,
        tickets: (user.tickets || []).slice().reverse(),
      },
      totals: { shipments: totals[0]?.shipments || 0, paid: totals[0]?.paid || 0, spent: totals[0]?.spent || 0 },
      shipments,
    });
  } catch (error) { next(error); }
};

// PATCH /api/admin/users/:id/active  { isActive: boolean }
// A deactivated customer cannot sign in (login already refuses inactive accounts). Admin accounts and the
// caller's own account cannot be changed from here.
export const setCustomerActive = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    if (!isId(id)) throw requestError(400, 'Invalid customer.');
    if (typeof req.body?.isActive !== 'boolean') throw requestError(400, 'isActive must be true or false.');
    if (String((req as any).user?.userId) === id) throw requestError(400, 'You cannot change your own account here.');

    const updated: any = await User.findOneAndUpdate({ _id: id, role: 'customer' }, { $set: { isActive: req.body.isActive } }, { new: true }).lean();
    if (!updated) throw requestError(404, 'Customer not found.');
    res.json({ success: true, message: req.body.isActive ? 'Account reactivated.' : 'Account deactivated.', isActive: updated.isActive !== false });
  } catch (error) { next(error); }
};

// ── Support tickets (kept on each customer's account) ────────────────────────
// GET /api/admin/tickets?status=open|in_progress|closed&search=&page=&limit=
export const listTickets = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 20, 1, 100);
    const status = asString(req.query.status, 20);
    const search = asString(req.query.search, 100);

    const match: any = {};
    if ((TICKET_STATUSES as readonly string[]).includes(status)) match['tickets.status'] = status;
    if (search) {
      const re = { $regex: escapeRegex(search), $options: 'i' };
      match.$or = [{ 'tickets.subject': re }, { 'tickets.orderNumber': re }, { email: re }, { firstName: re }, { lastName: re }];
    }

    const base: any[] = [{ $match: { 'tickets.0': { $exists: true } } }, { $unwind: '$tickets' }, { $match: match }];
    const [rows, count, byStatus] = await Promise.all([
      User.aggregate([
        ...base, { $sort: { 'tickets.createdAt': -1 } }, { $skip: (page - 1) * limit }, { $limit: limit },
        { $project: { _id: 0, userId: '$_id', customer: { $concat: ['$firstName', ' ', '$lastName'] }, email: 1, ticket: '$tickets' } },
      ]),
      User.aggregate([...base, { $count: 'n' }]),
      User.aggregate([{ $match: { 'tickets.0': { $exists: true } } }, { $unwind: '$tickets' }, { $group: { _id: '$tickets.status', n: { $sum: 1 } } }]),
    ]);
    const counts: Record<string, number> = { open: 0, in_progress: 0, closed: 0 };
    byStatus.forEach((r: any) => { if (r._id in counts) counts[r._id] = r.n; });
    const files = await attachmentsByTicket(Array.from(new Set(rows.map((r: any) => String(r.userId)))).map(id => new mongoose.Types.ObjectId(id)));
    rows.forEach((r: any) => { r.ticket = { ...r.ticket, attachments: files.get(String(r.ticket._id)) || [] }; });
    res.json({ success: true, tickets: rows, counts, pagination: pages(page, limit, count[0]?.n || 0) });
  } catch (error) { next(error); }
};

// PATCH /api/admin/tickets/:userId/:ticketId  { status?, adminNote? }
export const updateTicket = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { userId, ticketId } = req.params;
    if (!isId(userId) || !isId(ticketId)) throw requestError(400, 'Invalid ticket.');
    const set: Record<string, any> = {};
    if (req.body?.status !== undefined) {
      if (!(TICKET_STATUSES as readonly string[]).includes(req.body.status)) throw requestError(400, 'Status must be open, in_progress or closed.');
      set['tickets.$.status'] = req.body.status;
      set['tickets.$.handledAt'] = new Date();
    }
    if (req.body?.adminNote !== undefined) {
      if (typeof req.body.adminNote !== 'string') throw requestError(400, 'The note must be text.');
      set['tickets.$.adminNote'] = req.body.adminNote.trim().slice(0, 1000);
    }
    if (!Object.keys(set).length) throw requestError(400, 'Nothing to update.');
    set['tickets.$.updatedAt'] = new Date();

    const result = await User.updateOne({ _id: userId, 'tickets._id': ticketId }, { $set: set });
    if (!result.matchedCount) throw requestError(404, 'Ticket not found.');
    res.json({ success: true, message: 'Ticket updated.' });
  } catch (error) { next(error); }
};

// ── Contact form messages ─────────────────────────────────────────────────────
// GET /api/admin/messages?status=new|handled&search=&page=&limit=
export const listMessages = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 20, 1, 100);
    const status = asString(req.query.status, 10);
    const search = asString(req.query.search, 100);
    const query: any = {};
    if (status === 'new' || status === 'handled') query.status = status;
    if (search) {
      const re = { $regex: escapeRegex(search), $options: 'i' };
      query.$or = [{ name: re }, { email: re }, { subject: re }, { message: re }];
    }
    const [messages, total, newCount] = await Promise.all([
      ContactMessage.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ContactMessage.countDocuments(query),
      ContactMessage.countDocuments({ status: 'new' }),
    ]);
    res.json({ success: true, messages, newCount, pagination: pages(page, limit, total) });
  } catch (error) { next(error); }
};

// PATCH /api/admin/messages/:id  { status?: 'new'|'handled', note?: string }
export const updateMessage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    if (!isId(id)) throw requestError(400, 'Invalid message.');
    const set: Record<string, any> = {};
    if (req.body?.status !== undefined) {
      if (req.body.status !== 'new' && req.body.status !== 'handled') throw requestError(400, 'Status must be new or handled.');
      set.status = req.body.status;
      set.handledAt = req.body.status === 'handled' ? new Date() : undefined;
      set.handledBy = req.body.status === 'handled' ? String((req as any).user?.userId || '') : undefined;
    }
    if (req.body?.note !== undefined) {
      if (typeof req.body.note !== 'string') throw requestError(400, 'The note must be text.');
      set.note = req.body.note.trim().slice(0, 1000);
    }
    if (!Object.keys(set).length) throw requestError(400, 'Nothing to update.');
    const updated = await ContactMessage.findByIdAndUpdate(id, { $set: set }, { new: true }).lean();
    if (!updated) throw requestError(404, 'Message not found.');
    res.json({ success: true, message: 'Message updated.' });
  } catch (error) { next(error); }
};

// ── Weight adjustments ────────────────────────────────────────────────────────
// GET /api/admin/adjustments?status=&page=&limit=
export const listAdjustments = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 20, 1, 100);
    const status = asString(req.query.status, 30);
    const query: any = status ? { status } : {};
    const [rows, total, byStatus] = await Promise.all([
      Adjustment.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Adjustment.countDocuments(query),
      Adjustment.aggregate([{ $group: { _id: '$status', n: { $sum: 1 }, amount: { $sum: { $ifNull: ['$amount', 0] } } } }]),
    ]);
    const ids = [...new Set(rows.map((r: any) => String(r.shipmentId)))];
    const shipments = await Shipment.find({ _id: { $in: ids } }).select('shipmentNumber trackingNumber guestEmail').lean();
    const byId = new Map(shipments.map((s: any) => [String(s._id), s]));
    const adjustments = rows.map((r: any) => {
      const s: any = byId.get(String(r.shipmentId));
      return { ...r, shipmentNumber: s?.shipmentNumber, trackingNumber: s?.trackingNumber };
    });
    res.json({ success: true, adjustments, summary: byStatus.map((r: any) => ({ status: r._id, count: r.n, amount: r.amount })), pagination: pages(page, limit, total) });
  } catch (error) { next(error); }
};

// ── What netParcel itself says about an order (read-only) ─────────────────────
// GET /api/admin/netparcel/orders/:orderId
// Used to see which fields netParcel returns (for example billed weight and billed charge after a carrier adjustment).
// Label documents are removed: they are large and not needed here.
export const getNetparcelOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = Number(req.params.orderId);
    if (!Number.isInteger(orderId) || orderId <= 0) throw requestError(400, 'Enter a netParcel order number.');
    const raw = await netparcelService.getOrderRaw(orderId);
    const strip = (value: any, depth = 0): any => {
      if (Array.isArray(value)) return value.slice(0, 50).map((v) => strip(v, depth + 1));
      if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'documents' && k !== 'base64_encoded_string').map(([k, v]) => [k, depth > 6 ? '[deep]' : strip(v, depth + 1)]));
      }
      return typeof value === 'string' && value.length > 300 ? value.slice(0, 300) + '…' : value;
    };
    res.json({ success: true, orderId, netparcel: strip(raw) });
  } catch (error) { next(error); }
};
