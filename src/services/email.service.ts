import nodemailer from 'nodemailer';
import logger from '../utils/logger';
import { COMPANY_EMAIL, CANCELLATION_DISPATCH_FEE } from '../utils/company';
import { siteUrl } from '../utils/site-url';

/** Transit in business days only, never a delivery date. A count worked out from calendar dates is not shown. */
const transitText = (rate: any): string => {
  const days = Number(rate?.transitDays);
  if (!(days > 0) || rate?.transitDaysUnit === 'calendar') return 'Not provided by carrier';
  return `${days} business day${days === 1 ? '' : 's'}`;
};

interface EmailOptions {
  to: string;
  replyTo?: { name: string; address: string };
  subject: string;
  html: string;
  attachments?: Array<{
    filename: string;
    content: string | Buffer;
    encoding?: string;
    contentType?: string;
  }>;
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

class EmailService {
  private transporter: nodemailer.Transporter;

  constructor() {
    this.transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: parseInt(process.env.SMTP_PORT || '587'),
      secure: false,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  }

  private getBaseTemplate(content: string, title: string): string {
    return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${title}</title>
      <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f7fb; }
        .container { max-width: 600px; margin: 40px auto; background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 24px rgba(0,0,0,0.08); }
        .header { background: linear-gradient(135deg, #0c2461 0%, #1e3a8a 100%); padding: 32px; text-align: center; }
        .header-logo { color: #fff; font-size: 26px; font-weight: 800; letter-spacing: -0.5px; }
        .header-logo span { color: #f97316; }
        .header-tag { color: rgba(255,255,255,0.7); font-size: 13px; margin-top: 4px; }
        .body { padding: 40px 32px; }
        .greeting { font-size: 22px; font-weight: 700; color: #0c2461; margin-bottom: 12px; }
        .text { color: #475569; font-size: 15px; line-height: 1.7; margin-bottom: 16px; }
        .card { background: #f8faff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 24px; margin: 24px 0; }
        .card-row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #e2e8f0; }
        .card-row:last-child { border-bottom: none; font-weight: 700; color: #0c2461; }
        .card-label { color: #64748b; font-size: 14px; }
        .card-value { color: #1e293b; font-size: 14px; font-weight: 600; text-align: right; }
        .btn { display: inline-block; background: #f97316; color: #fff; padding: 14px 28px; border-radius: 8px; text-decoration: none; font-weight: 700; font-size: 15px; margin: 20px 0; }
        .divider { height: 1px; background: #e2e8f0; margin: 24px 0; }
        .footer { background: #0c2461; padding: 24px 32px; text-align: center; }
        .footer p { color: rgba(255,255,255,0.6); font-size: 13px; line-height: 1.6; }
        .footer a { color: #f97316; text-decoration: none; }
        .status-badge { display: inline-block; background: #dcfce7; color: #16a34a; padding: 4px 12px; border-radius: 999px; font-size: 13px; font-weight: 600; }
        .warning-badge { display: inline-block; background: #fef3c7; color: #d97706; padding: 4px 12px; border-radius: 999px; font-size: 13px; font-weight: 600; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <div class="header-logo">PILOT <span>COURIER</span></div>
          <div class="header-tag">Ship Smarter. Pay Less.</div>
        </div>
        <div class="body">
          ${content}
        </div>
        <div class="footer">
          <p>© 2024 Pilot Courier. All rights reserved.<br>
          <a href="${siteUrl()}">www.pilotcourier.com</a> | 
          <a href="mailto:${COMPANY_EMAIL}">${COMPANY_EMAIL}</a></p>
        </div>
      </div>
    </body>
    </html>`;
  }

  async sendBookingConfirmation(email: string, shipment: any, phone?: string): Promise<void> {
    const content = `
      <div class="greeting">Your shipment is confirmed! ✅</div>
      <p class="text">Thank you for choosing Pilot Courier. ${shipment.status === 'label_pending' ? 'Payment received. We will confirm your customs details and email your label shortly.' : 'Your shipment has been booked and your label is ready.'}</p>
      
      <div class="card">
        <div class="card-row">
          <span class="card-label">Shipment Number</span>
          <span class="card-value">${escapeHtml(String(shipment.shipmentNumber))}</span>
        </div>
        <div class="card-row">
          <span class="card-label">Tracking Number</span>
          <span class="card-value">${escapeHtml(String(shipment.trackingNumber || 'Pending'))}</span>
        </div>
        <div class="card-row">
          <span class="card-label">Carrier</span>
          <span class="card-value">${escapeHtml(String(shipment.selectedRate.carrierName))} — ${escapeHtml(String(shipment.selectedRate.serviceName))}</span>
        </div>
        <div class="card-row">
          <span class="card-label">From</span>
          <span class="card-value">${escapeHtml(String(shipment.shipper.city))}, ${escapeHtml(String(shipment.shipper.province))}</span>
        </div>
        <div class="card-row">
          <span class="card-label">To</span>
          <span class="card-value">${escapeHtml(String(shipment.recipient.city))}, ${escapeHtml(String(shipment.recipient.province))}</span>
        </div>
        <div class="card-row">
          <span class="card-label">Transit Time</span>
          <span class="card-value">${escapeHtml(transitText(shipment.selectedRate))}</span>
        </div>
        <div class="card-row">
          <span class="card-label">Total Paid</span>
          <span class="card-value">$${shipment.payment.amount?.toFixed(2)} ${shipment.payment.currency}</span>
        </div>
      </div>

      <a href="${siteUrl()}/track?number=${encodeURIComponent(String(shipment.trackingNumber || ""))}" class="btn">Track Your Shipment</a>
      
      <div class="divider"></div>
      <p class="text"><strong>Cancellation Policy:</strong> Full refund if you cancel on the day you booked, before pickup. After that day we first check with the carrier: if the carrier returns its cost you get everything back, and if it keeps its cost you get back our own service charge. A $${CANCELLATION_DISPATCH_FEE.toFixed(2)} fee applies only to a pickup cancelled less than 1 hour before the pickup time or after the driver is on the way. After the parcel is picked up, a person reviews the request.</p>
    `;

    const attachments: NonNullable<EmailOptions['attachments']> = shipment.labelBase64
      ? [{ filename: `label-${shipment.shipmentNumber}.pdf`, content: shipment.labelBase64, encoding: 'base64', contentType: 'application/pdf' }]
      : [];
    for (const [index, doc] of (shipment.documents || []).entries()) {
      attachments.push({ filename: `${String(doc.name).replace(/[^\w.-]+/g, '_')}-${shipment.shipmentNumber}-${index + 1}.pdf`, content: doc.base64, encoding: 'base64', contentType: 'application/pdf' });
    }

    await this.send({
      to: email,
      subject: `✅ Shipment Confirmed — ${shipment.shipmentNumber} | Pilot Courier`,
      html: this.getBaseTemplate(content, 'Booking Confirmation'),
      attachments,
    });

    if (phone) {
      logger.info(`SMS notification would be sent to ${phone} for shipment ${shipment.shipmentNumber}`);
    }
  }

  // ── Guest checkout ────────────────────────────────────────────────────────
  // A guest owns nothing until they register, so the receipt and reminder never carry the label or any document.
  private shipmentCard(shipment: any, totalLabel = 'Total Paid'): string {
    return `
      <div class="card">
        <div class="card-row"><span class="card-label">Shipment Number</span><span class="card-value">${escapeHtml(String(shipment.shipmentNumber))}</span></div>
        <div class="card-row"><span class="card-label">Tracking Number</span><span class="card-value">${escapeHtml(String(shipment.trackingNumber || 'Pending'))}</span></div>
        <div class="card-row"><span class="card-label">Service</span><span class="card-value">${escapeHtml(`${shipment.selectedRate.carrierName} — ${shipment.selectedRate.serviceName}`)}</span></div>
        <div class="card-row"><span class="card-label">From</span><span class="card-value">${escapeHtml(`${shipment.shipper.city}, ${shipment.shipper.province}`)}</span></div>
        <div class="card-row"><span class="card-label">To</span><span class="card-value">${escapeHtml(`${shipment.recipient.city}, ${shipment.recipient.province}`)}</span></div>
        <div class="card-row"><span class="card-label">${totalLabel}</span><span class="card-value">$${Number(shipment.payment.amount).toFixed(2)} ${escapeHtml(String(shipment.payment.currency))}</span></div>
      </div>`;
  }

  async sendGuestReceipt(email: string, shipment: any, claimUrl: string): Promise<void> {
    const content = `
      <div class="greeting">Payment received ✅</div>
      <p class="text">Thank you for choosing Pilot Courier. Your payment is confirmed. ${shipment.status === 'label_pending' ? 'We will confirm your customs details if needed and email your label shortly.' : 'Your shipment is booked.'}</p>
      ${this.shipmentCard(shipment)}
      <p class="text"><strong>One more step:</strong> create your free account to unlock your shipping label and documents. They are released only to the account that owns the shipment, so your label stays private.</p>
      <a href="${escapeHtml(claimUrl)}" class="btn">Create your account &amp; get your label</a>
      <p class="text" style="font-size:12px;color:#6b7280">This link works for 30 days and only reopens the sign-up page for this shipment. If you already have an account, you can sign in on the same page.</p>
      <div class="divider"></div>
      <p class="text"><strong>Cancellation Policy:</strong> Full refund if you cancel on the day you booked, before pickup. After that day we first check with the carrier: if the carrier returns its cost you get everything back, and if it keeps its cost you get back our own service charge. A $${CANCELLATION_DISPATCH_FEE.toFixed(2)} fee applies only to a pickup cancelled less than 1 hour before the pickup time or after the driver is on the way. After the parcel is picked up, a person reviews the request.</p>
    `;
    await this.send({
      to: email,
      subject: `Payment received — ${shipment.shipmentNumber} | Pilot Courier`,
      html: this.getBaseTemplate(content, 'Payment Received'),
    });
  }

  async sendGuestReminder(email: string, shipment: any, claimUrl: string): Promise<void> {
    const content = `
      <div class="greeting">Your shipping label is waiting</div>
      <p class="text">You paid for shipment <strong>${escapeHtml(String(shipment.shipmentNumber))}</strong>, but it is not attached to an account yet, so the label has not been released. Create your free account to download it.</p>
      <a href="${escapeHtml(claimUrl)}" class="btn">Get my label</a>
      <p class="text" style="font-size:12px;color:#6b7280">Need help? Reply to this email or write to ${COMPANY_EMAIL}.</p>
    `;
    await this.send({
      to: email,
      subject: `Your label is waiting — ${shipment.shipmentNumber} | Pilot Courier`,
      html: this.getBaseTemplate(content, 'Your label is waiting'),
    });
  }

  /** Sent only once the shipment belongs to a signed-in account (after the claim, or when staff release it). */
  async sendLabelDelivery(email: string, shipment: any): Promise<void> {
    if (shipment.status === 'label_pending') {
      await this.sendBookingConfirmation(email, shipment);
      return;
    }
    const content = `
      <div class="greeting">Your label and documents are ready ✅</div>
      <p class="text">Print your label and attach it securely to the parcel. The same files are always available in your account.</p>
      ${this.shipmentCard(shipment)}
      <a href="${escapeHtml(siteUrl())}/account" class="btn">Open my account</a>
    `;
    const attachments: NonNullable<EmailOptions['attachments']> = [];
    if (shipment.labelBase64) {
      attachments.push({ filename: `label-${shipment.shipmentNumber}.pdf`, content: shipment.labelBase64, encoding: 'base64', contentType: 'application/pdf' });
    }
    for (const [index, doc] of (shipment.documents || []).entries()) {
      attachments.push({ filename: `${String(doc.name).replace(/[^\w.-]+/g, '_')}-${shipment.shipmentNumber}-${index + 1}.pdf`, content: doc.base64, encoding: 'base64', contentType: 'application/pdf' });
    }
    await this.send({
      to: email,
      subject: `Your label — ${shipment.shipmentNumber} | Pilot Courier`,
      html: this.getBaseTemplate(content, 'Your label'),
      attachments,
    });
  }

  async sendClaimNotice(email: string, shipment: any): Promise<void> {
    const content = `
      <div class="greeting">Your shipment was added to an account</div>
      <p class="text">Shipment <strong>${escapeHtml(String(shipment.shipmentNumber))}</strong> was attached to a Pilot Courier account. If this was you, no action is needed.</p>
      <p class="text">If it was not you, contact us right away at ${COMPANY_EMAIL}.</p>
    `;
    await this.send({
      to: email,
      subject: `Shipment ${shipment.shipmentNumber} was added to an account | Pilot Courier`,
      html: this.getBaseTemplate(content, 'Shipment added to an account'),
    });
  }

  async sendCancellationConfirmation(email: string, shipment: any, refundAmount: number, currency = 'CAD', needsReview = false): Promise<void> {
    const content = `
      <div class="greeting">Shipment Cancellation Confirmed</div>
      <p class="text">Your shipment <strong>${escapeHtml(String(shipment.shipmentNumber))}</strong> has been successfully cancelled.</p>
      
      <div class="card">
        <div class="card-row">
          <span class="card-label">Shipment Number</span>
          <span class="card-value">${escapeHtml(String(shipment.shipmentNumber))}</span>
        </div>
        <div class="card-row">
          <span class="card-label">Refund Amount</span>
          <span class="card-value">${refundAmount > 0 ? `$${refundAmount.toFixed(2)} ${escapeHtml(currency)}` : needsReview ? 'Being reviewed' : 'None'}</span>
        </div>
        ${refundAmount > 0 ? `<div class="card-row">
          <span class="card-label">Refund Timeline</span>
          <span class="card-value">3–5 business days</span>
        </div>
        <div class="card-row">
          <span class="card-label">Status</span>
          <span class="card-value"><span class="warning-badge">Refund Processing</span></span>
        </div>` : ''}
      </div>

      ${needsReview ? '<p class="text">Because this shipment was cancelled after the day it was booked, we are checking with the carrier first. We will email you the refund amount once we know it.</p>' : ''}
      <p class="text">If you have questions, please contact us at <a href="mailto:${COMPANY_EMAIL}">${COMPANY_EMAIL}</a>.</p>
    `;

    await this.send({
      to: email,
      subject: `Shipment Cancelled — ${shipment.shipmentNumber} | Pilot Courier`,
      html: this.getBaseTemplate(content, 'Cancellation Confirmation'),
    });
  }

  /** Sent when staff have paid a refund back to the customer's original payment method. */
  async sendRefundProcessed(email: string, shipment: any, amount: number, currency = 'CAD'): Promise<void> {
    const content = `
      <div class="greeting">Your refund is on its way</div>
      <p class="text">We have refunded <strong>$${amount.toFixed(2)} ${escapeHtml(currency)}</strong> for shipment <strong>${escapeHtml(String(shipment.shipmentNumber))}</strong> to the payment method you used.</p>
      <p class="text">Your bank can take 3–5 business days to show it. If you have questions, please contact us at <a href="mailto:${COMPANY_EMAIL}">${COMPANY_EMAIL}</a>.</p>
    `;
    await this.send({
      to: email,
      subject: `Refund processed — ${shipment.shipmentNumber} | Pilot Courier`,
      html: this.getBaseTemplate(content, 'Refund processed'),
    });
  }

  async sendStatusUpdate(email: string, shipment: any, status: string): Promise<void> {
    const statusMessages: Record<string, string> = {
      in_transit: '📦 Your shipment is on its way!',
      out_for_delivery: '🚚 Out for delivery today!',
      delivered: '✅ Your shipment has been delivered!',
      pickup_scheduled: '📅 Pickup has been scheduled.',
    };

    const content = `
      <div class="greeting">${statusMessages[status] || 'Shipment Update'}</div>
      <p class="text">There's an update on your shipment <strong>${escapeHtml(String(shipment.shipmentNumber))}</strong>.</p>
      
      <div class="card">
        <div class="card-row">
          <span class="card-label">Tracking Number</span>
          <span class="card-value">${escapeHtml(String(shipment.trackingNumber || ''))}</span>
        </div>
        <div class="card-row">
          <span class="card-label">Current Status</span>
          <span class="card-value"><span class="status-badge">${escapeHtml(status.replace(/_/g, ' ').toUpperCase())}</span></span>
        </div>
        <div class="card-row">
          <span class="card-label">Carrier</span>
          <span class="card-value">${escapeHtml(String(shipment.selectedRate.carrierName))}</span>
        </div>
      </div>

      <a href="${siteUrl()}/track?number=${encodeURIComponent(String(shipment.trackingNumber || ''))}" class="btn">View Tracking Details</a>
    `;

    await this.send({
      to: email,
      subject: `${statusMessages[status] || 'Update'} — ${shipment.shipmentNumber}`,
      html: this.getBaseTemplate(content, 'Shipment Update'),
    });
  }

  async sendWelcomeEmail(email: string, firstName: string): Promise<void> {
    const content = `
      <div class="greeting">Welcome to Pilot Courier, ${escapeHtml(firstName)}! 🎉</div>
      <p class="text">Your account has been created successfully. You can now access real-time rates from top carriers, book shipments, and track your packages — all in one place.</p>
      
      <a href="${siteUrl()}/quote" class="btn">Get Your First Quote</a>

      <div class="divider"></div>
      <p class="text">Need help? Our team is available at <a href="mailto:${COMPANY_EMAIL}">${COMPANY_EMAIL}</a>.</p>
    `;

    await this.send({
      to: email,
      subject: 'Welcome to Pilot Courier — Start Saving on Shipping!',
      html: this.getBaseTemplate(content, 'Welcome'),
    });
  }

  async sendPasswordResetEmail(email: string, firstName: string, resetUrl: string): Promise<void> {
    const content = `
      <div class="greeting">Reset your password</div>
      <p class="text">Hi ${escapeHtml(firstName)}, we received a request to reset the password for your Pilot Courier account. Click the button below to choose a new password.</p>

      <a href="${resetUrl}" class="btn">Reset Password</a>

      <div class="divider"></div>
      <p class="text">This link will expire in 1 hour. If you didn't request a password reset, you can safely ignore this email — your password will remain unchanged.</p>
    `;

    await this.send({
      to: email,
      subject: 'Reset Your Pilot Courier Password',
      html: this.getBaseTemplate(content, 'Password Reset'),
    });
  }

  // Contact form: goes to the support inbox; Reply-To is the sender so support can answer directly.
  // Every visitor-supplied value is HTML-escaped. Throws if delivery fails so the form can say so.
  async sendContactMessage(msg: { name: string; email: string; subject: string; message: string }): Promise<void> {
    const content = `
      <div class="greeting">New contact form message</div>
      <div class="card">
        <div class="card-row"><span class="card-label">From</span><span class="card-value">${escapeHtml(msg.name)} &lt;${escapeHtml(msg.email)}&gt;</span></div>
        <div class="card-row"><span class="card-label">Subject</span><span class="card-value">${escapeHtml(msg.subject)}</span></div>
      </div>
      <p class="text" style="white-space: pre-wrap;">${escapeHtml(msg.message)}</p>
      <p class="text">Reply to this email to answer ${escapeHtml(msg.name)} directly.</p>
    `;
    await this.send({
      to: COMPANY_EMAIL, // support@pilotcourier.com is final: every contact-form message goes there
      replyTo: { name: msg.name, address: msg.email },
      subject: `Contact form: ${msg.subject}`,
      html: this.getBaseTemplate(content, 'New contact message'),
    }, true);
  }

  /** Tells the support inbox that something needs a person (a refund that failed, a label that could not be bought). */
  async sendOpsAlert(subject: string, lines: string[]): Promise<void> {
    const content = `
      <div class="greeting">Needs attention</div>
      ${lines.map((line) => `<p class="text">${escapeHtml(line)}</p>`).join('')}
    `;
    await this.send({
      to: process.env.OPS_ALERT_EMAIL || process.env.CONTACT_EMAIL || COMPANY_EMAIL,
      subject: `[Pilot Courier] ${subject}`.slice(0, 200),
      html: this.getBaseTemplate(content, 'Needs attention'),
    });
  }

  async sendAdjustmentReceipt(to: string, reference: string, booked: string, actual: string, amount: number, currency: string): Promise<void> {
    await this.send({ to, subject: `Weight adjustment charged for ${reference}`, html: this.getBaseTemplate(
      `<p>Booked weight ${escapeHtml(booked)}</p><p>Carrier weight ${escapeHtml(actual)}</p><p>Amount charged ${escapeHtml(amount.toFixed(2))} ${escapeHtml(currency)}</p>`, 'Weight adjustment') }, true);
  }

  private async send(options: EmailOptions, rethrow = false): Promise<void> {
    try {
      await this.transporter.sendMail({
        from: `"Pilot Courier" <${process.env.EMAIL_FROM || process.env.SMTP_USER}>`,
        to: options.to,
        replyTo: options.replyTo,
        subject: options.subject,
        html: options.html,
        attachments: options.attachments,
      });
      logger.info(`Email sent to ${options.to}: ${options.subject}`);
    } catch (error) {
      logger.error(`Failed to send email to ${options.to}:`, error);
      if (rethrow) throw error;
    }
  }
}

export default new EmailService();
