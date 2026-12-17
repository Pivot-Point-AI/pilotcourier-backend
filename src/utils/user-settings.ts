// Per-user "System Settings" (the netParcel Settings page). Nothing is stored until the person saves the page,
// so existing accounts behave exactly as before: `configured` is false and the app ignores these values.

export interface UserSettings {
  language: 'en' | 'fr';
  showSteps: boolean;
  defaultPage: 'quote' | 'booking';
  notifyRecipient: boolean;
  unit: 'metric' | 'imperial';
  labelSize: '4x6' | 'letter';
  shopifyDutiesTaxes: boolean;
  addressValidation: boolean;
  showRetailPrices: boolean;
  skipPayment: boolean;
}

// What the Settings page shows for a person who has never saved it (the same defaults netParcel shows).
export const DEFAULT_SETTINGS: UserSettings = {
  language: 'en',
  showSteps: true,
  defaultPage: 'quote',
  notifyRecipient: true,
  unit: 'metric',
  labelSize: '4x6',
  shopifyDutiesTaxes: false,
  addressValidation: true,
  showRetailPrices: false,
  skipPayment: false,
};

const ENUMS: Record<string, readonly string[]> = {
  language: ['en', 'fr'],
  defaultPage: ['quote', 'booking'],
  unit: ['metric', 'imperial'],
  labelSize: ['4x6', 'letter'],
};
const BOOLEANS = ['showSteps', 'notifyRecipient', 'shopifyDutiesTaxes', 'addressValidation', 'showRetailPrices', 'skipPayment'] as const;

/** Keeps only known keys with valid values. Returns null when something is present but invalid. */
export function parseSettingsInput(body: any): Partial<UserSettings> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const out: Record<string, any> = {};
  for (const [key, allowed] of Object.entries(ENUMS)) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'string' || !allowed.includes(body[key])) return null;
    out[key] = body[key];
  }
  for (const key of BOOLEANS) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') return null;
    out[key] = body[key];
  }
  return out as Partial<UserSettings>;
}

/** The settings as the app uses them: saved values over the defaults, plus whether the person ever saved. */
export function serializeSettings(user: { settings?: any; settingsSavedAt?: Date }) {
  const saved = (user.settings && typeof user.settings.toObject === 'function' ? user.settings.toObject() : user.settings) || {};
  const merged: Record<string, any> = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (saved[key] !== undefined && saved[key] !== null) merged[key] = saved[key];
  }
  return { ...(merged as UserSettings), configured: !!user.settingsSavedAt };
}
