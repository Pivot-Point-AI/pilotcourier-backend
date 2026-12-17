import { Request, Response, NextFunction } from 'express';
import Shipment from '../models/Shipment';
import { normalizeHsCode, hasTenDigits, requiresTenDigitHts } from '../utils/hs-code';
import { requestError } from '../utils/shipment-access';
export const approveCustoms = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) throw requestError(400, 'Invalid shipment.');
    const shipment = await Shipment.findById(req.params.id);
    // Open for review, or a paid order whose label the carrier rejected (older bookings were made before customs review
    // existed, so they carry codes such as 9999.99 and were never flagged). Staff can correct those codes here too.
    const reviewOpen = !!shipment?.customsReview?.required;
    const rejectedLabel = shipment?.status === 'label_pending' && shipment.labelFailure === 'rejected' && shipment.payment?.status === 'completed';
    if (!shipment || (!reviewOpen && !rejectedLabel) || !shipment.customsInvoice?.products.length) throw requestError(409, 'This shipment has no products awaiting review.');
    const codes = req.body.codes;
    if (!Array.isArray(codes) || codes.length !== shipment.customsInvoice.products.length) throw requestError(400, 'Confirm a code for every product.');
    const normalized = codes.map(normalizeHsCode);
    if (normalized.some(c => !c || (requiresTenDigitHts(shipment.recipient.country, shipment.selectedRate.carrierName) && !hasTenDigits(c)))) throw requestError(400, 'Enter valid codes for every product, including 10 digits where required.');
    shipment.customsInvoice.products.forEach((p, i) => { p.hsCode = normalized[i]!; p.classificationSource = 'staff'; });
    shipment.customsReview = { required: false, approvedAt: new Date(), approvedBy: (req as any).user.userId };
    shipment.labelFailureMessage = undefined;
    await shipment.save();
    res.json({ success: true });
  } catch (error) { next(error); }
};
