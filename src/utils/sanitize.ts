// Small input helpers shared by controllers.

/** Return the value only if it is a plain string, so `{ "$ne": "" }` style objects never reach a Mongo query. */
export const asString = (value: unknown, maxLength = 254): string =>
  typeof value === 'string' ? value.trim().slice(0, maxLength) : '';

/** Escape a user-supplied string for use inside a Mongo `$regex`. */
export const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** HTML-escape a value before placing it inside an e-mail template. */
const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value: string): string => String(value).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/** A single mailbox only: no commas, semicolons, angle brackets, quotes or whitespace. */
export const SINGLE_EMAIL_REGEX = /^[^\s@,;<>"'()[\]\\]+@[^\s@,;<>"'()[\]\\]+\.[^\s@,;<>"'()[\]\\]+$/;
export const isSingleEmail = (value: string): boolean => value.length <= 254 && SINGLE_EMAIL_REGEX.test(value);

/** Clamp a pagination value from the query string. */
export const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
  const n = parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
};
