import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import Shipment from '../models/Shipment';
import Adjustment from '../models/Adjustment';
import { asString, clampInt, escapeRegex } from '../utils/sanitize';

const MAX_ROWS = 500;

const parseDay = (value: unknown, endOfDay: boolean): Date | null => {
  const text = asString(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const date = new Date(`${text}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * GET /payments/history — the signed-in user's own card/PayPal charges: paid (or since refunded) shipments and
 * paid invoice adjustments on those shipments. Guest shipments and other people's data are never returned.
 * Query: from, to (YYYY-MM-DD), chargeFor (all|shipment|invoice), q (reference), limit (20-50 or "all"), page.
 */
export const getPaymentHistory = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = new mongoose.Types.ObjectId((req as any).user.userId);
    const from = parseDay(req.query.from, false);
    const to = parseDay(req.query.to, true);
    const chargeFor = ['shipment', 'invoice'].includes(asString(req.query.chargeFor, 10)) ? asString(req.query.chargeFor, 10) : 'all';
    const q = asString(req.query.q, 60);
    const all = asString(req.query.limit, 5).toLowerCase() === 'all';
    const limit = all ? MAX_ROWS : clampInt(req.query.limit, 20, 1, 50);
    const page = all ? 1 : clampInt(req.query.page, 1, 1, 100000);


    type Row = { type: 'shipment' | 'invoice'; id: string; reference: string; shipmentNumber: string; date: Date; method?: string; amount: number; currency: string; status: string; cardBrand?: string; cardLast4?: string; cardExpMonth?: number; cardExpYear?: number };
    const rows: Row[] = [];
    const cardOf = (p: any) => (p?.cardLast4 ? { cardBrand: p.cardBrand, cardLast4: p.cardLast4, cardExpMonth: p.cardExpMonth, cardExpYear: p.cardExpYear } : {});

    // Every shipment of this user that was actually charged, whatever the chargeFor filter (invoice rows hang off them).
    const shipments = await Shipment.find({
      userId, isGuest: { $ne: true }, 'payment.status': { $in: ['completed', 'refunded'] },
    }).select('shipmentNumber payment createdAt').lean();

    if (chargeFor !== 'invoice') {
      for (const s of shipments) {
        const date = s.payment?.paidAt || s.createdAt;
        rows.push({
          type: 'shipment', id: String(s._id), reference: s.shipmentNumber, shipmentNumber: s.shipmentNumber, date,
          method: s.payment?.method, amount: Number(s.payment?.amount || 0), currency: s.payment?.currency || 'CAD',
          status: s.payment?.status === 'refunded' ? 'Refunded' : 'Paid', ...cardOf(s.payment),
        });
      }
    }

    if (chargeFor !== 'shipment' && shipments.length) {
      const byId = new Map(shipments.map(s => [String(s._id), s]));
      const adjustments = await Adjustment.find({ shipmentId: { $in: shipments.map(s => s._id) }, status: 'succeeded' }).lean();
      for (const a of adjustments as any[]) {
        const parent = byId.get(String(a.shipmentId));
        if (!parent) continue;
        rows.push({
          type: 'invoice', id: String(a._id), reference: a.invoiceReference, shipmentNumber: parent.shipmentNumber, date: a.createdAt,
          method: parent.payment?.method, amount: Number(a.amount || 0), currency: a.currency || parent.payment?.currency || 'CAD', status: 'Paid', ...cardOf(parent.payment),
        });
      }
    }

    const needle = q ? new RegExp(escapeRegex(q), 'i') : null;
    const filtered = rows
      .filter(r => (!from || r.date >= from) && (!to || r.date <= to))
      .filter(r => !needle || needle.test(r.reference) || needle.test(r.shipmentNumber))
      .sort((a, b) => +new Date(b.date) - +new Date(a.date));

    // Most recent paid shipment that has stored card details (account page "Last 4 digits" / expiry), whatever the filters.
    const withCard = shipments
      .filter(s => s.payment?.status === 'completed' && (s.payment as any)?.cardLast4)
      .sort((a, b) => +new Date((b.payment?.paidAt || b.createdAt) as any) - +new Date((a.payment?.paidAt || a.createdAt) as any))[0];
    const card = withCard ? cardOf(withCard.payment) : null;

    const total = filtered.length;
    const start = (page - 1) * limit;
    res.json({
      success: true,
      transactions: filtered.slice(start, start + limit),
      card, total, page, pages: Math.max(1, Math.ceil(total / limit)), limit,
    });
  } catch (error) { next(error); }
};
