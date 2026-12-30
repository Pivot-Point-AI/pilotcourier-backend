import { nextBookingReference } from '../models/BookingCounter';
import { assertBookingAccess } from '../utils/booking-access';
import { classifyProducts } from '../services/customs.service';
import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import Shipment, { IShipment } from '../models/Shipment';
import SavedQuote from '../models/SavedQuote';
import User from '../models/User';
import netparcelService, { CUSTOMS_EXPORT_REASONS, CUSTOMS_TAX_TYPES, DEFAULT_EXPORT_REASON, envelopePackage } from '../services/netparcel.service';
import emailService from '../services/email.service';
import { normalizeHsCode, requiresTenDigitHts, hasTenDigits } from '../utils/hs-code';
import logger from '../utils/logger';
import { tagRates, normalizeDeliveryDate, isSundayDate } from '../utils/rate-display';
import { shippingCharge, hasLowerMinimumMarkup } from '../utils/pricing';
import { ownedShipment, payableShipment, assertDocumentAccess, requestError } from '../utils/shipment-access';
import {
  GUEST_BODY_LIMIT_BYTES, GUEST_TOKEN_DAYS, GUEST_TOKEN_HEADER, RECOVERY_TOKEN_HEADER, guestMode, guestBookingAllowed,
  hashToken, newToken, normalizeEmail, readToken,
} from '../utils/guest';
import { stripe, checkStripeIntent, settlePayment } from '../services/payment.service';
import { closePaymentIntent, isAutoRefundableCancellation, autoRefundCancelledShipment } from '../services/refund.service';
import { isPostalFormatValid } from '../utils/postal';
import { decideCancellation, torontoInstant } from '../utils/cancellation-policy';
import { asString, escapeRegex, clampInt } from '../utils/sanitize';
import Adjustment from '../models/Adjustment';
import { labelBase64ForSize } from '../utils/label-size';

// Books the shipment with netParcel and attaches the returned label/tracking
// number to the shipment doc. Used both by confirmPayment (synchronous, client-
// initiated) and by the Stripe/PayPal webhooks as a safety net so a label still
// gets generated if the client never calls confirm-payment after paying.
// Does not save() — caller is responsible for persisting.
// netParcel lists every FedEx service (domestic, US and international) as "Drop-Off Only": a carrier
// pickup cannot be arranged for them. netParcel can price FedEx differently with a pickup, so getRates always takes
// the FedEx rows from a drop-off quote, which is also what bookShipment re-quotes.
export const isDropOffOnlyService = (...names: unknown[]): boolean =>
  names.some(n => /^fedex\b/i.test(String(n ?? '').trim()));

// Customs invoices and any other paperwork NetParcel returns besides the label. Held back like the label.
const collectExtraDocuments = (docs: any): { name: string; base64: string }[] => !Array.isArray(docs) ? [] : docs
  .filter((d: any) => d && typeof d.document_name === 'string' && d.document_name !== 'labels' &&
    typeof d.base64_encoded_string === 'string' && d.base64_encoded_string.length > 0 && d.base64_encoded_string.length < 8_000_000)
  .slice(0, 5)
  .map((d: any) => ({ name: d.document_name.slice(0, 80), base64: d.base64_encoded_string }));

const parcelWeight = (shipment: IShipment): { total: number; unit: 'kg' | 'lbs' } => ({
  total: shipment.parcels.reduce((sum, p) => sum + (Number(p.weight) || 0) * (Number(p.quantity) || 1), 0),
  unit: shipment.parcels[0]?.weightUnit === 'lbs' ? 'lbs' : 'kg',
});

export const generateLabelForShipment = async (shipment: IShipment): Promise<boolean> => {
  try {
    if (shipment.customsReview?.required) {
      shipment.status = 'label_pending';
      shipment.labelFailureMessage = 'Customs details need staff review before the label can be issued.';
      return false;
    }
    const pd = shipment.pickupDetails;
    const ss = shipment.specialServices || {};
    // The date saved at booking can be days old when staff retry a label, and netParcel refuses a ship date in the
    // past ("Ship Date cannot be in the past") after the customer has already paid. Use today's date instead and keep
    // a note of the change. A date that is still today or later is sent exactly as booked.
    const shipDate = labelShipDate(pd?.pickupDate);
    if (pd?.pickupDate !== shipDate) {
      if (Array.isArray(shipment.statusHistory)) shipment.statusHistory.push({ status: shipment.status, timestamp: new Date(),
        note: pd?.pickupDate ? `Ship date moved from ${pd.pickupDate} to ${shipDate} because the booked date had passed.` : `No ship date was saved; ${shipDate} was used.` } as any);
      if (pd && pd.pickupDate) pd.pickupDate = shipDate;
    }

    const pickupBlock = pd?.method === 'schedule_pickup' ? {
      location: pd.location || 'Front Door',
      instructions: pd.instructions || '',
      ready_time: { ready_hour: pd.readyHour || '09', ready_min: pd.readyMin || '00' },
      close_time: { close_hour: pd.closeHour || '17', close_min: pd.closeMin || '00' },
    } : undefined;

    const refs = (shipment.references || []).map((r) => ({
      reference_name: r.referenceName,
      reference_value: r.referenceValue,
    }));
    // Customer references take priority over the optional internal order reference.
    if (refs.length < 3) refs.push({ reference_name: 'Order', reference_value: shipment.shipmentNumber });

    const shipPayload = {
      ship: {
        shipper_type: shipment.shipper.addressType || 'consumer',
        consignee_type: shipment.recipient.addressType || 'consumer',
        origin: {
          ...netparcelService.buildAddress(shipment.shipper),
          // netParcel's field is "Company / Person" and it rejects the order ("Consignee Name Cannot be blank")
          // when it is empty, after the customer has already paid. A person's name is a valid value.
          company_name: shipment.shipper.company?.trim() || shipment.shipper.name,
          address2: shipment.shipper.street2?.trim() || '', // null prints as the word "null" on the customs invoice
          address_type: shipment.shipper.isResidential ? 'residential' : null,
        },
        destination: {
          ...netparcelService.buildAddress(shipment.recipient),
          company_name: shipment.recipient.company?.trim() || shipment.recipient.name,
          address2: shipment.recipient.street2?.trim() || '',
          address_type: shipment.recipient.isResidential ? 'residential' : null,
          email: shipment.recipient.email,
          send_email_confirmation: !!shipment.recipient.email && shipment.notifyRecipient !== false,
        },
        service: {
          service_code: parseInt(shipment.selectedRate.serviceCode, 10) || shipment.selectedRate.serviceCode,
          service_name: shipment.selectedRate.serviceName,
        },
        ship_date: shipDate,
        pick_up: pickupBlock,
        special_services: {
          saturday_delivery: ss.saturdayDelivery || false,
          signature_required: ss.signatureRequired || false,
          adult_signature: ss.adultSignature || false,
          hold_for_pickup: ss.holdForPickup || false,
          inside_pickup: ss.insidePickup || false,
          inside_delivery: ss.insideDelivery || false,
          tailgate_pickup: ss.tailgatePickup || false,
          tailgate_delivery: ss.tailgateDelivery || false,
        },
        packaging_information: netparcelService.buildPackagingInformation(shipment.parcels, shipment.packagingType),
        references: refs.slice(0, 3),
        generate_label: true,
        customs_invoice: shipment.shipmentType === 'international'
          ? (shipment.customsInvoice
            ? netparcelService.buildCustomsInvoice(shipment.customsInvoice, parcelWeight(shipment))
            : shipment.packagingType === 'Envelope'
              ? netparcelService.buildDocumentCustomsInvoice(shipment.shipper.country, parcelWeight(shipment))
              : undefined)
          : undefined,
      },
    };

    const npShipment = await netparcelService.createShipment(shipPayload);

    shipment.netparcelOrderId = npShipment.order_id;
    shipment.trackingNumber = npShipment.master_tracking_num;
    shipment.labelUrl = npShipment.tracking_url;
    shipment.status = pickupBlock ? 'pickup_scheduled' : 'label_generated';

    const labelDoc = npShipment.documents?.find((d: any) => d.document_name === 'labels');
    if (labelDoc?.base64_encoded_string) {
      shipment.labelBase64 = labelDoc.base64_encoded_string;
    }
    shipment.documents = collectExtraDocuments(npShipment.documents);
    shipment.labelFailure = undefined;
    shipment.labelFailureMessage = undefined;
    return true;
  } catch (labelErr: any) {
    logger.warn(`Label generation failed for shipment ${shipment._id}, will need retry:`, labelErr);
    shipment.status = 'label_pending';
    // "rejected": the carrier refused the order, so booking again is safe once the cause is fixed.
    // "uncertain": the answer never arrived, so the order may exist and must be checked before booking again.
    shipment.labelFailure = labelErr?.outcome === 'rejected' ? 'rejected' : 'uncertain';
    shipment.labelFailureMessage = String(labelErr?.message || 'Unknown error').slice(0, 500);
    shipment.labelAttempts = (shipment.labelAttempts || 0) + 1;
    shipment.lastLabelAttemptAt = new Date();
    return false;
  }
};

const QUOTE_VALIDITY_DAYS: Record<'quick' | 'detailed', number> = {
  quick: 15,
  detailed: 60,
};


// Normalized fingerprint of the inputs that define a quote — used to dedupe identical
// re-quotes for the same user (same addresses/contact/package values) instead of
// saving a fresh record every time.
const SIGNATURE_FIELDS = [
  'originPostal', 'originCity', 'originProvince', 'originCountry', 'originResidential',
  'originName', 'originCompany', 'originStreet', 'originStreet2', 'originPhone', 'originEmail',
  'destinationPostal', 'destinationCity', 'destinationProvince', 'destinationCountry', 'destinationResidential',
  'destinationName', 'destinationCompany', 'destinationStreet', 'destinationStreet2', 'destinationPhone', 'destinationEmail',
  'weight', 'weightUnit', 'length', 'width', 'height', 'dimensionUnit',
  'description', 'insuranceAmount', 'specialHandling', 'packagingType', 'packages',
];
const buildQuoteSignature = (body: Record<string, any>): string => {
  const normalized: Record<string, any> = {};
  for (const key of SIGNATURE_FIELDS) {
    const v = body[key];
    normalized[key] = typeof v === 'string' ? v.trim().toLowerCase() : v ?? null;
  }
  return JSON.stringify(normalized);
};

const generateShipmentNumber = nextBookingReference;

// This endpoint returns decimal currency amounts. Magnitude never determines units.
const parseNpPrice = (raw: string | number): number => {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^\d+(?:\.\d+)?$/.test(raw.trim()))) {
    throw new Error('Invalid amount in carrier rate response.');
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error('Invalid amount in carrier rate response.');
  return Number(n.toFixed(2));
};

// Returns null when NetParcel gives no transit time. We never invent one (no default of 5, no minimum of 1).
const calcTransitDays = (transitDays?: string | number, minDate?: string, maxDate?: string, baseDate: string = todayInToronto()): number | null => {
  // Prefer direct transit_days from API
  if (transitDays !== undefined && transitDays !== null) {
    const d = parseInt(String(transitDays), 10);
    if (!isNaN(d) && d > 0) return d;
  }
  const day = normalizeDeliveryDate(maxDate || minDate || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const diff = Math.round((Date.parse(day) - Date.parse(baseDate)) / 86400000);
  return diff > 0 ? diff : null;
};

// NetParcel sometimes returns the ship date itself as the delivery date for services with a longer trip
// (e.g. Purolator international: date = ship date, transit_days 5-8). That is a placeholder, not an arrival day.
// We never compute a replacement date: every delivery value comes from NetParcel. For a placeholder we show no date,
// and the customer sees NetParcel's own transit_days ("6 business days") instead.
const resolveDeliveryDate = (rawDate: string, rawTransit: string | number | undefined, baseDate: string): string => {
  const day = normalizeDeliveryDate(rawDate);
  const statedSameDay = rawTransit !== undefined && rawTransit !== null && parseInt(String(rawTransit), 10) === 0;
  return day === baseDate && !statedSameDay ? '' : day;
};

// P.O. Box, case postale, general delivery / poste restante. "Box" alone needs a number so "Boxwood Dr" passes.
// "box\s*(?:#\s*)?\d+" (not "box\s*#?\s*\d+"): two adjacent \s* make a long run of spaces take quadratic time.
const PO_BOX = /\b(?:p\.?\s*o\.?\s*box|post\s+office\s+box|postal\s+box|box\s*(?:#\s*)?\d+|c\.?\s*p\.?\s+\d+|case\s+postale|general\s+delivery|poste\s+restante)\b/i;

// Address text goes through regexes and on to NetParcel, so bound every field before any of that runs.
// An unbounded street or city would otherwise let one anonymous request tie up the single-threaded server.
const ADDRESS_TEXT_MAX: Record<string, number> = {
  Name: 150, Company: 150, Street: 200, Street2: 200, City: 150, Province: 80, Postal: 20, Phone: 40, Email: 254,
};
/** Name of the first address field that is not text or is too long, or null when all are fine. */
export const overlongAddressField = (body: Record<string, any>): string | null => {
  for (const prefix of ['origin', 'destination']) {
    for (const [suffix, max] of Object.entries(ADDRESS_TEXT_MAX)) {
      const value = body?.[prefix + suffix];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string' && typeof value !== 'number') return prefix + suffix;
      if (String(value).length > max) return prefix + suffix;
    }
  }
  return null;
};
// First letter of a Canadian postal code -> province/territory (X is shared by NT and NU).
const CA_POSTAL_PROVINCES: Record<string, string[]> = {
  A: ['NL'], B: ['NS'], C: ['PE'], E: ['NB'], G: ['QC'], H: ['QC'], J: ['QC'], K: ['ON'], L: ['ON'], M: ['ON'], N: ['ON'], P: ['ON'],
  R: ['MB'], S: ['SK'], T: ['AB'], V: ['BC'], X: ['NT', 'NU'], Y: ['YT'],
};

// A future pickup is priced differently (e.g. UPS pickup charge), so the pickup date is sent as the ship date,
// as netParcel's Rate & Ship form does. Malformed or past dates are left out and netParcel prices for today.
const todayInToronto = (): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());
// The ship date sent when the label is booked. Today or later is kept as booked; anything else (missing, malformed or
// already past) becomes today in Toronto, and a Sunday becomes Monday because carriers do not collect or accept on Sundays.
export const labelShipDate = (booked: unknown, now: Date = new Date()): string => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(now);
  if (typeof booked === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(booked) && !Number.isNaN(Date.parse(booked)) && booked >= today) return booked;
  const d = new Date(`${today}T12:00:00Z`);
  if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
export const rateShipDate = (date: unknown): string | undefined =>
  typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(date)) && date >= todayInToronto()
    ? date
    : undefined;

// Weight and dimension units must describe the same system. A missing unit follows the other one; with neither the
// quote form's own default (pounds and inches) applies. Returns null for a mixed or unknown pair.
export const resolveUnitPair = (weightUnit: unknown, dimensionUnit: unknown): 'metric' | 'imperial' | null => {
  const w = weightUnit === undefined || weightUnit === null || weightUnit === '' ? null : weightUnit;
  const d = dimensionUnit === undefined || dimensionUnit === null || dimensionUnit === '' ? null : dimensionUnit;
  if ((w !== null && w !== 'kg' && w !== 'lbs') || (d !== null && d !== 'cm' && d !== 'in')) return null;
  const weightSystem = w === null ? null : w === 'kg' ? 'metric' : 'imperial';
  const dimensionSystem = d === null ? null : d === 'cm' ? 'metric' : 'imperial';
  if (weightSystem && dimensionSystem && weightSystem !== dimensionSystem) return null;
  return weightSystem || dimensionSystem || 'imperial';
};

// ── POST /api/shipments/rates ────────────────────────────────────────────────
export const getRates = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const {
      originPostal, destinationPostal,
      originCity = '', destinationCity = '',
      originProvince = '', destinationProvince = '',
      originCountry = 'CA', destinationCountry = 'CA',
      originResidential = false, destinationResidential = false,
      originName = '', originCompany = '', originStreet = '', originStreet2 = '',
      originPhone = '', originEmail = '',
      destinationName = '', destinationCompany = '', destinationStreet = '', destinationStreet2 = '',
      destinationPhone = '', destinationEmail = '',
      weight, weightUnit = 'lbs',
      length, width, height, dimensionUnit = 'in',
      description = 'Package',
      insuranceAmount = 0,
      specialHandling = false,
      packagingType = 'My Packaging',
      freightClass,
      quoteType = 'quick',
      pickupMethod, // 'schedule_pickup' | 'drop_off' | undefined
      specialServices = {},
      packages,
      shipperType = 'consumer', consigneeType = 'consumer',
    } = req.body;

    if (![shipperType, consigneeType].every(type => type === 'consumer' || type === 'business')) {
      return res.status(400).json({ success: false, message: 'Party type must be consumer or business.' });
    }
    // Before any regex touches the address text (see ADDRESS_TEXT_MAX)
    const badAddressField = overlongAddressField(req.body);
    if (badAddressField) {
      return res.status(400).json({ success: false, message: 'An address field is too long or not text. Please shorten it and try again.' });
    }
    for (const [label, country, postal, city] of [
      ['Origin', originCountry, originPostal, originCity],
      ['Destination', destinationCountry, destinationPostal, destinationCity],
    ]) {
      if (typeof city !== 'string' || !city.trim()) return res.status(400).json({ success: false, message: `${label} city is required.` });
      if (typeof country !== 'string' || !isPostalFormatValid(country, postal ?? '')) {
        return res.status(400).json({ success: false, message: `${label} postal code is missing or invalid for the selected country.` });
      }
    }

    // Map frontend labels to valid netParcel packaging types
    const VALID_PACKAGING = ['My Packaging', 'Envelope', 'Pak', 'Pallet'];
    const resolvedPackaging = VALID_PACKAGING.includes(packagingType) ? packagingType : 'My Packaging';
    if (!VALID_PACKAGING.includes(packagingType)) return res.status(400).json({ success: false, message: 'Unsupported packaging type.' });

    // Kilograms go with centimetres and pounds with inches. A mixed pair used to be priced as pounds but labelled as
    // kilograms, so it is refused instead of guessed.
    const unitPair = resolveUnitPair(req.body.weightUnit, req.body.dimensionUnit);
    if (!unitPair) return res.status(400).json({ success: false, message: 'Use kilograms with centimetres, or pounds with inches.' });
    const uom: 'I' | 'M' = unitPair === 'imperial' ? 'I' : 'M';

    // Multi-package shipments: use the full packages[] array when provided (each package
    // rated individually by netParcel), falling back to the single flat weight/length/width/height
    // fields for callers that don't send packages[] (e.g. resumed saved quotes).
    const requestedRows: any[] = Array.isArray(packages) && packages.length > 0
      ? packages
      : [{ length, width, height, weight, insuranceAmount, description, specialHandling, freightClass }];
    // An envelope is one document envelope at netParcel's envelope limit, whatever the hidden package row holds
    const packageRows: any[] = resolvedPackaging === 'Envelope'
      ? [envelopePackage({ ...requestedRows[0], description: requestedRows[0]?.description || 'Documents' }, uom)]
      : requestedRows;

    for (const [index, p] of packageRows.entries()) {
      if (!p || !Number.isFinite(Number(p.weight)) || Number(p.weight) <= 0) {
        return res.status(400).json({ success: false, message: `Package ${index + 1}: weight must be greater than zero.` });
      }
      for (const dimension of ['length', 'width', 'height']) {
        const value = Number(p[dimension] ?? 0);
        if (!Number.isFinite(value) || value < 0 || (['My Packaging', 'Pallet'].includes(resolvedPackaging) && value === 0)) {
          return res.status(400).json({ success: false, message: `Package ${index + 1}: enter a valid ${dimension}.` });
        }
      }
    }

    // netParcel's API requires freight_class whenever packaging_type is "Pallet"
    if (resolvedPackaging === 'Pallet' && packageRows.some((p) => !p.freightClass)) {
      return res.status(400).json({ success: false, message: 'Freight class is required for Pallet (LTL) shipments.' });
    }

    const shipDate = rateShipDate(req.body.pickupDate);

    // Clean inputs
    const cleanPostal = (p: string, country?: string) => {
      const s = (p || '').trim().toUpperCase().replace(/\s+/g, '');
      if (!s) return null;
      // Canadian postal code: normalize to "A1A 1A1" format
      if ((country || 'CA') === 'CA' && /^[A-Z]\d[A-Z]\d[A-Z]\d$/.test(s)) {
        return `${s.slice(0, 3)} ${s.slice(3)}`;
      }
      // US ZIP: normalize to "12345" or "12345-6789"
      if (country === 'US' && /^\d{9}$/.test(s)) {
        return `${s.slice(0, 5)}-${s.slice(5)}`;
      }
      return s;
    };
    // Full US state / CA province names → their 2-letter codes. Needed because geo
    // lookups and manually-typed forms often send the full name ("New York", "British
    // Columbia") rather than a code — the old "take the first word" fallback silently
    // turned "New York" into "NEW", an invalid state code that made UPS return zero
    // rates for the whole shipment while other carriers tolerated it.
    const US_STATE_CODES: Record<string, string> = {
      ALABAMA: 'AL', ALASKA: 'AK', ARIZONA: 'AZ', ARKANSAS: 'AR', CALIFORNIA: 'CA',
      COLORADO: 'CO', CONNECTICUT: 'CT', DELAWARE: 'DE', FLORIDA: 'FL', GEORGIA: 'GA',
      HAWAII: 'HI', IDAHO: 'ID', ILLINOIS: 'IL', INDIANA: 'IN', IOWA: 'IA',
      KANSAS: 'KS', KENTUCKY: 'KY', LOUISIANA: 'LA', MAINE: 'ME', MARYLAND: 'MD',
      MASSACHUSETTS: 'MA', MICHIGAN: 'MI', MINNESOTA: 'MN', MISSISSIPPI: 'MS', MISSOURI: 'MO',
      MONTANA: 'MT', NEBRASKA: 'NE', NEVADA: 'NV', 'NEW HAMPSHIRE': 'NH', 'NEW JERSEY': 'NJ',
      'NEW MEXICO': 'NM', 'NEW YORK': 'NY', 'NORTH CAROLINA': 'NC', 'NORTH DAKOTA': 'ND', OHIO: 'OH',
      OKLAHOMA: 'OK', OREGON: 'OR', PENNSYLVANIA: 'PA', 'RHODE ISLAND': 'RI', 'SOUTH CAROLINA': 'SC',
      'SOUTH DAKOTA': 'SD', TENNESSEE: 'TN', TEXAS: 'TX', UTAH: 'UT', VERMONT: 'VT',
      VIRGINIA: 'VA', WASHINGTON: 'WA', 'WEST VIRGINIA': 'WV', WISCONSIN: 'WI', WYOMING: 'WY',
      'DISTRICT OF COLUMBIA': 'DC',
    };
    const CA_PROVINCE_CODES: Record<string, string> = {
      ALBERTA: 'AB', 'BRITISH COLUMBIA': 'BC', MANITOBA: 'MB', 'NEW BRUNSWICK': 'NB',
      'NEWFOUNDLAND AND LABRADOR': 'NL', 'NORTHWEST TERRITORIES': 'NT', 'NOVA SCOTIA': 'NS', NUNAVUT: 'NU',
      ONTARIO: 'ON', 'PRINCE EDWARD ISLAND': 'PE', QUEBEC: 'QC', SASKATCHEWAN: 'SK', YUKON: 'YT',
    };
    const cleanProvince = (p: string, country?: string) => {
      const s = (p || '').trim();
      if (!s) return null;
      const upper = s.toUpperCase();
      if ((country || 'CA') === 'US' && US_STATE_CODES[upper]) return US_STATE_CODES[upper];
      if ((country || 'CA') === 'CA' && CA_PROVINCE_CODES[upper]) return CA_PROVINCE_CODES[upper];
      // If it's already a short code (≤3 chars) use as-is
      if (s.length <= 3) return upper;
      // Otherwise take the first word as the code (e.g. "NWFP Peshawar" → "NWFP")
      return s.split(/\s+/)[0].toUpperCase();
    };
    // Geo lookups (e.g. zippopotam.us) can return neighborhood-qualified names like
    // "Ajax East" for a postal code whose canonical municipality is "Ajax" — netParcel's
    // carrier-matching expects the canonical city, so strip trailing directional suffixes.
    // A single \s (not \s+) keeps this linear on a long run of spaces; trim() removes any extra spaces left behind.
    const cleanCity = (c: string) => (c || '').replace(/\s(North\s?East|North\s?West|South\s?East|South\s?West|East|West|North|South)$/i, '').trim();

    // Address checks netParcel's API does not do at quote time (its Rate & Ship form does): couriers cannot pick up
    // from or deliver to a P.O. Box, and a Canadian postal code's first letter fixes the province.
    for (const [label, street, street2] of [
      ['Pickup', originStreet, originStreet2],
      ['Delivery', destinationStreet, destinationStreet2],
    ]) {
      if (PO_BOX.test(`${street || ''} ${street2 || ''}`)) {
        return res.status(400).json({ success: false,
          message: `${label} address identified as a P.O. Box. Please enter a street address; couriers cannot use P.O. Boxes and address correction fees may apply.` });
      }
    }
    for (const [label, country, postal, province] of [
      ['Origin', originCountry, originPostal, originProvince],
      ['Destination', destinationCountry, destinationPostal, destinationProvince],
    ]) {
      if (country !== 'CA') continue;
      const expected = CA_POSTAL_PROVINCES[String(postal || '').trim().toUpperCase().charAt(0)];
      const prov = cleanProvince(province, 'CA');
      if (expected && prov && !expected.includes(prov)) {
        return res.status(400).json({ success: false,
          message: `${label} postal code ${String(postal).trim().toUpperCase()} belongs to ${expected.join(' or ')}, not ${prov}. Please check the province or postal code.` });
      }
    }

    // netParcel rates UPS/FedEx/DHL dynamically based on full address, contact info,
    // address type (residential/business), and Pickup vs Drop-Off — blank/omitted values
    // here produce a different (and higher) rate than the Rate & Ship workflow, even
    // when postal/city/province/package data match exactly. Populate everything the
    // client has, and always send an explicit pick_up requirement.
    const ratePayload = {
      rate: {
        shipper_type: shipperType,
        consignee_type: consigneeType,
        ...(shipDate ? { ship_date: shipDate } : {}),
        origin: {
          country: originCountry,
          postal_code: cleanPostal(originPostal, originCountry) ?? '',
          province: cleanProvince(originProvince, originCountry) ?? '',
          city: cleanCity(originCity),
          name: originName || '',
          address1: originStreet || '',
          address2: originStreet2 || '',
          address3: '',
          phone: originPhone || '',
          fax: '',
          address_type: originResidential ? 'residential' : 'business',
          company_name: originCompany || '',
          email: originEmail || undefined,
        },
        destination: {
          country: destinationCountry,
          postal_code: cleanPostal(destinationPostal, destinationCountry) ?? '',
          province: cleanProvince(destinationProvince, destinationCountry) ?? '',
          city: cleanCity(destinationCity),
          name: destinationName || '',
          address1: destinationStreet || '',
          address2: destinationStreet2 || '',
          address3: '',
          phone: destinationPhone || '',
          fax: '',
          address_type: destinationResidential ? 'residential' : 'business',
          company_name: destinationCompany || '',
          email: destinationEmail || undefined,
        },
        // Explicit Pickup/Drop-Off — required by netParcel to match Rate & Ship pricing.
        // Defaults to Drop-Off when not specified (same as netParcel's own quote screens and as
        // bookShipment's re-quote). Pickup is only requested when the customer chooses it; some
        // carriers price it higher, and the price always comes from netParcel.
        pick_up: pickupMethod !== 'schedule_pickup'
          ? { required: false }
          : {
              required: true,
              location: req.body.pickupLocation || 'Front Door',
              instructions: req.body.pickupInstructions || '',
              ready_time: {
                ready_hour: req.body.readyHour || '09',
                ready_min: req.body.readyMin || '00',
              },
              close_time: {
                close_hour: req.body.closeHour || '17',
                close_min: req.body.closeMin || '00',
              },
            },
        breakdown_rates: true,
        // Special services affect UPS pricing significantly (confirmed: signature_required
        // alone accounts for the entire UPS discrepancy vs. Rate & Ship — ~$10.85-10.92 on
        // Worldwide Expedited/Express Saver for this route). Must mirror whatever the
        // reference/actual shipment configuration uses, since carriers price it differently
        // from DHL/FedEx/Purolator (which ignore it for rating purposes).
        special_services: {
          signature_required: !!specialServices.signatureRequired,
          adult_signature: !!specialServices.adultSignature,
          saturday_delivery: !!specialServices.saturdayDelivery,
          hold_for_pickup: !!specialServices.holdForPickup,
          inside_pickup: !!specialServices.insidePickup,
          inside_delivery: !!specialServices.insideDelivery,
          tailgate_pickup: !!specialServices.tailgatePickup,
          tailgate_delivery: !!specialServices.tailgateDelivery,
        },
        items: [{
          name: description || 'Package',
          quantity: 1,
          weight: packageRows.reduce((sum, p) => sum + (parseFloat(p.weight) || 0), 0),
          weightUnit: uom === 'I' ? 'lbs' : 'kg',
          price: packageRows.reduce((sum, p) => sum + (parseFloat(p.insuranceAmount) || 0), 0),
          requires_shipping: true,
          taxable: true,
        }],
        packaging_information: {
          packaging_type: resolvedPackaging,
          uom,
          packages: packageRows.map((p) => ({
            length: parseFloat(p.length) || 0,
            width: parseFloat(p.width) || 0,
            height: parseFloat(p.height) || 0,
            weight: parseFloat(p.weight) || 0,
            insurance_amount: parseFloat(p.insuranceAmount) || 0,
            description: p.description || description || 'Package',
            special_handling: !!p.specialHandling,
            // netParcel requires freight_class when packaging_type is "Pallet"
            ...(resolvedPackaging === 'Pallet' && p.freightClass ? { freight_class: String(p.freightClass) } : {}),
          })),
        },
      },
    };

    logger.info('netParcel rate payload: ' + JSON.stringify(ratePayload));

    let npRates;
    let notice: string | undefined;
    try {
      npRates = await netparcelService.getRates(ratePayload);
      // Exclude netParcel's own generic/non-bookable "Preferred Pickup" placeholder rate (code 380000, no tariff)
      npRates = npRates.filter((r: any) => r.service_code !== '380000');
      // FedEx cannot be picked up, and bookShipment always re-quotes it as drop-off. On some lanes netParcel prices a
      // FedEx quote with pickup differently (tens of dollars), so a pickup quote would show a price the booking then
      // rejects (409 RATE_CHANGED). When the customer asked for a pickup, take the FedEx rows from a drop-off quote.
      if (pickupMethod === 'schedule_pickup' && npRates.some((r: any) => isDropOffOnlyService(r.service_name))) {
        try {
          const dropOffRates = await netparcelService.getRates({ rate: { ...ratePayload.rate, pick_up: { required: false } } });
          const fedexDropOff = new Map<string, any>(dropOffRates
            .filter((r: any) => isDropOffOnlyService(r.service_name))
            .map((r: any) => [String(r.service_code), r]));
          npRates = npRates.flatMap((r: any) => !isDropOffOnlyService(r.service_name) ? [r]
            : fedexDropOff.has(String(r.service_code)) ? [fedexDropOff.get(String(r.service_code))] : []);
        } catch (err: any) {
          // Better to hide FedEx than to quote a price that cannot be booked.
          logger.error('FedEx drop-off re-quote failed, hiding FedEx from the pickup quote:', err?.message || err);
          npRates = npRates.filter((r: any) => !isDropOffOnlyService(r.service_name));
        }
      }
      // Purolator rejects Hold for Pickup with "signature not required" (netParcel's form refuses the whole quote), yet
      // the API still prices it. Drop Purolator for that combination rather than offer services that fail at booking.
      if (specialServices.holdForPickup && !specialServices.signatureRequired && !specialServices.adultSignature) {
        const before = npRates.length;
        npRates = npRates.filter((r: any) => !/^purolator\b/i.test(String(r.service_name || '')));
        if (npRates.length < before) notice = 'Purolator is not available with Hold for Pickup unless a signature is required.';
      }
      logger.info(`netParcel returned ${npRates.length} rates`);
      if (!npRates.length) {
        const message = notice
          ? `${notice} No other carrier serves this shipment; require a signature or turn off Hold for Pickup.`
          : 'No carrier returned a rate for these shipment details. Review the package weight, dimensions, packaging type, requested services and route, or contact support.';
        return res.status(422).json({ success: false, message });
      }
    } catch (err: any) {
      logger.error('netParcel getRates failed:', err?.message || err);
      return res.status(err?.statusCode === 422 ? 422 : 502).json({ success: false,
        message: err?.statusCode === 422 ? err.message : 'Unable to fetch shipping rates. Please try again.',
        ...(err?.carrierErrors ? { carrierErrors: err.carrierErrors } : {}) });
    }

    const baseDate = shipDate || todayInToronto();
    // Minimum markup is $10 within Canada and the USA, and $15 for international shipments.
    const lowerMinimum = hasLowerMinimumMarkup(originCountry, destinationCountry);
    // A rate without a currency cannot be priced honestly, and we never assume one. Drop it and say so in the log.
    const withCurrency = npRates.filter((r: any) => {
      const ok = String(r.currency ?? '').trim() !== '';
      if (!ok) logger.warn(`netParcel rate ${r.service_code} (${r.service_name}) has no currency; hidden from the quote.`);
      return ok;
    });
    // Never quote below NetParcel's own price: a rate whose charge is not a number, or is under the carrier
    // cost, is hidden and logged instead of being offered to a customer.
    const aboveCost = withCurrency.filter((r: any) => {
      const cost = parseNpPrice(r.total_price);
      const charge = shippingCharge(cost, lowerMinimum);
      const ok = Number.isFinite(cost) && Number.isFinite(charge) && charge >= cost;
      if (!ok) logger.error(`Rate ${r.service_code} (${r.service_name}) hidden: charge ${charge} is below NetParcel cost ${cost}.`);
      return ok;
    });
    const normalized = aboveCost.map((r: any) => {
      let transitDays = calcTransitDays(r.transit_days, r.min_delivery_date, r.max_delivery_date, baseDate);
      const transitDaysUnit = transitDays !== null && parseInt(String(r.transit_days), 10) > 0 ? 'business' : 'calendar';
      let estimatedDelivery = resolveDeliveryDate(r.max_delivery_date || r.min_delivery_date || '', r.transit_days, baseDate);
      // Business days only: a Sunday date is never shown, and neither is a day count worked out from that date.
      if (isSundayDate(estimatedDelivery)) {
        estimatedDelivery = '';
        if (transitDaysUnit === 'calendar') transitDays = null;
      }
      return {
        carrierId: r.service_code,
        carrierName: r.service_name.split(' ')[0],
        serviceCode: r.service_code,
        serviceName: r.service_name,
        totalCharge: shippingCharge(parseNpPrice(r.total_price), lowerMinimum),
        tariffPrice: parseNpPrice(r.tarriff_price || r.tariff_price || 0),
        currency: String(r.currency).trim().toUpperCase(),
        transitDays,
        // NetParcel's own transit_days are business days; a count worked out from calendar dates is calendar days.
        transitDaysUnit,
        estimatedDelivery,
        mode: r.mode, // 1=Express, 2=Ground
        dropOffOnly: isDropOffOnlyService(r.service_name),
      };
    });

    const rates = tagRates(normalized);

    const userId = (req as any).user?.userId;
    if (userId) {
      const resolvedType: 'quick' | 'detailed' = quoteType === 'detailed' ? 'detailed' : 'quick';
      const validityDays = QUOTE_VALIDITY_DAYS[resolvedType];
      try {
        await SavedQuote.findOneAndUpdate(
          { user: userId, type: resolvedType, signature: buildQuoteSignature(req.body) },
          {
            user: userId,
            type: resolvedType,
            signature: buildQuoteSignature(req.body),
            formData: req.body,
            rates,
            expiresAt: new Date(Date.now() + validityDays * 24 * 60 * 60 * 1000),
          },
          { upsert: true, new: true }
        );
      } catch (err) {
        logger.error('Failed to save quote:', err);
      }
    }

    res.json({ success: true, rates, count: rates.length, ...(notice ? { notice } : {}) });
  } catch (error) {
    next(error);
  }
};

// Everything a guest must satisfy before a booking record is created.
const assertGuestBooking = (req: Request): { email: string; phone: string } => {
  const unavailable = () => requestError(403, 'Guest checkout is not available. Please sign in to book.');
  if (guestMode() === 'off') throw unavailable();
  // content-length can be absent or false (chunked uploads), so the parsed body is measured too.
  if (Number(req.headers['content-length'] || 0) > GUEST_BODY_LIMIT_BYTES || JSON.stringify(req.body ?? {}).length > GUEST_BODY_LIMIT_BYTES) throw requestError(413, 'Request is too large.');
  // Hidden spam-trap field: people leave it empty, form-filling bots do not.
  if (typeof req.body?.website === 'string' && req.body.website.trim() !== '') throw requestError(400, 'Request rejected.');
  const email = normalizeEmail(req.body?.guestEmail);
  if (!email) throw requestError(400, 'A valid email address is required.');
  if (!guestBookingAllowed(email)) throw unavailable();
  if (req.body?.acceptTerms !== true) throw requestError(400, 'Please accept the Terms and Privacy Policy to continue.');
  return { email, phone: typeof req.body?.guestPhone === 'string' ? req.body.guestPhone.trim().slice(0, 40) : '' };
};

// ── POST /api/shipments/book (signed in) and /api/shipments/guest/book (guest) ──
const createBooking = (guest: boolean) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const {
      shipper, recipient, parcels, selectedRate,
      shipmentType,
      pickupDetails, specialServices, references,
      packagingType, customsInvoice, notifyRecipient,
    } = req.body;
    // A guest booking ignores any sign-in: it is owned by nobody until it is claimed after payment.
    const userId = guest ? undefined : (req as any).user?.userId;
    const guestContact = guest ? assertGuestBooking(req) : null;
    const guestToken = guest ? newToken() : null;

    if (references !== undefined && (!Array.isArray(references) || references.length > 3)) {
      return res.status(400).json({ success: false, message: 'A maximum of three customer references is supported.' });
    }

    if (!guest && !userId) throw requestError(401, 'Authentication required.');
    await assertBookingAccess(userId, guestContact?.email);
    if (req.body.acceptWeightAdjustment !== true) throw requestError(400, 'Please agree to carrier weight adjustments before proceeding to payment.');
    if (!shipper || !recipient || !Array.isArray(parcels) || !parcels.length || !selectedRate) {
      throw requestError(400, 'Addresses, packages and a selected service are required.');
    }
    // Every parcel must use the same, matching units, because the quote and the label each read them.
    const bookingSystems = new Set(parcels.map((p: any) => resolveUnitPair(p?.weightUnit, p?.dimensionUnit)));
    if (bookingSystems.has(null) || bookingSystems.size !== 1) throw requestError(400, 'Use kilograms with centimetres, or pounds with inches, for every package.');
    if (!['drop_off', 'schedule_pickup', undefined].includes(pickupDetails?.method)) throw requestError(400, 'Unsupported pickup method.');
    if (shipmentType === 'international' && packagingType !== 'Envelope' && !customsInvoice?.products?.length) {
      throw requestError(400, 'List the items, quantities, made-in countries and values for customs.');
    }
    if (shipmentType === 'international' && customsInvoice) {
      customsInvoice.reasonForExport = customsInvoice.reasonForExport || DEFAULT_EXPORT_REASON;
      // The currency of the declared values is the customer's statement. It is never assumed.
      const invoiceCurrency = String(customsInvoice.currency ?? '').trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(invoiceCurrency)) throw requestError(400, 'Choose the currency of the customs values.');
      customsInvoice.currency = invoiceCurrency;
      if (!CUSTOMS_EXPORT_REASONS.includes(customsInvoice.reasonForExport)) {
        throw requestError(400, 'Unsupported reason for export for the customs invoice.');
      }
      if (customsInvoice.taxType && customsInvoice.taxType !== 'None' && !CUSTOMS_TAX_TYPES.includes(customsInvoice.taxType)) {
        throw requestError(400, 'Unsupported tax ID type for the customs invoice.');
      }
      if (!Array.isArray(customsInvoice.products) || !customsInvoice.products.length ||
          customsInvoice.products.some((p: any) => !p?.description || !p?.madeIn)) {
        throw requestError(400, 'Each customs product needs a description and country of origin.');
      }
      // The carrier rejects bad quantities and prices after payment, so every line is checked now.
      customsInvoice.products.forEach((product: any, index: number) => {
        const quantity = Number(product.quantity);
        const unitPrice = Number(product.unitPrice);
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100000) {
          throw requestError(400, `Customs line ${index + 1}: quantity must be a whole number of at least 1.`);
        }
        if (product.unitPrice === '' || product.unitPrice === null || product.unitPrice === undefined || !Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > 100000000) {
          throw requestError(400, `Customs line ${index + 1}: enter a unit price of 0 or more.`);
        }
        product.quantity = quantity;
        product.unitPrice = Math.round(unitPrice * 100) / 100;
        product.totalPrice = Math.round(quantity * product.unitPrice * 100) / 100;
        // Optional SKU / product code: trimmed, at most 50 characters of letters, digits, - _ and spaces.
        const sku = typeof product.sku === 'string' ? product.sku.replace(/\s+/g, ' ').trim() : '';
        if (sku && (sku.length > 50 || !/^[A-Za-z0-9_\- ]+$/.test(sku))) {
          throw requestError(400, `Customs line ${index + 1}: the product code can have up to 50 letters, numbers, spaces, - or _.`);
        }
        if (sku) product.sku = sku; else delete product.sku;
      });
      customsInvoice.totalValue = Math.round(customsInvoice.products.reduce((sum: number, p: any) => sum + p.totalPrice, 0) * 100) / 100;
      for (const product of customsInvoice.products) {
        if (product.hsCode && !normalizeHsCode(product.hsCode)) throw requestError(400, 'Enter a valid optional HS code or leave it for staff review.');
      }
      classifyProducts(customsInvoice.products);

    }
    // The quote is re-run with the pickup method the customer really chose. It must not depend on the carrier name the
    // browser sent: getRates already prices a drop-off-only service (FedEx) as drop-off, and the booked rate is matched
    // by service code below, so a crafted request cannot price as drop-off but book a pickup.
    const quoteBody: Record<string, any> = {
      packages: parcels, packagingType, specialServices,
      weightUnit: parcels[0].weightUnit, dimensionUnit: parcels[0].dimensionUnit,
      pickupMethod: pickupDetails?.method || 'drop_off', pickupDate: pickupDetails?.pickupDate,
      pickupLocation: pickupDetails?.location, pickupInstructions: pickupDetails?.instructions,
      readyHour: pickupDetails?.readyHour, readyMin: pickupDetails?.readyMin,
      closeHour: pickupDetails?.closeHour, closeMin: pickupDetails?.closeMin,
      shipperType: shipper.addressType || 'consumer', consigneeType: recipient.addressType || 'consumer',
    };
    for (const [prefix, address] of [['origin', shipper], ['destination', recipient]] as const) {
      for (const [suffix, field] of Object.entries({ Postal: 'postalCode', City: 'city', Province: 'province', Country: 'country', Residential: 'isResidential', Name: 'name', Company: 'company', Street: 'street', Street2: 'street2', Phone: 'phone', Email: 'email' })) {
        quoteBody[prefix + suffix] = address[field];
      }
    }
    let quoteStatus = 200;
    let quoteResult: any;
    await getRates({ body: quoteBody } as Request, {
      status(code: number) { quoteStatus = code; return this; },
      json(data: any) { quoteResult = data; return this; },
    } as Response, error => { throw error; });
    if (quoteStatus !== 200) return res.status(quoteStatus).json(quoteResult);
    const authoritativeRate = quoteResult.rates.find((rate: any) =>
      String(rate.serviceCode) === String(selectedRate.serviceCode) &&
      rate.currency === String(selectedRate.currency || '').toUpperCase());
    if (!authoritativeRate || Number(selectedRate.totalCharge) !== authoritativeRate.totalCharge) {
      return res.status(409).json({ success: false, code: authoritativeRate ? 'RATE_CHANGED' : 'RATE_UNAVAILABLE',
        message: 'Rates have changed. Please review and select a current rate.', rates: quoteResult.rates });
    }

    const customsReviewRequired = shipmentType === 'international' && packagingType !== 'Envelope' &&
      (!customsInvoice?.products?.length || classifyProducts(customsInvoice.products));

    const shipmentNumber = await generateShipmentNumber();

    const shipment = await Shipment.create({
      shipmentNumber,
      userId: userId || undefined,
      guestEmail: guestContact?.email,
      guestPhone: guestContact?.phone,
      isGuest: guest,
      guestTokenHash: guestToken ? hashToken(guestToken) : undefined,
      guestTokenExpiresAt: guestToken ? new Date(Date.now() + GUEST_TOKEN_DAYS * 86_400_000) : undefined,
      termsAcceptedAt: guest ? new Date() : undefined,
      weightAdjustmentAgreement: { acceptedAt: new Date(), version: '2026-12-15',
        text: 'I authorize Pilot Courier to save my payment method securely with the payment provider and charge it later for any carrier weight adjustment, including applicable service charges. I will receive an email with the booked weight, carrier weight and amount charged. PayPal is available when connected and authorized.' },
      shipper,
      recipient,
      parcels,
      packagingType: packagingType || 'My Packaging',
      selectedRate: authoritativeRate,
      shipmentType,
      pickupDetails: pickupDetails && isDropOffOnlyService(authoritativeRate.carrierName, authoritativeRate.serviceName)
        ? { ...pickupDetails, method: 'drop_off' }
        : pickupDetails,
      specialServices,
      references,
      customsInvoice,
      customsReview: { required: !!customsReviewRequired },
      notifyRecipient: notifyRecipient !== false,
      status: 'pending_payment',
      payment: {
        amount: authoritativeRate.totalCharge,
        currency: authoritativeRate.currency,
        priceVerified: true,
        status: 'pending',
      },
    });

    // The customer went back from payment and booked again: retire the earlier unpaid booking so only one stays open.
    // Signed-in owners only (a guest cannot prove the old booking is theirs; the cleanup job removes those).
    if (userId && typeof req.body.supersedesShipmentId === 'string') {
      try { await supersedeUnpaidShipment(req.body.supersedesShipmentId, userId, String(shipment._id)); }
      catch (error) { logger.warn('Could not retire the earlier unpaid booking', error); }
    }

    // The raw guest token is shown once, here. Only its hash is stored.
    if (guest) res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      success: true,
      message: 'Shipment created. Proceed to payment.',
      shipmentId: shipment._id,
      shipmentNumber: shipment.shipmentNumber,
      ...(guestToken ? { guestToken } : {}),
    });
  } catch (error) {
    next(error);
  }
};
/** Cancels an earlier booking of the same customer that was never paid, and closes its card payment. Never touches a paid one. */
export async function supersedeUnpaidShipment(oldId: string, userId: string, newId: string): Promise<boolean> {
  if (!/^[a-f\d]{24}$/i.test(oldId) || oldId === newId) return false;
  const old = await Shipment.findOne({ _id: oldId, userId, status: 'pending_payment', 'payment.status': 'pending', netparcelOrderId: { $exists: false } });
  if (!old) return false;
  if (old.payment.stripeIntentId) {
    const outcome = await closePaymentIntent(old.payment.stripeIntentId);
    if (outcome === 'succeeded' || outcome === 'processing') return false; // it was paid after all; the webhook settles it
  }
  const done = await Shipment.updateOne({ _id: old._id, userId, status: 'pending_payment', 'payment.status': 'pending' }, {
    $set: { status: 'cancelled', cancellation: { requestedAt: new Date(), reason: 'Replaced by a newer booking', refundAmount: 0, notes: 'Never paid.' } },
    $push: { statusHistory: { status: 'cancelled', timestamp: new Date(), note: 'Replaced by a newer booking before payment' } },
  });
  return done.modifiedCount === 1;
}

export const bookShipment = createBooking(false);
export const bookGuestShipment = createBooking(true);

// Removes database ids and version keys so a stored document can be sent back through the normal booking checks.
const withoutDbKeys = (value: unknown): any =>
  JSON.parse(JSON.stringify(value ?? null), (key, v) => (key === '_id' || key === '__v' ? undefined : v));

// ── POST /api/shipments/:id/resume ───────────────────────────────────────────
// "Pay now" on a saved, unpaid booking. The old price is never charged: the saved details go back through the normal
// booking path, which asks the carrier for a fresh quote. Unchanged price: a new booking replaces the old one (nothing
// is sent to the carrier and nobody is charged). Changed price: 409 RATE_CHANGED with the fresh rates; the customer
// confirms the new total and calls again with expectedTotal, which the server still checks against the fresh quote.
export const resumeShipment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = (req as any).user?.userId;
    if (!userId) throw requestError(401, 'Authentication required.');
    const { id } = req.params;
    if (!/^[a-f\d]{24}$/i.test(id)) throw requestError(400, 'Invalid shipment ID.');
    const old: any = await Shipment.findOne({ _id: id, userId: new mongoose.Types.ObjectId(userId), isGuest: { $ne: true },
      status: 'pending_payment', 'payment.status': 'pending', netparcelOrderId: { $exists: false } }).lean();
    if (!old) throw requestError(404, 'This booking can no longer be paid. Please start a new shipment.');
    const expected = req.body?.expectedTotal;
    if (expected !== undefined && !(typeof expected === 'number' && Number.isFinite(expected) && expected > 0)) {
      throw requestError(400, 'Invalid confirmed price.');
    }
    const stored = withoutDbKeys(old.selectedRate) || {};
    const body = {
      shipper: withoutDbKeys(old.shipper), recipient: withoutDbKeys(old.recipient), parcels: withoutDbKeys(old.parcels),
      packagingType: old.packagingType, shipmentType: old.shipmentType,
      selectedRate: { ...stored, totalCharge: expected !== undefined ? expected : stored.totalCharge },
      pickupDetails: withoutDbKeys(old.pickupDetails) ?? undefined, specialServices: withoutDbKeys(old.specialServices) ?? {},
      references: withoutDbKeys(old.references) || [], customsInvoice: withoutDbKeys(old.customsInvoice) ?? undefined,
      notifyRecipient: old.notifyRecipient,
      // A new booking needs the customer's own agreement again; it is never carried over silently.
      acceptWeightAdjustment: req.body?.acceptWeightAdjustment === true,
      supersedesShipmentId: String(old._id),
    };
    const forwarded = Object.assign(Object.create(req), { body });
    return await bookShipment(forwarded as Request, res, next);
  } catch (error) {
    next(error);
  }
};

// ── POST /api/shipments/:id/confirm-payment ──────────────────────────────────
export const confirmPayment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { method, transactionId } = req.body;

    const owned = await payableShipment(req, id);
    if (method !== 'stripe' || typeof transactionId !== 'string' || transactionId !== owned.payment.stripeIntentId) {
      throw requestError(400, 'A verified Stripe payment is required. Use the PayPal capture endpoint for PayPal.');
    }
    const intent = await stripe.paymentIntents.retrieve(transactionId);
    const check = checkStripeIntent(intent, owned);
    if (!check.ok) throw requestError(400, 'Payment verification failed.');
    const shipment = await settlePayment(owned, 'stripe', intent.id);
    const labelGenerated = !!shipment.netparcelOrderId;

    // Only the signed-in owner of a paid shipment may receive the label. A guest gets a receipt and a prompt to register.
    const callerId = (req as any).user?.userId;
    const releaseLabel = !!shipment.userId && !!callerId && String(shipment.userId) === callerId;
    res.json({
      success: true,
      message: !releaseLabel
        ? 'Payment received. Create your free account to unlock your label and documents.'
        : labelGenerated
          ? 'Payment confirmed and label generated.'
          : 'Payment confirmed. Your label is being prepared and will be emailed to you. If it has not arrived within a few hours, our support team will contact you.',
      ...(releaseLabel ? {} : { claimRequired: true }),
      shipment: {
        shipmentNumber: shipment.shipmentNumber,
        trackingNumber: shipment.trackingNumber,
        status: shipment.status,
        ...(releaseLabel ? {
          labelUrl: shipment.labelUrl,
          labelBase64: shipment.labelBase64 ? `data:application/pdf;base64,${shipment.labelBase64}` : null,
        } : {}),
      },
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/shipments/track/:trackingNumber ─────────────────────────────────
export const trackShipment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { trackingNumber } = req.params;

    const shipment = await Shipment.findOne({ trackingNumber }).lean();

    let liveTracking = null;
    if (shipment?.netparcelOrderId) {
      try {
        const order = await netparcelService.getOrder(shipment.netparcelOrderId, trackingNumber);
        // Public endpoint: pass through only what a recipient needs. NetParcel's `charges` are our wholesale cost
        // and must never be returned here (price minus cost would reveal the margin on every shipment).
        liveTracking = {
          status: order?.status?.status_name,
          carrier: order?.service_name,
          trackingUrl: order?.tracking_url,
        };
      } catch {
        logger.warn('Live tracking unavailable for:', trackingNumber);
      }
    }

    if (!shipment && !liveTracking) {
      return res.status(404).json({ success: false, message: 'Tracking number not found. Please check and try again.' });
    }

    res.json({
      success: true,
      tracking: {
        trackingNumber,
        status: liveTracking?.status || shipment?.status || 'unknown',
        carrier: liveTracking?.carrier || shipment?.selectedRate?.carrierName,
        serviceName: shipment?.selectedRate?.serviceName,
        estimatedDelivery: shipment?.selectedRate?.estimatedDelivery,
        trackingUrl: liveTracking?.trackingUrl || shipment?.labelUrl,
        shipper: shipment ? { city: shipment.shipper.city, province: shipment.shipper.province, country: shipment.shipper.country } : null,
        recipient: shipment ? { city: shipment.recipient.city, province: shipment.recipient.province, country: shipment.recipient.country } : null,
        // Status and time only: `note` holds internal text (e.g. "Provider payment verified", admin notes).
        statusHistory: (shipment?.statusHistory || []).map((e: any) => ({ status: e.status, timestamp: e.timestamp })),
        liveTracking,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/shipments/:id/label ─────────────────────────────────────────────
export const downloadLabel = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const userId = (req as any).user?.userId;

    if (!/^[a-f\d]{24}$/i.test(id)) {
      return res.status(400).json({ success: false, message: 'Invalid shipment ID.' });
    }
    if (!userId) return res.status(401).json({ success: false, message: 'Authentication required.' });

    const shipment = await Shipment.findById(id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found.' });

    // Signed in + owns it + paid, or nothing. This is the only place a label is released.
    assertDocumentAccess(shipment, userId);

    // If we stored the base64 label, re-fetch from netParcel order if missing
    if (!shipment.labelBase64 && shipment.netparcelOrderId) {
      try {
        const order = await netparcelService.getOrder(shipment.netparcelOrderId, shipment.trackingNumber);
        const labelDoc = order?.documents?.find((d: any) => d.document_name === 'labels');
        if (labelDoc?.base64_encoded_string) {
          shipment.labelBase64 = labelDoc.base64_encoded_string;
          await shipment.save();
        }
      } catch (err) {
        logger.warn('Failed to re-fetch label from netParcel:', err);
      }
    }

    if (!shipment.labelBase64) {
      return res.status(404).json({ success: false, message: 'Label not yet available for this shipment.' });
    }

    // Preferred label size (download/print only): the stored carrier label is never altered.
    let labelOut: string = shipment.labelBase64;
    try {
      const prefs = await User.findById(userId).select('settings.labelSize').lean();
      labelOut = await labelBase64ForSize(shipment.labelBase64, (prefs as any)?.settings?.labelSize);
    } catch { labelOut = shipment.labelBase64; }

    res.json({
      success: true,
      label: `data:application/pdf;base64,${labelOut}`,
      trackingNumber: shipment.trackingNumber,
      shipmentNumber: shipment.shipmentNumber,
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/shipments/:id/documents ─────────────────────────────────────────
// Customs invoices and other paperwork: released by the same gate as the label.
export const downloadDocuments = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    if (!/^[a-f\d]{24}$/i.test(id)) throw requestError(400, 'Invalid shipment ID.');
    const shipment = await Shipment.findById(id).select('+documents');
    if (!shipment) throw requestError(404, 'Shipment not found.');
    assertDocumentAccess(shipment, (req as any).user?.userId);
    res.json({
      success: true,
      shipmentNumber: shipment.shipmentNumber,
      documents: (shipment.documents || []).map((d) => ({ name: d.name, document: `data:application/pdf;base64,${d.base64}` })),
    });
  } catch (error) {
    next(error);
  }
};

// ── POST /api/shipments/:id/claim ────────────────────────────────────────────
// Attaches a paid guest shipment to the signed-in account, exactly once. The proof is either the guest token
// (header) or a recovery-link token (header). One conditional database update decides the winner, so two
// tabs or a replayed request cannot both succeed. Both tokens are destroyed by the update.
export const claimShipment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const userId = (req as any).user?.userId;
    if (!userId) throw requestError(401, 'Authentication required.');
    if (!/^[a-f\d]{24}$/i.test(id)) throw requestError(400, 'Invalid shipment ID.');
    const notClaimable = () => requestError(404, 'This shipment cannot be claimed. It may already be attached to an account.');

    const guestToken = readToken(req, GUEST_TOKEN_HEADER);
    const recoveryToken = readToken(req, RECOVERY_TOKEN_HEADER);
    if (!guestToken && !recoveryToken) throw notClaimable();
    const now = new Date();
    const proof = guestToken
      ? { guestTokenHash: hashToken(guestToken), $or: [{ guestTokenExpiresAt: { $exists: false } }, { guestTokenExpiresAt: { $gt: now } }] }
      : { recoveryTokens: { $elemMatch: { hash: hashToken(recoveryToken as string), expiresAt: { $gt: now } } } };

    const claimed = await Shipment.findOneAndUpdate(
      { _id: id, isGuest: true, userId: null, 'payment.status': 'completed', ...proof },
      { $set: { userId, claimedAt: now }, $unset: { guestTokenHash: '', recoveryTokens: '' } },
      { new: true },
    );
    if (!claimed) throw notClaimable();

    // The shipment is the customer's now, so the label can be emailed. Email trouble never undoes the claim.
    try {
      const [full, account] = await Promise.all([
        Shipment.findById(id).select('+documents'),
        User.findById(userId).select('email'),
      ]);
      if (full && account?.email) await emailService.sendLabelDelivery(account.email, full);
      if (full?.guestEmail && account?.email && full.guestEmail.toLowerCase() !== account.email.toLowerCase()) {
        await emailService.sendClaimNotice(full.guestEmail, full);
      }
    } catch (mailError) {
      logger.warn(`Claim emails failed for shipment ${id}`, mailError);
    }

    res.json({ success: true, message: 'Shipment attached to your account.', shipmentId: String(claimed._id), shipmentNumber: claimed.shipmentNumber });
  } catch (error) {
    next(error);
  }
};

// ── POST /api/shipments/:id/cancel ───────────────────────────────────────────
export const cancelShipment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { reason } = req.body;

    // Owner-only. Staff may also cancel a guest shipment nobody has claimed yet (the customer has no account).
    let shipment: IShipment;
    if ((req as any).user?.role === 'admin') {
      if (!/^[a-f\d]{24}$/i.test(req.params.id)) throw requestError(400, 'Invalid shipment ID.');
      const found = await Shipment.findById(req.params.id);
      if (!found) throw requestError(404, 'Shipment not found.');
      shipment = found;
    } else {
      shipment = await ownedShipment(req, req.params.id);
    }

    const cancellableStatuses = ['pending_payment', 'paid', 'label_pending', 'label_generated', 'pickup_scheduled'];
    if (!cancellableStatuses.includes(shipment.status)) {
      return res.status(400).json({ success: false, message: `Cannot cancel a shipment with status: ${shipment.status}. Once a parcel has been picked up, a person reviews the request: please contact support.` });
    }
    // The carrier may or may not have the order when it gave no answer: only staff can sort that out.
    if (shipment.status === 'label_pending' && shipment.labelFailure === 'uncertain' && (req as any).user?.role !== 'admin') {
      return res.status(409).json({ success: false, message: 'We are still confirming this booking with the carrier. Please contact support and we will cancel it for you.' });
    }

    // An unpaid card payment must never be able to succeed after the booking is cancelled.
    if (shipment.payment.status === 'pending' && shipment.payment.stripeIntentId) {
      const outcome = await closePaymentIntent(shipment.payment.stripeIntentId);
      if (outcome === 'succeeded' || outcome === 'processing') {
        return res.status(409).json({ success: false, message: 'A payment for this shipment is being processed. Please try again in a minute.' });
      }
    }

    // What the carrier charged for this order, read before cancelling (used only to work out our own part of a refund).
    let carrierCost: number | null = null;
    if (shipment.netparcelOrderId && shipment.payment.status === 'completed') {
      try {
        const order: any = await netparcelService.getOrder(shipment.netparcelOrderId, shipment.trackingNumber);
        const cost = parseNpPrice(order?.total_price);
        if (Number.isFinite(cost) && cost > 0) carrierCost = cost;
      } catch (err) { logger.warn(`Could not read the carrier cost for shipment ${shipment._id}:`, err); }
    }

    // The carrier must confirm CANCELLED; netParcel can answer 200 with errors and the unchanged status.
    let carrierConfirmedCancel = false;
    if (shipment.netparcelOrderId) {
      let carrierStatus = '';
      let carrierErrors: string[] = [];
      try {
        const result: any = await netparcelService.cancelShipment(shipment.netparcelOrderId);
        carrierStatus = String(result?.shipment?.status || '').toUpperCase();
        carrierErrors = [result?.errorMessage, ...(result?.errorMessages || [])].filter((m) => typeof m === 'string' && m.trim());
      } catch (err) {
        logger.warn(`netParcel carrier cancellation failed for shipment ${shipment._id}:`, err);
      }
      carrierConfirmedCancel = carrierStatus === 'CANCELLED';
      if (!carrierConfirmedCancel) {
        return res.status(502).json({ success: false,
          message: 'The carrier could not cancel this shipment, so it has not been cancelled. Please try again or contact support.',
          ...(carrierErrors.length ? { carrierErrors: carrierErrors.slice(0, 5) } : {}) });
      }
    }

    const now = new Date();
    const decision = decideCancellation({
      now, createdAt: shipment.createdAt, status: shipment.status,
      paid: shipment.payment.status === 'completed' ? (shipment.payment.amount || 0) : 0,
      carrierCost,
      pickupStart: shipment.pickupDetails?.method === 'schedule_pickup'
        ? torontoInstant(shipment.pickupDetails.pickupDate, shipment.pickupDetails.readyHour, shipment.pickupDetails.readyMin) : null,
    });
    const refundAmount = decision.refundAmount;
    const refundNote = decision.note;

    shipment.status = 'cancelled';
    shipment.cancellation = {
      requestedAt: now,
      reason: reason || 'Customer requested cancellation',
      refundAmount,
      notes: refundNote,
      needsReview: decision.needsReview,
      ...(decision.ifCarrierRefunds !== null ? { ifCarrierRefunds: decision.ifCarrierRefunds } : {}),
      ...(decision.ifCarrierKeeps !== null ? { ifCarrierKeeps: decision.ifCarrierKeeps } : {}),
      ...(carrierCost !== null ? { carrierCost } : {}),
      fee: decision.fee,
    };

    await shipment.save();

    // Same day, and nothing left that could be used (no carrier order, or the carrier just voided it): refund now.
    let refundedNow = false;
    if (isAutoRefundableCancellation(shipment, decision, carrierConfirmedCancel)) {
      refundedNow = (await autoRefundCancelledShipment(shipment._id, refundAmount, carrierConfirmedCancel)) === 'refunded';
      if (!refundedNow) {
        try { await emailService.sendOpsAlert(`Automatic refund failed for ${shipment.shipmentNumber}`, [`Refund ${refundAmount.toFixed(2)} ${shipment.payment.currency} by hand with the Refund button in Admin.`]); }
        catch (error) { logger.warn('Refund alert email failed', error); }
      }
    }

    let contactEmail = shipment.guestEmail || '';
    if (shipment.userId) contactEmail = (await User.findById(shipment.userId).select('email'))?.email || contactEmail;
    if (contactEmail) {
      try { await emailService.sendCancellationConfirmation(contactEmail, shipment, refundAmount, shipment.payment.currency, decision.needsReview); }
      catch (error) { logger.warn('Cancellation email failed', error); }
    }

    res.json({ success: true, message: 'Shipment cancelled.', refundAmount, refundNote, refundNeedsReview: decision.needsReview, refundedNow });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/shipments/my ────────────────────────────────────────────────────
// Sorted server-side so ordering holds across pages. `sortBy` is either a legacy key (createdAt_desc ...) or
// netParcel's "order" / "date" with `sortDir` asc | desc. Order numbers are handed out in creation order, so
// "order" sorts on _id (creation order) and "date" on the booking date.
const HISTORY_SORTS: Record<string, Record<string, 1 | -1>> = {
  createdAt_desc: { createdAt: -1 },
  createdAt_asc: { createdAt: 1 },
  amount_desc: { 'payment.amount': -1, createdAt: -1 },
  amount_asc: { 'payment.amount': 1, createdAt: -1 },
};
const historySort = (sortBy: unknown, sortDir: unknown): Record<string, 1 | -1> => {
  const dir: 1 | -1 = sortDir === 'asc' ? 1 : -1;
  if (sortBy === 'order') return { _id: dir };
  if (sortBy === 'date') return { createdAt: dir, _id: dir };
  return HISTORY_SORTS[String(sortBy)] || HISTORY_SORTS.createdAt_desc;
};
const orderNumberOf = (value: unknown): number | null => {
  const n = parseInt(asString(value, 20).replace(/^PC-/i, ''), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

export const getMyShipments = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = new mongoose.Types.ObjectId((req as any).user.userId);
    const { status, excludeStatus, sortBy, sortDir, search, dateFrom, dateTo } = req.query;
    // Clamp paging: an uncapped `limit` lets one request pull every shipment in one go (netParcel's largest page is 100).
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 10, 1, 100);

    const query: any = { userId };
    const and: any[] = [];
    // `status` may be one value or a comma list. "exception" = paid but the carrier order could not be created.
    const statusText = asString(status, 200);
    if (statusText && statusText !== 'all') {
      const parts = statusText.split(',').map(p => p.trim()).filter(Boolean).slice(0, 12);
      const ors: any[] = [];
      const plain = parts.filter(p => p !== 'exception');
      if (plain.length) ors.push({ status: { $in: plain } });
      if (parts.includes('exception')) ors.push({ status: { $in: ['paid', 'label_pending'] }, labelFailure: { $in: ['rejected', 'uncertain'] } });
      if (ors.length) and.push(ors.length === 1 ? ors[0] : { $or: ors });
    } else if (typeof excludeStatus === 'string' && excludeStatus) query.status = { $ne: excludeStatus };
    // Free-text inputs are user input: accept plain strings only and escape them, so neither {"$ne": ""} nor a
    // catastrophic-backtracking pattern ever reaches Mongo. Each netParcel filter has its own parameter so they never cross-match.
    const rx = (value: unknown) => { const t = asString(value, 100); return t ? { $regex: escapeRegex(t), $options: 'i' } : null; };
    const searchRx = rx(search);
    if (searchRx) {
      and.push({ $or: [
        { shipmentNumber: searchRx }, { trackingNumber: searchRx },
        { 'shipper.city': searchRx }, { 'recipient.city': searchRx },
      ] });
    }
    const trackingRx = rx(req.query.tracking);
    if (trackingRx) query.trackingNumber = trackingRx;
    const referenceRx = rx(req.query.reference);
    if (referenceRx) and.push({ references: { $elemMatch: { referenceValue: referenceRx } } });
    const fromToRx = rx(req.query.shipFromTo);
    if (fromToRx) {
      and.push({ $or: ['shipper', 'recipient'].flatMap(side => ['name', 'company', 'city', 'postalCode'].map(f => ({ [`${side}.${f}`]: fromToRx }))) });
    }
    const carrierText = asString(req.query.carrier, 60);
    if (carrierText) {
      const first = carrierText.split(/\s+/)[0];
      and.push({ $or: [
        { 'selectedRate.carrierName': { $regex: `^${escapeRegex(carrierText)}`, $options: 'i' } },
        { 'selectedRate.carrierName': { $regex: `^${escapeRegex(first)}\\b`, $options: 'i' } },
        { 'selectedRate.serviceName': { $regex: escapeRegex(carrierText), $options: 'i' } },
      ] });
    }
    const serviceText = asString(req.query.service, 100);
    if (serviceText) query['selectedRate.serviceName'] = serviceText;
    // Order ID range: PC-1001 -> 1001.
    const orderFrom = orderNumberOf(req.query.orderFrom);
    const orderTo = orderNumberOf(req.query.orderTo);
    if (orderFrom !== null || orderTo !== null) {
      const num = { $convert: { input: { $substrCP: ['$shipmentNumber', 3, 20] }, to: 'int', onError: null, onNull: null } };
      const checks: any[] = [{ $ne: [num, null] }];
      if (orderFrom !== null) checks.push({ $gte: [num, orderFrom] });
      if (orderTo !== null) checks.push({ $lte: [num, orderTo] });
      and.push({ $expr: { $and: checks } });
    }
    if (and.length) query.$and = and;
    const validDate = (v: unknown) => { const d = new Date(String(v)); return Number.isNaN(d.getTime()) ? null : d; };
    const from = dateFrom ? validDate(dateFrom) : null;
    const to = dateTo ? validDate(dateTo) : null;
    if (from || to) {
      query.createdAt = {};
      if (from) query.createdAt.$gte = from;
      if (to) { to.setHours(23, 59, 59, 999); query.createdAt.$lte = to; }
    }

    const shipments: any[] = await Shipment.find(query)
      .select('-labelBase64')
      .sort(historySort(sortBy, sortDir))
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    // Billed weight / charge exist only once the carrier's invoice was matched and the extra amount was charged.
    // Otherwise nothing is added and the list shows the quoted value once.
    if (shipments.length) {
      const adjustments: any[] = await Adjustment.find({ shipmentId: { $in: shipments.map(s => s._id) }, status: 'succeeded' }).sort({ createdAt: 1 }).lean();
      const byShipment = new Map<string, any[]>();
      for (const a of adjustments) { const k = String(a.shipmentId); byShipment.set(k, [...(byShipment.get(k) || []), a]); }
      for (const s of shipments) {
        const rows = byShipment.get(String(s._id));
        if (!rows?.length) continue;
        const extra = rows.reduce((t, a) => t + (typeof a.amount === 'number' ? a.amount : 0), 0);
        s.billed = {
          weight: rows[rows.length - 1].carrierWeight || undefined,
          charge: Math.round(((s.payment?.amount || 0) + extra) * 100) / 100,
          currency: s.payment?.currency,
        };
      }
    }

    const total = await Shipment.countDocuments(query);

    const services = (await Shipment.distinct('selectedRate.serviceName', { userId })).filter((x: unknown) => typeof x === 'string' && x).sort();

    res.json({
      success: true,
      shipments,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      filterOptions: { services },
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/shipments/:id ───────────────────────────────────────────────────
// One shipment of the signed-in customer, for the History & Tracking detail page. The query itself carries the
// owner (userId), so another customer's shipment answers 404 exactly like a missing one. Label and customs PDFs
// are never part of this response (they have their own gated endpoints), and nor are internal notes or carrier cost.
export const getMyShipment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const userId = (req as any).user?.userId;
    if (!userId) throw requestError(401, 'Authentication required.');
    if (!/^[a-f\d]{24}$/i.test(id)) throw requestError(400, 'Invalid shipment ID.');

    const shipment: any = await Shipment.findOne({ _id: id, userId: new mongoose.Types.ObjectId(userId) })
      .select('-labelBase64 -documents -allRates -adminNotes -manualPriceOverride -weightAdjustmentAgreement -labelFailureMessage -customsReview '
        + '-payment.stripeIntentId -payment.paypalOrderId -payment.transactionId -payment.refundId -guestEmail -guestPhone')
      .lean();
    if (!shipment) throw requestError(404, 'Shipment not found.');

    // Status and time only: `note` holds internal text (e.g. "Provider payment verified", admin notes).
    shipment.statusHistory = (shipment.statusHistory || []).map((e: any) => ({ status: e.status, timestamp: e.timestamp }));
    if (shipment.cancellation) {
      const c = shipment.cancellation;
      shipment.cancellation = { requestedAt: c.requestedAt, reason: c.reason, refundAmount: c.refundAmount, processedAt: c.processedAt, needsReview: c.needsReview };
    }

    const adjustments: any[] = await Adjustment.find({ shipmentId: shipment._id, status: 'succeeded' }).sort({ createdAt: 1 }).lean();
    if (adjustments.length) {
      const extra = adjustments.reduce((t, a) => t + (typeof a.amount === 'number' ? a.amount : 0), 0);
      shipment.billed = {
        weight: adjustments[adjustments.length - 1].carrierWeight || undefined,
        charge: Math.round(((shipment.payment?.amount || 0) + extra) * 100) / 100,
        currency: shipment.payment?.currency,
      };
    }

    res.json({ success: true, shipment });
  } catch (error) {
    next(error);
  }
};
