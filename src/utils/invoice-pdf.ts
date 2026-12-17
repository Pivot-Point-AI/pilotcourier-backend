import { INVOICE_LOGO } from '../assets/invoice-logo';

// Same contact details as frontend/src/lib/company.ts.
const COMPANY = {
  name: 'Pilot Courier Ltd.',
  lines: ['30 Eglinton Ave W, Unit 401', 'Mississauga, ON L5R 3E7, Canada'],
  contact: 'support@pilotcourier.com   |   647-701-7778   |   1-888-200-1845   |   pilotcourier.com',
};

const NAVY = '#0c2461';
const BLUE = '#00529B';
const ORANGE = '#ea580c';
const INK = '#1e293b';
const MUTED = '#475569';
const LINE = '#cbd5e1';
const PANEL = '#f1f5f9';

const PAYMENT_STATUS: Record<string, { text: string; fill: string; ink: string }> = {
  completed: { text: 'PAID', fill: '#d1fae5', ink: '#047857' },
  refunded: { text: 'REFUNDED', fill: '#e2e8f0', ink: '#334155' },
};
const longDate = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });

let regionNames: Intl.DisplayNames | null = null;
try { regionNames = new Intl.DisplayNames(['en'], { type: 'region' }); } catch { regionNames = null; }
/** "CA" → "Canada"; anything unknown is printed as stored. */
const countryName = (code: unknown) => {
  const c = String(code || '').trim();
  if (!/^[A-Za-z]{2}$/.test(c) || !regionNames) return c;
  try { return regionNames.of(c.toUpperCase()) || c; } catch { return c; }
};

/** Lays out the customer invoice on one Letter page. Layout only: every value comes from the stored shipment. */
export function drawInvoice(doc: PDFKit.PDFDocument, shipment: any, invoiceNumber: string): void {
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;
  const small = (text: string, x: number, y: number, w: number, align: 'left' | 'right' = 'left') =>
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(MUTED).text(text.toUpperCase(), x, y, { width: w, align, characterSpacing: 0.8 });

  // ── Brand band across the top of the page
  doc.rect(0, 0, doc.page.width, 10).fill(NAVY);
  doc.rect(0, 10, 140, 3).fill(ORANGE);

  // ── Letterhead
  doc.image(INVOICE_LOGO, left, 40, { height: 66 });
  doc.font('Helvetica-Bold').fontSize(14).fillColor(NAVY).text(COMPANY.name, left + 72, 52, { width: 240 });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED);
  COMPANY.lines.forEach(line => doc.text(line, { width: 240, lineGap: 1 }));

  doc.font('Helvetica-Bold').fontSize(28).fillColor(NAVY).text('INVOICE', right - 240, 44, { width: 240, align: 'right', characterSpacing: 1.5 });
  doc.font('Helvetica').fontSize(11).fillColor(INK).text(invoiceNumber, right - 240, 78, { width: 240, align: 'right' });
  const status = PAYMENT_STATUS[shipment.payment.status] || { text: String(shipment.payment.status || '').toUpperCase(), fill: PANEL, ink: INK };
  doc.font('Helvetica-Bold').fontSize(8.5);
  const pillW = doc.widthOfString(status.text, { characterSpacing: 1 }) + 22;
  doc.roundedRect(right - pillW, 96, pillW, 18, 9).fill(status.fill);
  doc.fillColor(status.ink).text(status.text, right - pillW, 101, { width: pillW, align: 'center', characterSpacing: 1 });

  // ── Key facts on a tinted panel
  let y = 134;
  const facts: [string, string][] = [
    ['Invoice date', longDate(new Date(shipment.payment.paidAt || shipment.createdAt))],
    ['Shipment', String(shipment.shipmentNumber)],
    ['Carrier', String(shipment.selectedRate?.carrierName || '—')],
    ['Tracking #', String(shipment.trackingNumber || '—')],
  ];
  const col = (width - 32) / facts.length;
  doc.font('Helvetica-Bold').fontSize(10);
  const factsH = 24 + Math.max(...facts.map(([, v]) => doc.heightOfString(v, { width: col - 12 })));
  doc.roundedRect(left, y, width, factsH + 20, 8).fill(PANEL);
  facts.forEach(([name, value], i) => {
    const x = left + 16 + i * col;
    small(name, x, y + 14, col - 12);
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(value, x, y + 28, { width: col - 12 });
  });
  y += factsH + 20 + 22;

  // ── From / To cards, side by side and the same height
  const gap = 16;
  const cardW = (width - gap) / 2;
  const pad = 16;
  const inner = cardW - pad * 2;
  const cardLines = (a: any) => [a.company, a.street, a.street2, `${a.city}, ${a.province} ${a.postalCode}`, countryName(a.country)].filter(Boolean).map(String);
  const cards = [['From', shipment.shipper], ['To', shipment.recipient]] as const;
  const bodyH = Math.max(...cards.map(([, a]) => {
    doc.font('Helvetica-Bold').fontSize(11.5);
    const nameH = doc.heightOfString(String(a.name || ''), { width: inner });
    doc.font('Helvetica').fontSize(10);
    return nameH + 4 + cardLines(a).reduce((t, l) => t + doc.heightOfString(l, { width: inner, lineGap: 2 }), 0);
  }));
  const cardH = pad + 16 + bodyH + pad;
  cards.forEach(([label, a], i) => {
    const x = left + i * (cardW + gap);
    doc.roundedRect(x, y, cardW, cardH, 8).lineWidth(0.8).strokeColor(LINE).stroke();
    doc.rect(x, y + 12, 3, 20).fill(i === 0 ? ORANGE : BLUE);
    small(label, x + pad, y + pad, inner);
    doc.font('Helvetica-Bold').fontSize(11.5).fillColor(INK).text(String(a.name || ''), x + pad, y + pad + 16, { width: inner });
    doc.font('Helvetica').fontSize(10).fillColor(INK).text('', x + pad, doc.y + 4, { width: inner });
    cardLines(a).forEach(line => doc.text(line, x + pad, doc.y, { width: inner, lineGap: 2 }));
  });
  y += cardH + 28;

  // ── What was charged
  const amount = `${shipment.payment.currency} ${shipment.payment.amount.toFixed(2)}`;
  const amountW = 120, pkgW = 80;
  const serviceW = width - amountW - pkgW;
  doc.roundedRect(left, y, width, 28, 6).fill(NAVY);
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#ffffff');
  doc.text('SERVICE', left + 14, y + 10, { width: serviceW - 14, characterSpacing: 0.8 });
  doc.text('PACKAGES', left + serviceW, y + 10, { width: pkgW, align: 'right', characterSpacing: 0.8 });
  doc.text('AMOUNT', right - amountW - 14, y + 10, { width: amountW, align: 'right', characterSpacing: 0.8 });
  y += 28 + 14;
  doc.font('Helvetica').fontSize(11).fillColor(INK);
  doc.text(String(shipment.parcels.length), left + serviceW, y, { width: pkgW, align: 'right' });
  doc.text(amount, right - amountW - 14, y, { width: amountW, align: 'right' });
  doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(String(shipment.selectedRate.serviceName), left + 14, y, { width: serviceW - 28 });
  y = doc.y + 14;
  doc.moveTo(left, y).lineTo(right, y).lineWidth(0.75).strokeColor(LINE).stroke();

  // ── Total in a box on the right; the tax note on the left
  y += 18;
  const totalW = 250, totalH = 58;
  doc.roundedRect(right - totalW, y, totalW, totalH, 8).fill(NAVY);
  doc.font('Helvetica').fontSize(9.5).fillColor('#c7d2fe').text('Total charged', right - totalW + 18, y + 12, { width: totalW - 36 });
  doc.font('Helvetica-Bold').fontSize(20).fillColor('#ffffff').text(amount, right - totalW + 18, y + 26, { width: totalW - 36, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED)
    .text('Tax and surcharge breakdown is not separately itemized in this invoice.', left, y + 6, { width: width - totalW - 30 });

  // ── Footer, inside the bottom margin so it never starts a second page
  const foot = doc.page.height - doc.page.margins.bottom - 46;
  doc.moveTo(left, foot).lineTo(right, foot).lineWidth(0.75).strokeColor(LINE).stroke();
  doc.font('Helvetica-Bold').fontSize(10).fillColor(NAVY).text('Thank you for shipping with Pilot Courier.', left, foot + 12, { width, align: 'center', lineBreak: false });
  doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(COMPANY.contact, left, foot + 28, { width, align: 'center', lineBreak: false });
}
