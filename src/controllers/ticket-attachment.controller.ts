import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import User from '../models/User';
import TicketAttachment from '../models/TicketAttachment';
import { asString } from '../utils/sanitize';
import { requestError } from '../utils/shipment-access';

// Ticket documents. Only PDF / PNG / JPG, max 2 MB, identified by the real file signature (never by the name or the
// browser-declared type), stored in their own collection and only ever served as a download.

export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_TICKET = 3;
export const MAX_ATTACHMENTS_PER_USER = 20;
/** Largest base64 text that can decode to MAX_ATTACHMENT_BYTES (plus a little slack for the JSON envelope). */
export const ATTACHMENT_BODY_LIMIT = '3mb';

type Detected = { mime: 'application/pdf' | 'image/png' | 'image/jpeg'; ext: 'pdf' | 'png' | 'jpg' };

const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);

/** Identify the file from its first bytes. Anything else (HTML, SVG, scripts, executables) is rejected. */
export const detectFileType = (buf: Buffer): Detected | null => {
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  return null;
};

/** A safe file name: no path parts, control characters or quotes. */
const cleanName = (raw: string, max: number): string =>
  raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, max);

const serializeAttachment = (a: any) => ({ _id: a._id, ticketId: a.ticketId, displayName: a.displayName, originalName: a.originalName, mimeType: a.mimeType, size: a.size, createdAt: a.createdAt });

/** Metadata (never the bytes) of every attachment of a user's tickets, grouped by ticket id. */
export const attachmentsByTicket = async (userIds: unknown[]): Promise<Map<string, any[]>> => {
  const map = new Map<string, any[]>();
  if (!userIds.length) return map;
  const rows = await TicketAttachment.find({ userId: { $in: userIds } }).select('-data').sort({ createdAt: 1 }).lean();
  for (const r of rows) {
    const key = String(r.ticketId);
    map.set(key, [...(map.get(key) || []), serializeAttachment(r)]);
  }
  return map;
};

// POST /api/auth/tickets/:ticketId/attachments  { fileName?, originalName, data(base64) }
export const uploadTicketAttachment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = (req as any).user.userId;
    const { ticketId } = req.params;
    if (!isId(ticketId)) throw requestError(400, 'Invalid ticket.');
    const user = await User.findById(userId).select('tickets._id');
    if (!user || !(user.tickets as any[]).some(t => String(t._id) === ticketId)) throw requestError(404, 'Ticket not found.');

    const b64 = typeof req.body?.data === 'string' ? req.body.data : '';
    if (!b64) throw requestError(400, 'Please choose a file.');
    // Reject oversize before decoding. 4 base64 chars carry 3 bytes.
    if (b64.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 4) throw requestError(413, 'The file is larger than 2 MB.');
    if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw requestError(400, 'The file could not be read.');
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) throw requestError(400, 'The file is empty.');
    if (buf.length > MAX_ATTACHMENT_BYTES) throw requestError(413, 'The file is larger than 2 MB.');

    const detected = detectFileType(buf);
    if (!detected) throw requestError(400, 'Only PDF, PNG or JPG files are accepted.');

    const originalName = cleanName(asString(req.body?.originalName, 200), 200) || `document.${detected.ext}`;
    let displayName = cleanName(asString(req.body?.fileName, 80), 80);
    if (!displayName) displayName = cleanName(originalName.replace(/\.[A-Za-z0-9]{1,5}$/, ''), 80) || 'document';

    const [perTicket, perUser] = await Promise.all([
      TicketAttachment.countDocuments({ userId, ticketId }),
      TicketAttachment.countDocuments({ userId }),
    ]);
    if (perTicket >= MAX_ATTACHMENTS_PER_TICKET) throw requestError(400, `A ticket can have at most ${MAX_ATTACHMENTS_PER_TICKET} documents.`);
    if (perUser >= MAX_ATTACHMENTS_PER_USER) throw requestError(400, `You can store at most ${MAX_ATTACHMENTS_PER_USER} ticket documents.`);

    const created = await TicketAttachment.create({
      userId: new mongoose.Types.ObjectId(userId), ticketId: new mongoose.Types.ObjectId(ticketId),
      originalName, displayName, mimeType: detected.mime, size: buf.length, data: buf,
    });
    res.json({ success: true, message: 'Document attached.', attachment: serializeAttachment(created) });
  } catch (error) { next(error); }
};

const sendDownload = (res: Response, a: any) => {
  const ext = a.mimeType === 'application/pdf' ? 'pdf' : a.mimeType === 'image/png' ? 'png' : 'jpg';
  const base = cleanName(String(a.displayName || 'document'), 80) || 'document';
  const filename = `${base}.${ext}`;
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.setHeader('Content-Type', a.mimeType);
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Length', String(a.data.length));
  res.end(a.data);
};

// GET /api/auth/tickets/attachments/:id — only the owner.
export const downloadTicketAttachment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!isId(req.params.id)) throw requestError(400, 'Invalid document.');
    const a = await TicketAttachment.findOne({ _id: req.params.id, userId: (req as any).user.userId });
    if (!a) throw requestError(404, 'Document not found.');
    sendDownload(res, a);
  } catch (error) { next(error); }
};

// GET /api/admin/tickets/attachments/:id — mounted behind requireAdmin.
export const adminDownloadTicketAttachment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!isId(req.params.id)) throw requestError(400, 'Invalid document.');
    const a = await TicketAttachment.findById(req.params.id);
    if (!a) throw requestError(404, 'Document not found.');
    sendDownload(res, a);
  } catch (error) { next(error); }
};
