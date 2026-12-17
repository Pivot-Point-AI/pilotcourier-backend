import { INVOICE_LOGO } from '../assets/invoice-logo';

// Same contact details as frontend/src/lib/company.ts.
const COMPANY = {
  name: 'Pilot Courier Ltd.',
  lines: ['30 Eglinton Ave W, Unit 401', 'Mississauga, ON L5R 3E7, Canada'],
  contact: 'support@pilotcourier.com   |   647-701-7778   |   1-888-200-1845',
};

const NAVY = '#0c2461';
const INK = '#1e293b';
const MUTED = '#475569';
const LINE = '#cbd5e1';
const PANEL = '#f1f5f9';
const PAID = '#047857';

const PAYMENT_STATUS: Record<string, string> = { completed: 'Paid', refunded: 'Refunded' };
const longDate = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });

/** Lays out the customer invoice on one Letter page. Layout only: every value comes from the stored shipment. */
export function drawInvoice(doc: PDFKit.PDFDocument, shipment: any, invoiceNumber: string): void {
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;
  const label = (text: string, x: number, y: number, w: number, align: 'left' | 'right' = 'left') =>
    doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(text, x, y, { width: w, align });
  const rule = (y: number) => doc.moveTo(left, y).lineTo(right, y).lineWidth(0.75).strokeColor(LINE).stroke();

  // ── Letterhead
  doc.image(INVOICE_LOGO, left, 46, { height: 64 });
  doc.font('Helvetica-Bold').fontSize(13).fillColor(NAVY).text(COMPANY.name, left + 70, 56, { width: 230 });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED);
  COMPANY.lines.forEach(line => doc.text(line, { width: 230 }));
  doc.font('Helvetica-Bold').fontSize(24).fillColor(NAVY).text('Invoice', right - 220, 52, { width: 220, align: 'right' });
  doc.font('Helvetica').fontSize(12).fillColor(INK).text(invoiceNumber, right - 220, 82, { width: 220, align: 'right' });

  // ── Facts
  let y = 132;
  rule(y);
  y += 16;
  const status = PAYMENT_STATUS[shipment.payment.status] || String(shipment.payment.status);
  const facts: [string, string, string?][] = [
    ['Invoice date', longDate(new Date(shipment.payment.paidAt || shipment.createdAt))],
    ['Shipment', String(shipment.shipmentNumber)],
    ['Payment status', status, status === 'Paid' ? PAID : undefined],
  ];
  const col = width / facts.length;
  let bottom = y;
  facts.forEach(([name, value, color], i) => {
    label(name, left + i * col, y, col - 12);
    doc.font('Helvetica-Bold').fontSize(11).fillColor(color || INK).text(value, left + i * col, y + 14, { width: col - 12 });
    bottom = Math.max(bottom, doc.y);
  });

  // ── Shipper and recipient, side by side
  y = bottom + 24;
  const half = width / 2;
  bottom = y;
  ([['Shipper', shipment.shipper], ['Recipient', shipment.recipient]] as const).forEach(([name, a], i) => {
    const x = left + i * half;
    label(name, x, y, half - 20);
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(String(a.name || ''), x, y + 14, { width: half - 20 });
    doc.font('Helvetica').fontSize(10).lineGap(2);
    [a.company, a.street, a.street2, `${a.city}, ${a.province} ${a.postalCode}`, a.country]
      .filter(Boolean).forEach(line => doc.text(String(line), { width: half - 20 }));
    doc.lineGap(0);
    bottom = Math.max(bottom, doc.y);
  });

  // ── What was charged
  y = bottom + 28;
  const amount = `${shipment.payment.currency} ${shipment.payment.amount.toFixed(2)}`;
  const serviceW = width - 210;
  doc.rect(left, y, width, 26).fill(PANEL);
  doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED);
  doc.text('Service', left + 12, y + 9, { width: serviceW - 12 });
  doc.text('Packages', left + serviceW, y + 9, { width: 80, align: 'right' });
  doc.text('Amount', right - 122, y + 9, { width: 110, align: 'right' });
  y += 38;
  doc.font('Helvetica').fontSize(11).fillColor(INK);
  doc.text(String(shipment.parcels.length), left + serviceW, y, { width: 80, align: 'right' });
  doc.text(amount, right - 122, y, { width: 110, align: 'right' });
  doc.text(String(shipment.selectedRate.serviceName), left + 12, y, { width: serviceW - 24 });
  y = doc.y + 12;
  rule(y);

  // ── Total
  y += 16;
  doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text('Total charged', left + 12, y + 3, { width: 200 });
  doc.font('Helvetica-Bold').fontSize(18).fillColor(NAVY).text(amount, right - 252, y - 1, { width: 240, align: 'right' });
  y = doc.y + 20;
  doc.font('Helvetica').fontSize(9).fillColor(MUTED)
    .text('Tax and surcharge breakdown is not separately itemized in this invoice.', left + 12, y, { width: width - 24 });

  // ── Footer, inside the bottom margin so it never starts a second page
  const foot = doc.page.height - doc.page.margins.bottom - 34;
  rule(foot);
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(COMPANY.contact, left, foot + 12, { width, align: 'center', lineBreak: false });
}
