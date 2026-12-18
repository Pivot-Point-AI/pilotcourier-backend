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
  const pageW = doc.page.width;
  const left = doc.page.margins.left;
  const right = pageW - doc.page.margins.right;
  const width = right - left;
  const label = (text: string, x: number, y: number, w: number, align: 'left' | 'right' | 'center' = 'left', color = MUTED) =>
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(color).text(text.toUpperCase(), x, y, { width: w, align, characterSpacing: 0.9 });

  const cur = String(shipment.payment.currency || 'CAD');
  const money = (n: number) => `${cur} ${n.toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const paid = Number(shipment.payment.amount) || 0;
  const refunded = Number(shipment.payment.refundedAmount) || (shipment.payment.status === 'refunded' ? paid : 0);
  const paidOn = shipment.payment.paidAt ? new Date(shipment.payment.paidAt) : null;
  const METHOD: Record<string, string> = { stripe: 'Credit or debit card', paypal: 'PayPal', wise: 'Wise', remitly: 'Remitly' };
  const method = METHOD[String(shipment.payment.method)] || '';
  const parcels: any[] = Array.isArray(shipment.parcels) ? shipment.parcels : [];
  const num = (n: unknown) => { const v = Number(n); return Number.isFinite(v) ? String(Math.round(v * 100) / 100) : ''; };
  const place = (a: any) => [a?.city, a?.province].filter(Boolean).join(', ') || countryName(a?.country);

  // ── Navy header band with the logo on a white badge
  const headH = 128;
  doc.rect(0, 0, pageW, headH).fill(NAVY);
  doc.rect(0, headH, pageW, 4).fill(ORANGE);
  const badge = 76;
  doc.roundedRect(left, 26, badge, badge, 14).fill('#ffffff');
  const logoH = 64, logoW = logoH * 542 / 622;
  doc.image(INVOICE_LOGO, left + (badge - logoW) / 2, 26 + (badge - logoH) / 2, { height: logoH });
  doc.font('Helvetica-Bold').fontSize(17).fillColor('#ffffff').text(COMPANY.name, left + badge + 16, 40, { width: 250 });
  doc.font('Helvetica').fontSize(9.5).fillColor('#c7d2fe');
  COMPANY.lines.forEach(line => doc.text(line, { width: 250, lineGap: 1.5 }));

  doc.font('Helvetica-Bold').fontSize(28).fillColor('#ffffff').text('INVOICE', right - 220, 32, { width: 220, align: 'right', characterSpacing: 2 });
  doc.font('Helvetica').fontSize(10.5).fillColor('#c7d2fe').text(`No. ${invoiceNumber}`, right - 220, 66, { width: 220, align: 'right' });
  const status = PAYMENT_STATUS[shipment.payment.status] || { text: String(shipment.payment.status || '').toUpperCase(), fill: PANEL, ink: INK };
  doc.font('Helvetica-Bold').fontSize(8.5);
  const pillW = doc.widthOfString(status.text, { characterSpacing: 1.2 }) + 24;
  doc.roundedRect(right - pillW, 84, pillW, 19, 9.5).fill(status.fill);
  doc.fillColor(status.ink).text(status.text, right - pillW, 89, { width: pillW, align: 'center', characterSpacing: 1.2 });

  // ── Info strip
  let y = headH + 24;
  const facts: [string, string][] = [
    ['Invoice date', longDate(new Date(shipment.payment.paidAt || shipment.createdAt))],
    ['Shipment', String(shipment.shipmentNumber)],
    ['Carrier', String(shipment.selectedRate?.carrierName || '—')],
    ['Tracking #', String(shipment.trackingNumber || '—')],
  ];
  const share = [1, 1.2, 0.7, 1.1];
  const colWs = share.map(sh => width * sh / share.reduce((a, b) => a + b, 0));
  const colXs = colWs.map((_, i) => left + colWs.slice(0, i).reduce((a, b) => a + b, 0));
  doc.font('Helvetica-Bold').fontSize(10);
  const factsH = 34 + Math.max(...facts.map(([, v], i) => doc.heightOfString(v, { width: colWs[i] - 24 })));
  doc.roundedRect(left, y, width, factsH, 8).fill(PANEL);
  facts.forEach(([k, v], i) => {
    const x = colXs[i], w = colWs[i];
    if (i > 0) doc.moveTo(x, y + 12).lineTo(x, y + factsH - 12).lineWidth(0.75).strokeColor(LINE).stroke();
    label(k, x + 14, y + 12, w - 24);
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(v, x + 14, y + 25, { width: w - 24 });
  });
  y += factsH + 24;

  // ── Ship from / Ship to
  const colW = (width - 28) / 2;
  const lines = (a: any) => [a.company, a.street, a.street2, `${a.city}, ${a.province} ${a.postalCode}`, countryName(a.country)].filter(Boolean).map(String);
  let partyBottom = y;
  ([['Ship from', shipment.shipper], ['Ship to', shipment.recipient]] as const).forEach(([name, a], i) => {
    const x = left + i * (colW + 28);
    label(name, x, y, colW, 'left', NAVY);
    doc.moveTo(x, y + 13).lineTo(x + colW, y + 13).lineWidth(1.5).strokeColor(i === 0 ? ORANGE : BLUE).stroke();
    doc.font('Helvetica-Bold').fontSize(11.5).fillColor(INK).text(String(a.name || ''), x, y + 22, { width: colW });
    doc.font('Helvetica').fontSize(9.5).fillColor('#334155');
    lines(a).forEach(l => doc.text(l, x, doc.y + 1.5, { width: colW }));
    partyBottom = Math.max(partyBottom, doc.y);
  });
  y = partyBottom + 24;

  // ── Charges table
  const amountW = 104, weightW = 74, pkgW = 64, descW = width - amountW - weightW - pkgW;
  const cols = [left, left + descW, left + descW + pkgW, left + descW + pkgW + weightW, right];
  const headRowH = 26;
  doc.roundedRect(left, y, width, headRowH, 6).fill(NAVY);
  doc.rect(left, y + headRowH - 6, width, 6).fill(NAVY);
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#ffffff');
  doc.text('SERVICE', cols[0] + 12, y + 9, { width: descW - 12, characterSpacing: 0.8 });
  doc.text('PACKAGES', cols[1], y + 9, { width: pkgW - 8, align: 'right', characterSpacing: 0.8 });
  doc.text('WEIGHT', cols[2], y + 9, { width: weightW - 8, align: 'right', characterSpacing: 0.8 });
  doc.text('AMOUNT', cols[3], y + 9, { width: amountW - 12, align: 'right', characterSpacing: 0.8 });
  const tableTop = y;
  y += headRowH + 10;
  const totalWeight = parcels.reduce((t, pc) => t + (Number(pc?.weight) || 0), 0);
  const weightUnit = parcels[0]?.weightUnit || 'lbs';
  doc.font('Helvetica').fontSize(10.5).fillColor(INK);
  doc.text(String(parcels.length), cols[1], y, { width: pkgW - 8, align: 'right' });
  doc.text(totalWeight > 0 ? `${num(totalWeight)} ${weightUnit}` : '—', cols[2], y, { width: weightW - 8, align: 'right' });
  doc.font('Helvetica-Bold').text(money(paid), cols[3], y, { width: amountW - 12, align: 'right' });
  doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text(String(shipment.selectedRate?.serviceName || ''), cols[0] + 12, y, { width: descW - 24 });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(`${place(shipment.shipper)} to ${place(shipment.recipient)}`, cols[0] + 12, doc.y + 2, { width: descW - 24 });
  const pkgLines = parcels.slice(0, 3).map((pc, i) => {
    const dims = [pc?.length, pc?.width, pc?.height].every(v => Number(v) > 0) ? `${num(pc.length)} × ${num(pc.width)} × ${num(pc.height)} ${pc.dimensionUnit || 'in'}` : '';
    const wt = Number(pc?.weight) > 0 ? `${num(pc.weight)} ${pc.weightUnit || 'lbs'}` : '';
    return `Package ${i + 1}: ${[dims, wt].filter(Boolean).join(', ')}`;
  });
  if (parcels.length > 3) pkgLines.push(`+ ${parcels.length - 3} more package${parcels.length - 3 === 1 ? '' : 's'}`);
  pkgLines.forEach(l => doc.text(l, cols[0] + 12, doc.y + 1.5, { width: descW - 24 }));
  y = doc.y + 12;
  // Table outline and column rules
  doc.lineWidth(0.75).strokeColor(LINE);
  doc.moveTo(left, tableTop + headRowH).lineTo(left, y).lineTo(right, y).lineTo(right, tableTop + headRowH).stroke();
  [cols[1], cols[2], cols[3]].forEach(x => doc.moveTo(x, tableTop + headRowH).lineTo(x, y).strokeColor('#e2e8f0').stroke());

  // ── Totals on the right
  y += 18;
  const sumW = 236, sumX = right - sumW;
  doc.roundedRect(sumX, y, sumW, 36, 6).fill(NAVY);
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#c7d2fe').text('TOTAL', sumX + 14, y + 13, { width: 80, characterSpacing: 1 });
  doc.font('Helvetica-Bold').fontSize(16).fillColor('#ffffff').text(money(paid), sumX + 80, y + 10, { width: sumW - 94, align: 'right' });
  const row = (k: string, v: string, yy: number, strong = false) => {
    doc.font(strong ? 'Helvetica-Bold' : 'Helvetica').fontSize(strong ? 10.5 : 9.5).fillColor(strong ? INK : MUTED).text(k, sumX + 14, yy, { width: 130 });
    doc.font(strong ? 'Helvetica-Bold' : 'Helvetica').fontSize(strong ? 10.5 : 9.5).fillColor(INK).text(v, sumX + 110, yy, { width: sumW - 124, align: 'right' });
  };
  let sy = y + 36 + 10;
  row(paidOn ? `Paid ${longDate(paidOn)}` : 'Amount paid', `- ${money(paid)}`, sy); sy += 17;
  doc.moveTo(sumX, sy).lineTo(right, sy).lineWidth(0.75).strokeColor(LINE).stroke(); sy += 7;
  row('Balance due', money(0), sy, true); sy += 18;
  if (refunded > 0) {
    doc.font('Helvetica').fontSize(8.5).fillColor('#047857')
      .text(`${money(refunded)} was refunded to the original payment method.`, sumX + 14, sy, { width: sumW - 28, align: 'right' });
  }

  // ── Payment details and the tax note on the left
  const ref = String(shipment.payment.transactionId || shipment.payment.stripeIntentId || '');
  const payRows: [string, string][] = [
    ['Payment method', method || '—'],
    ['Date paid', paidOn ? longDate(paidOn) : '—'],
    ...(ref ? [['Reference', ref.length > 14 ? `…${ref.slice(-10)}` : ref] as [string, string]] : []),
  ];
  const payW = width - sumW - 36;
  label('Payment details', left, y, payW, 'left', NAVY);
  payRows.forEach(([k, v], i) => {
    const ry = y + 17 + i * 15;
    doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(k, left, ry, { width: 92 });
    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(v, left + 92, ry, { width: payW - 92 });
  });
  doc.font('Helvetica').fontSize(8).fillColor(MUTED)
    .text('Tax and surcharge breakdown is not separately itemized in this invoice.', left, y + 26 + payRows.length * 15, { width: payW });

  // ── Footer, inside the bottom margin so it never starts a second page
  const foot = doc.page.height - doc.page.margins.bottom - 40;
  doc.moveTo(left, foot).lineTo(right, foot).lineWidth(0.75).strokeColor(LINE).stroke();
  doc.font('Helvetica-Bold').fontSize(10).fillColor(NAVY).text('Thank you for shipping with Pilot Courier.', left, foot + 11, { width, align: 'center', lineBreak: false });
  doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(COMPANY.contact, left, foot + 26, { width, align: 'center', lineBreak: false });
  doc.rect(0, doc.page.height - 6, pageW, 6).fill(NAVY);
}
