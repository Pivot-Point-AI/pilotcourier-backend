/**
 * Customer shipping charge = NetParcel rate + markup,
 * where markup = MAX(minimum markup, NetParcel rate x percent).
 * Defaults: 20% markup, never less than 15 (in the rate's own currency).
 * Override with SHIPPING_MARKUP_PERCENT and SHIPPING_MIN_MARKUP.
 * The charge is therefore never below the NetParcel rate.
 */
const readNumber = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

export const shippingCharge = (netParcelRate: number): number => {
  const percent = readNumber('SHIPPING_MARKUP_PERCENT', 20) / 100;
  const minimumMarkup = readNumber('SHIPPING_MIN_MARKUP', 15);
  const markup = Math.max(minimumMarkup, netParcelRate * percent);
  // Round to cents once, after adding the markup to the rate.
  return Math.round((netParcelRate + markup) * 100) / 100;
};
