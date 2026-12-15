import Adjustment from '../models/Adjustment';
import Shipment from '../models/Shipment';
import User from '../models/User';
import email from './email.service';
import logger from '../utils/logger';

export async function sendPendingAdjustmentReceipts(): Promise<void> {
  const rows = await Adjustment.find({ status: 'succeeded', emailedAt: { $exists: false } }).limit(100);
  for (const row of rows) {
    try {
      const shipment = await Shipment.findById(row.shipmentId);
      if (!shipment) continue;
      const owner = shipment.userId ? await User.findById(shipment.userId).select('email') : null;
      const to = owner?.email || shipment.guestEmail;
      if (!to) continue;
      await email.sendAdjustmentReceipt(to, shipment.shipmentNumber, row.bookedWeight || '', row.carrierWeight || '', row.amount!, row.currency!);
      row.emailedAt = new Date();
      await row.save();
    } catch (error) { logger.warn('Adjustment receipt remains queued', error); }
  }
}
