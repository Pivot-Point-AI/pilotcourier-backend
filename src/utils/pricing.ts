/**
 * Customer shipping charge = NetParcel rate + markup,
 * where markup = MAX(minimum markup, NetParcel rate x percent).
 * Defaults: 20% markup, with a minimum markup (in the rate's own currency) of
 *   - $10 when both ends are in Canada or the USA (domestic and USA shipments),
 *   - $15 for every other shipment (international).
 * Override with SHIPPING_MARKUP_PERCENT, SHIPPING_MIN_MARKUP (international)
 * and SHIPPING_MIN_MARKUP_DOMESTIC (domestic and USA).
 * The charge is therefore never below the NetParcel rate.
 */
const readNumber = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

const isCanadaOrUsa = (country: unknown): boolean => ['CA', 'US'].includes(String(country ?? '').trim().toUpperCase());

/** True when both ends are in Canada or the USA: these shipments get the lower minimum markup. */
export const hasLowerMinimumMarkup = (originCountry: unknown, destinationCountry: unknown): boolean =>
  isCanadaOrUsa(originCountry) && isCanadaOrUsa(destinationCountry);

export const shippingCharge = (netParcelRate: number, lowerMinimum = false): number => {
  const percent = readNumber('SHIPPING_MARKUP_PERCENT', 20) / 100;
  const minimumMarkup = lowerMinimum
    ? readNumber('SHIPPING_MIN_MARKUP_DOMESTIC', 10)
    : readNumber('SHIPPING_MIN_MARKUP', 15);
  const markup = Math.max(minimumMarkup, netParcelRate * percent);
  // Round to cents once, after adding the markup to the rate.
  return Math.round((netParcelRate + markup) * 100) / 100;
};
