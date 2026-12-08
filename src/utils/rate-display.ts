interface DisplayRate {
  currency: string;
  totalCharge: number;
  // null when the carrier gave no transit time. Such a rate is never "fastest".
  transitDays: number | null;
}

// Amounts can only be compared within the same currency without an FX quote.
export function tagRates<T extends DisplayRate>(rates: T[]) {
  const knownDays = rates.map(rate => rate.transitDays).filter((d): d is number => d !== null);
  const fastestDays = knownDays.length ? Math.min(...knownDays) : null;
  const currencies = [...new Set(rates.map(rate => rate.currency))].sort();
  return currencies.flatMap(currency => {
    const group = rates.filter(rate => rate.currency === currency)
      .sort((a, b) => a.totalCharge - b.totalCharge);
    return group.map((rate, index) => ({
      ...rate,
      isCheapest: index === 0,
      isFastest: rate.transitDays !== null && rate.transitDays === fastestDays,
      // Best Value is the cheapest service in its currency (client rule), the same service as isCheapest.
      isBestValue: index === 0,
    }));
  });
}

/** True when a YYYY-MM-DD day is a Sunday. Pilot Courier never shows a Sunday delivery date (business days only). */
export function isSundayDate(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const t = Date.parse(`${day}T12:00:00Z`);
  return !Number.isNaN(t) && new Date(t).getUTCDay() === 0;
}

// A carrier delivery day is a calendar date, not an instant to convert to UTC.
export function normalizeDeliveryDate(value: string): string {
  if (!value) return '';
  const iso = value.match(/^(\d{4}-\d{2}-\d{2})(?:$|[T ])/);
  if (iso) return iso[1];
  const named = value.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})(?:$|\s)/);
  if (named) {
    const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const month = months.indexOf(named[2].slice(0, 3).toLowerCase());
    const day = Number(named[1]);
    const date = new Date(Date.UTC(Number(named[3]), month, day));
    if (month >= 0 && date.getUTCMonth() === month && date.getUTCDate() === day) {
      return date.toISOString().slice(0, 10);
    }
  }
  return value;
}
