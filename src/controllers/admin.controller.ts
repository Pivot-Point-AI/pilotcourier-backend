import { Request, Response, NextFunction } from 'express';
import Shipment from '../models/Shipment';
import User from '../models/User';
import NewsletterSubscriber from '../models/NewsletterSubscriber';
import AdminAudit from '../models/AdminAudit';
import emailService from '../services/email.service';
import { asString, escapeRegex, clampInt } from '../utils/sanitize';
import { generateLabelForShipment } from './shipment.controller';
import logger from '../utils/logger';
import { refundShipmentPayment } from '../services/refund.service';

const SHIPMENT_STATUSES = ['quote', 'pending_payment', 'paid', 'label_pending', 'label_generated', 'pickup_scheduled',
  'in_transit', 'out_for_delivery', 'delivered', 'cancelled', 'refund_requested', 'refunded'];

// Shipments that wait for a person: a paid booking whose label is not made, a customs review not yet
// confirmed, or a cancelled paid booking that has not been refunded.
const NEEDS_ACTION: any = {
  'payment.status': 'completed',
  $or: [
    { status: 'label_pending' },
    { status: { $ne: 'cancelled' }, 'customsReview.required': true, 'customsReview.approvedAt': { $exists: false } },
    { status: 'cancelled', 'payment.refundId': null },
  ],
};

// GET /api/admin/shipments
export const getAllShipments = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status } = req.query;
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 20, 1, 100);
    const searchText = asString(req.query.search, 100);

    const query: any = {};
    if (typeof status === 'string' && status && status !== 'all') query.status = status;
    const and: any[] = [];
    if (req.query.needsAction === '1') and.push(NEEDS_ACTION);
    if (searchText) {
      const pattern = escapeRegex(searchText);
      and.push({ $or: [
        { shipmentNumber: { $regex: pattern, $options: 'i' } },
        { trackingNumber: { $regex: pattern, $options: 'i' } },
        { guestEmail: { $regex: pattern, $options: 'i' } },
        { 'shipper.name': { $regex: pattern, $options: 'i' } },
        { 'recipient.name': { $regex: pattern, $options: 'i' } },
      ] });
    }
    if (and.length) query.$and = and;

    const shipments = await Shipment.find(query)
      .populate('userId', 'firstName lastName email phone')
      .sort({ createdAt: -1 })
      .skip((+page - 1) * +limit)
      .limit(+limit)
      .lean();

    const total = await Shipment.countDocuments(query);

    res.json({
      success: true,
      shipments,
      pagination: { page: +page, limit: +limit, total, pages: Math.ceil(total / +limit) },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/dashboard
export const getDashboardStats = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [
      totalShipments,
      todayShipments,
      totalRevenue,
      activeShipments,
      totalUsers,
      statusBreakdown,
      needsAction,
    ] = await Promise.all([
      Shipment.countDocuments(),
      Shipment.countDocuments({ createdAt: { $gte: today } }),
      Shipment.aggregate([
        // Money actually kept: paid, not cancelled or refunded, and never added across different currencies.
        { $match: { 'payment.status': 'completed', status: { $nin: ['cancelled', 'refunded', 'refund_requested'] } } },
        { $group: { _id: { $ifNull: ['$payment.currency', 'CAD'] }, total: { $sum: '$payment.amount' } } },
      ]),
      Shipment.countDocuments({ status: { $in: ['paid', 'label_generated', 'pickup_scheduled', 'in_transit', 'out_for_delivery'] } }),
      User.countDocuments({ role: 'customer' }),
      Shipment.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      Shipment.countDocuments(NEEDS_ACTION),
    ]);

    res.json({
      success: true,
      stats: {
        totalShipments,
        todayShipments,
        totalRevenue: totalRevenue.find((r: any) => r._id === 'CAD')?.total || 0,
        revenueByCurrency: totalRevenue.map((r: any) => ({ currency: r._id, total: Math.round(r.total * 100) / 100 })),
        activeShipments,
        totalUsers,
        needsAction,
        statusBreakdown: statusBreakdown.reduce((acc: any, item) => {
          acc[item._id] = item.count;
          return acc;
        }, {}),
      },
    });
  } catch (error) {
    next(error);
  }
};

// PATCH /api/admin/shipments/:id/status
export const updateShipmentStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { status, note } = req.body;
    if (!/^[a-f\d]{24}$/i.test(id)) return res.status(400).json({ success: false, message: 'Invalid shipment ID.' });
    if (typeof status !== 'string' || !SHIPMENT_STATUSES.includes(status)) return res.status(400).json({ success: false, message: 'Unknown status.' });

    const shipment = await Shipment.findByIdAndUpdate(
      id,
      {
        status,
        $push: { statusHistory: { status, timestamp: new Date(), note } },
      },
      { new: true }
    );

    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found.' });

    // A signed-in customer's address is on their account; a guest's is on the shipment.
    let contactEmail = shipment.guestEmail || '';
    if (shipment.userId) contactEmail = (await User.findById(shipment.userId).select('email'))?.email || contactEmail;
    const notifiableStatuses = ['in_transit', 'out_for_delivery', 'delivered', 'pickup_scheduled'];
    if (contactEmail && notifiableStatuses.includes(status)) {
      try { await emailService.sendStatusUpdate(contactEmail, shipment, status); }
      catch { /* the status is saved; a mail problem must not fail the update */ }
    }

    res.json({ success: true, message: 'Status updated.', shipment });
  } catch (error) {
    next(error);
  }
};

// PATCH /api/admin/shipments/:id/price-override
export const overridePrice = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { price, note } = req.body;

    const shipment = await Shipment.findByIdAndUpdate(
      id,
      { manualPriceOverride: price, adminNotes: note },
      { new: true }
    );

    res.json({ success: true, message: 'Price overridden.', shipment });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/users
export const getAllUsers = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 20, 1, 100);
    const searchText = asString(req.query.search, 100);
    const query: any = { role: 'customer' };
    if (searchText) {
      const pattern = escapeRegex(searchText);
      query.$or = [
        { email: { $regex: pattern, $options: 'i' } },
        { firstName: { $regex: pattern, $options: 'i' } },
        { lastName: { $regex: pattern, $options: 'i' } },
      ];
    }

    const users = await User.find(query)
      .sort({ createdAt: -1 })
      .skip((+page - 1) * +limit)
      .limit(+limit)
      .lean();

    const total = await User.countDocuments(query);

    res.json({
      success: true,
      users,
      pagination: { page: +page, limit: +limit, total, pages: Math.ceil(total / +limit) },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/newsletter — footer sign-ups, newest first (for export to a mailing tool)
export const getNewsletterSubscribers = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const subscribers = await NewsletterSubscriber.find().sort({ createdAt: -1 }).select('email source createdAt -_id').lean();
    res.json({ success: true, total: subscribers.length, subscribers });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/shipments/unclaimed
// Guest shipments that are paid but not yet attached to an account, oldest first, so staff can follow up.
// The list never includes label data.
export const getUnclaimedShipments = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const shipments = await Shipment.find({ isGuest: true, userId: null, 'payment.status': 'completed', status: { $ne: 'cancelled' } })
      .select('shipmentNumber trackingNumber guestEmail guestPhone status selectedRate.carrierName selectedRate.serviceName payment.amount payment.currency payment.paidAt guestRemindersSent createdAt')
      .sort({ 'payment.paidAt': 1 })
      .limit(200)
      .lean();
    res.json({ success: true, count: shipments.length, shipments });
  } catch (error) {
    next(error);
  }
};

// POST /api/admin/shipments/:id/release-label
// Staff override for a paid guest who cannot register: emails the label to the address on the booking.
// The action is recorded in the shipment history, and the label is sent to the booking's own email only.
export const releaseGuestLabel = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    if (!/^[a-f\d]{24}$/i.test(id)) return res.status(400).json({ success: false, message: 'Invalid shipment ID.' });
    const shipment = await Shipment.findById(id).select('+documents');
    if (!shipment || !shipment.isGuest || shipment.userId) {
      return res.status(404).json({ success: false, message: 'No unclaimed guest shipment with that ID.' });
    }
    if (shipment.payment.status !== 'completed' || !shipment.guestEmail) {
      return res.status(409).json({ success: false, message: 'The shipment must be paid and have a booking email.' });
    }
    await emailService.sendLabelDelivery(shipment.guestEmail, shipment);
    await Shipment.updateOne({ _id: shipment._id }, { $push: { statusHistory: {
      status: shipment.status, timestamp: new Date(), note: `Label released to the booking email by staff (${(req as any).user?.userId})`,
    } } });
    res.json({ success: true, message: 'Label emailed to the booking address.' });
  } catch (error) {
    next(error);
  }
};

// POST /api/admin/shipments/:id/retry-label
// Books the carrier label again for a shipment that is paid but has no label. If the first attempt got no answer
// from the carrier ("uncertain") the order may exist, so staff must confirm in NetParcel that it does not.
export const retryLabel = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    if (!/^[a-f\d]{24}$/i.test(id)) return res.status(400).json({ success: false, message: 'Invalid shipment ID.' });
    const found = await Shipment.findById(id);
    if (!found || found.status !== 'label_pending' || found.payment.status !== 'completed') {
      return res.status(409).json({ success: false, message: 'Only a paid shipment waiting for its label can be retried.' });
    }
    if (found.customsReview?.required) return res.status(409).json({ success: false, message: 'Confirm customs codes before retrying the label.' });
    if (found.labelFailure === 'uncertain' && req.body?.confirmNotBooked !== true) {
      return res.status(409).json({ success: false, needsConfirmation: true,
        message: 'The carrier did not answer the first time, so the order may exist. Check NetParcel, then retry with confirmNotBooked: true.' });
    }
    // One caller wins; a second click or a second admin gets a 409 instead of a second booking.
    const claimed = await Shipment.findOneAndUpdate({ _id: id, status: 'label_pending' }, { $set: { status: 'paid' } }, { new: true });
    if (!claimed) return res.status(409).json({ success: false, message: 'Another retry is already running.' });
    const ok = await generateLabelForShipment(claimed);
    await claimed.save();
    if (ok && claimed.userId) {
      try {
        const owner = await User.findById(claimed.userId).select('email');
        if (owner?.email) await emailService.sendBookingConfirmation(owner.email, claimed, claimed.guestPhone);
      } catch (error) { logger.warn('Label email after retry failed', error); }
    }
    res.status(ok ? 200 : 502).json({ success: ok, status: claimed.status, trackingNumber: claimed.trackingNumber,
      ...(ok ? {} : { message: claimed.labelFailureMessage || 'The carrier could not create the label.', labelFailure: claimed.labelFailure }) });
  } catch (error) {
    next(error);
  }
};

// POST /api/admin/shipments/:id/refund   { amount?: number }
// A person refunds a cancelled shipment to the customer's original payment method. The amount defaults to the one the
// cancellation rule worked out; for a cancellation after the booking day staff enter it once the carrier has answered.
export const refundCancelledShipment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    if (!/^[a-f\d]{24}$/i.test(id)) return res.status(400).json({ success: false, message: 'Invalid shipment ID.' });
    const found = await Shipment.findById(id);
    if (!found || found.status !== 'cancelled') {
      return res.status(409).json({ success: false, message: 'Only a cancelled shipment can be refunded.' });
    }
    if (found.payment.status !== 'completed' || found.payment.refundId) {
      return res.status(409).json({ success: false, message: found.payment.refundId ? 'This shipment has already been refunded.' : 'This shipment was never paid.' });
    }
    const requested = req.body?.amount === undefined ? found.cancellation?.refundAmount : Number(req.body.amount);
    if (!(typeof requested === 'number' && Number.isFinite(requested) && requested > 0)) {
      return res.status(400).json({ success: false, message: 'Enter the amount to refund.' });
    }
    const amount = Math.round(requested * 100) / 100;
    if (amount > found.payment.amount + 0.001) {
      return res.status(400).json({ success: false, message: `The refund cannot be more than the customer paid ($${found.payment.amount.toFixed(2)}).` });
    }

    // One caller wins, so a double click or a second admin cannot refund twice.
    const claimed = await Shipment.findOneAndUpdate(
      { _id: id, status: 'cancelled', 'payment.status': 'completed', 'payment.refundId': { $exists: false } },
      { $set: { 'payment.refundId': 'in-progress' } }, { new: true });
    if (!claimed) return res.status(409).json({ success: false, message: 'Another refund is already running for this shipment.' });

    try {
      const result = await refundShipmentPayment(claimed, amount, `Refund for cancelled shipment ${claimed.shipmentNumber}`);
      if (claimed.cancellation) {
        claimed.cancellation.refundAmount = amount;
        claimed.cancellation.processedAt = new Date();
        claimed.cancellation.needsReview = false;
      }
      claimed.statusHistory.push({ status: claimed.status, timestamp: new Date(),
        note: `Refund of ${amount.toFixed(2)} ${claimed.payment.currency} paid by staff (${(req as any).user?.userId})` });
      await claimed.save();

      let contactEmail = claimed.guestEmail || '';
      if (claimed.userId) contactEmail = (await User.findById(claimed.userId).select('email'))?.email || contactEmail;
      if (contactEmail) {
        try { await emailService.sendRefundProcessed(contactEmail, claimed, amount, claimed.payment.currency); }
        catch (error) { logger.warn('Refund email failed', error); }
      }
      res.json({ success: true, message: `Refunded ${amount.toFixed(2)} ${claimed.payment.currency}.`, refundId: result.id, amount });
    } catch (error: any) {
      // The provider said no (or did not answer): free the shipment so staff can try again.
      await Shipment.updateOne({ _id: id, 'payment.refundId': 'in-progress' }, { $unset: { 'payment.refundId': '' } });
      logger.error(`Refund failed for shipment ${id}:`, error?.message || error);
      res.status(502).json({ success: false, message: `The payment provider did not refund: ${error?.message || 'unknown error'}. Nothing was changed.` });
    }
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/audit — what admins did and which attempts were refused, newest first.
export const getAuditLog = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 50, 1, 100);
    const [rows, total] = await Promise.all([
      AdminAudit.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AdminAudit.countDocuments(),
    ]);
    const ids = [...new Set(rows.map((r: any) => r.adminId).filter((id: any) => /^[a-f\d]{24}$/i.test(String(id))))];
    const admins = await User.find({ _id: { $in: ids } }).select('email firstName lastName').lean();
    const byId = new Map(admins.map((u: any) => [String(u._id), u]));
    const entries = rows.map((r: any) => {
      const a: any = byId.get(String(r.adminId));
      return { ...r, admin: a ? { email: a.email, name: `${a.firstName} ${a.lastName}` } : null };
    });
    res.json({ success: true, entries, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (error) {
    next(error);
  }
};
