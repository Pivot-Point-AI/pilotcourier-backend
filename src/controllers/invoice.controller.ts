import { Request, Response, NextFunction } from 'express';
import PDFDocument from 'pdfkit';
import mongoose from 'mongoose';
import Shipment from '../models/Shipment';
import { ownedShipment, requestError } from '../utils/shipment-access';
import { asString, clampInt } from '../utils/sanitize';

/** The invoice number shown to the customer. Same formula the PDF has always used, so numbers never change. */
export const invoiceNumberOf = (shipment: { _id: any; netparcelOrderId?: number | null }): string =>
  `NPI${String(shipment.netparcelOrderId || parseInt(String(shipment._id).slice(-7), 16) % 9999999).padStart(6, '0')}`;

// Every booking is prepaid, so an invoice exists once the payment went through. It is either Paid or, after a
// cancellation with a refund, Cancelled. There is no "unpaid" or "partially paid" invoice on this platform.
const INVOICE_STATUSES = ['Paid', 'Cancelled'] as const;
type InvoiceStatus = (typeof INVOICE_STATUSES)[number];
const MAX_ROWS = 500;

const invoiceStatusOf = (s: any): InvoiceStatus =>
  s.status === 'cancelled' || s.status === 'refunded' || s.payment?.status === 'refunded' ? 'Cancelled' : 'Paid';

const toInvoice = (s: any) => {
  const status = invoiceStatusOf(s);
  const invoicedAt: Date = s.payment?.paidAt || s.createdAt;
  const total = Number(s.payment?.amount) || 0;
  const refunded = status === 'Cancelled' ? Math.min(Number(s.payment?.refundedAmount) || 0, total) : 0;
  return {
    _id: String(s._id),
    invoiceNumber: invoiceNumberOf(s),
    shipmentNumber: s.shipmentNumber,
    orderNumber: s.netparcelOrderId || null,
    trackingNumber: s.trackingNumber || null,
    invoicedAt,
    // Prepaid: payment is taken at booking, so the invoice is due the day it is issued.
    dueDate: invoicedAt,
    currency: s.payment?.currency || 'CAD',
    total,
    credits: refunded,
    balance: 0,
    status,
    service: s.selectedRate?.serviceName || '',
    parcels: (s.parcels || []).map((p: any) => ({ weight: p.weight, weightUnit: p.weightUnit, quantity: p.quantity || 1 })),
    shipDate: s.createdAt,
  };
};

// Start / end of a local calendar day (the browser sends its UTC offset in minutes, as Date#getTimezoneOffset does).
const dayBound = (value: unknown, offsetMin: number, end: boolean): Date | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(asString(value, 10));
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], end ? 23 : 0, end ? 59 : 0, end ? 59 : 0, end ? 999 : 0) + offsetMin * 60000;
  return Number.isFinite(ms) ? new Date(ms) : null;
};

const LIST_FIELDS = 'shipmentNumber status netparcelOrderId trackingNumber createdAt payment selectedRate.serviceName parcels.weight parcels.weightUnit parcels.quantity';

/** GET /api/invoices?dateFrom&dateTo&invoiceNumber&status=Paid|Cancelled&page&limit(1-500) */
export const listInvoices = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = new mongoose.Types.ObjectId((req as any).user.userId);
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 20, 1, MAX_ROWS);
    const offsetMin = clampInt(req.query.tzOffset, 0, -840, 840);
    const statusFilter = asString(req.query.status, 20).toLowerCase();
    const wanted = INVOICE_STATUSES.find(x => x.toLowerCase() === statusFilter);
    if (statusFilter && !wanted) throw requestError(400, 'Unknown payment status.');

    const from = dayBound(req.query.dateFrom, offsetMin, false);
    const to = dayBound(req.query.dateTo, offsetMin, true);
    if ((req.query.dateFrom && !from) || (req.query.dateTo && !to)) throw requestError(400, 'Dates must look like YYYY-MM-DD.');

    const and: any[] = [{ userId }, { 'payment.status': { $in: ['completed', 'refunded'] } }];
    // The "Invoiced" date is the day the payment was taken (older records without it fall back to the booking date).
    const invoicedExpr = { $ifNull: ['$payment.paidAt', '$createdAt'] };
    if (from) and.push({ $expr: { $gte: [invoicedExpr, from] } });
    if (to) and.push({ $expr: { $lte: [invoicedExpr, to] } });

    const rows = await Shipment.find({ $and: and }).select(LIST_FIELDS).lean();
    const needle = asString(req.query.invoiceNumber, 40).toUpperCase().replace(/\s+/g, '');
    let invoices = rows.map(toInvoice);
    if (needle) invoices = invoices.filter(i => i.invoiceNumber.includes(needle));
    if (wanted) invoices = invoices.filter(i => i.status === wanted);
    invoices.sort((a, b) => +new Date(b.invoicedAt) - +new Date(a.invoicedAt));

    // Summary of everything that matches the filters (not just the current page), one block per currency.
    const byCurrency = new Map<string, { currency: string; count: number; total: number; paid: number; cancelled: number; credits: number; balance: number }>();
    for (const i of invoices) {
      const c = byCurrency.get(i.currency) || { currency: i.currency, count: 0, total: 0, paid: 0, cancelled: 0, credits: 0, balance: 0 };
      c.count += 1;
      c.total += i.total;
      if (i.status === 'Paid') c.paid += i.total; else c.cancelled += i.total;
      c.credits += i.credits;
      c.balance += i.balance;
      byCurrency.set(i.currency, c);
    }
    const round = (n: number) => Math.round(n * 100) / 100;
    const summary = [...byCurrency.values()].map(c => ({ ...c, total: round(c.total), paid: round(c.paid), cancelled: round(c.cancelled), credits: round(c.credits), balance: round(c.balance) }));

    const total = invoices.length;
    res.json({
      success: true,
      invoices: invoices.slice((page - 1) * limit, page * limit),
      summary,
      pagination: { page, limit, total, pages: Math.max(Math.ceil(total / limit), 1) },
    });
  } catch (error) { next(error); }
};

/** GET /api/invoices/:id (the id of the shipment the invoice is for). */
export const getInvoice = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const shipment = await ownedShipment(req, req.params.id);
    if (!['completed', 'refunded'].includes(shipment.payment.status)) throw requestError(404, 'Invoice not found.');
    res.json({ success: true, invoice: toInvoice(shipment.toObject()) });
  } catch (error) { next(error); }
};

export const downloadInvoice = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const shipment = await ownedShipment(req, req.params.id);
    if (!['completed', 'refunded'].includes(shipment.payment.status)) throw requestError(409, 'Invoice is available after payment.');
    const invoiceNumber = invoiceNumberOf(shipment);
    const doc = new PDFDocument({ margin: 50, info: { Title: `Invoice ${invoiceNumber}`, Author: 'Pilot Courier' } });
    const chunks: Buffer[] = [];
    const finished = new Promise<Buffer>((resolve, reject) => {
      doc.on('data', chunk => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });
    doc.fontSize(22).text('Pilot Courier');
    doc.fontSize(16).text(`Invoice ${invoiceNumber}`).moveDown();
    doc.fontSize(10).text(`Shipment: ${shipment.shipmentNumber}`);
    doc.text(`Date: ${(shipment.payment.paidAt || shipment.createdAt).toISOString().slice(0, 10)}`);
    doc.text(`Payment status: ${shipment.payment.status}`).moveDown();
    for (const [label, address] of [['Shipper', shipment.shipper], ['Recipient', shipment.recipient]] as const) {
      doc.font('Helvetica-Bold').text(label).font('Helvetica');
      doc.text([address.name, address.company, address.street, address.street2,
        `${address.city}, ${address.province} ${address.postalCode}`, address.country].filter(Boolean).join('\n')).moveDown();
    }
    doc.text(`Service: ${shipment.selectedRate.serviceName}`);
    doc.text(`Packages: ${shipment.parcels.length}`).moveDown();
    doc.font('Helvetica-Bold').fontSize(14).text(`Total charged: ${shipment.payment.currency} ${shipment.payment.amount.toFixed(2)}`);
    doc.font('Helvetica').fontSize(9).moveDown().text('Tax and surcharge breakdown is not separately itemized in this invoice.');
    doc.end();
    const pdf = await finished;
    res.json({ success: true, invoiceNumber, invoice: `data:application/pdf;base64,${pdf.toString('base64')}` });
  } catch (error) { next(error); }
};
