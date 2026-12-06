import { Request, Response, NextFunction } from 'express';
import Shipment from '../models/Shipment';
import User from '../models/User';
import NewsletterSubscriber from '../models/NewsletterSubscriber';
import emailService from '../services/email.service';
import { asString, escapeRegex, clampInt } from '../utils/sanitize';

// GET /api/admin/shipments
export const getAllShipments = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status } = req.query;
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 20, 1, 100);
    const searchText = asString(req.query.search, 100);

    const query: any = {};
    if (typeof status === 'string' && status && status !== 'all') query.status = status;
    if (searchText) {
      const pattern = escapeRegex(searchText);
      query.$or = [
        { shipmentNumber: { $regex: pattern, $options: 'i' } },
        { trackingNumber: { $regex: pattern, $options: 'i' } },
        { guestEmail: { $regex: pattern, $options: 'i' } },
        { 'shipper.name': { $regex: pattern, $options: 'i' } },
        { 'recipient.name': { $regex: pattern, $options: 'i' } },
      ];
    }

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
    ] = await Promise.all([
      Shipment.countDocuments(),
      Shipment.countDocuments({ createdAt: { $gte: today } }),
      Shipment.aggregate([
        { $match: { 'payment.status': 'completed' } },
        { $group: { _id: null, total: { $sum: '$payment.amount' } } },
      ]),
      Shipment.countDocuments({ status: { $in: ['paid', 'label_generated', 'pickup_scheduled', 'in_transit', 'out_for_delivery'] } }),
      User.countDocuments({ role: 'customer' }),
      Shipment.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    ]);

    res.json({
      success: true,
      stats: {
        totalShipments,
        todayShipments,
        totalRevenue: totalRevenue[0]?.total || 0,
        activeShipments,
        totalUsers,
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

    const shipment = await Shipment.findByIdAndUpdate(
      id,
      {
        status,
        $push: { statusHistory: { status, timestamp: new Date(), note } },
      },
      { new: true }
    );

    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found.' });

    const contactEmail = shipment.guestEmail || '';
    const notifiableStatuses = ['in_transit', 'out_for_delivery', 'delivered', 'pickup_scheduled'];
    if (contactEmail && notifiableStatuses.includes(status)) {
      await emailService.sendStatusUpdate(contactEmail, shipment, status);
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
