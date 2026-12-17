// Validation and CSV parsing for the account area's saved addresses, products and packages (the netParcel
// Address Book / Products / Packages pages). Nothing from a request body reaches the database except through here:
// every field is whitelisted, cast to the right type, trimmed and length-limited.
import subdivisions from '../data/subdivisions.json';
import { isSingleEmail } from './sanitize';

export const MAX_SAVED_ADDRESSES = 1000;
export const MAX_SAVED_PRODUCTS = 1000;
export const MAX_SAVED_PACKAGES = 200;
export const MAX_CSV_ROWS = 500;
export const MAX_CSV_CHARS = 400_000;

type Result<T> = { value: T; error?: undefined } | { value?: undefined; error: string };

const COUNTRY_CODES = new Set<string>(subdivisions.map((c) => c.code));

/** A plain trimmed string, length-limited. Anything that is not a string (objects, arrays) becomes ''. */
const str = (v: unknown, max: number): string => {
  if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
};

const bool = (v: unknown): boolean => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return ['yes', 'y', 'true', '1', 'x'].includes(v.trim().toLowerCase());
  return v === 1;
};

/** Strict positive finite number from a number or numeric string, else NaN. */
const num = (v: unknown): number => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^\s*\d*\.?\d+\s*$/.test(v)) return parseFloat(v);
  return NaN;
};

/** Mirrors frontend/src/lib/hs-code.ts: ####.##, ####.##.##, ####.##.#### or ####.##.##.## */
export function normalizeHsCode(value: unknown): string | null {
  const raw = String(value ?? '').trim();
  if (/^\d{4}\.\d{2}(\.\d{2}(\.\d{2})?|\.\d{4})?$/.test(raw)) return raw;
  if (!/^[\d\s.\-]+$/.test(raw)) return null;
  const d = raw.replace(/\D/g, '');
  if (d.length === 6) return `${d.slice(0, 4)}.${d.slice(4)}`;
  if (d.length === 8 || d.length === 10) return `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6)}`;
  return null;
}

/** Country as a 2-letter code. Accepts the code or the English name; null when unknown. */
export function toCountryCode(value: unknown): string | null {
  const raw = str(value, 80);
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (upper.length === 2 && COUNTRY_CODES.has(upper)) return upper;
  const hit = subdivisions.find((c) => c.name.toLowerCase() === raw.toLowerCase());
  return hit ? hit.code : null;
}

/** Province: for CA/US the 2-letter code (accepting the full name too), anywhere else free text. */
function toProvince(country: string, value: unknown): string {
  const raw = str(value, 60);
  if (!raw || (country !== 'CA' && country !== 'US')) return raw;
  const entry = subdivisions.find((c) => c.code === country);
  const lower = raw.toLowerCase();
  const hit = entry?.states.find((s) => (s.state_code || '').toLowerCase() === lower || s.name.toLowerCase() === lower);
  return hit ? hit.state_code : '';
}

const POSTAL: Record<string, RegExp> = {
  CA: /^[A-Za-z]\d[A-Za-z][ -]?\d[A-Za-z]\d$/,
  US: /^\d{5}(-\d{4})?$/,
};

// ── Addresses ────────────────────────────────────────────────────────────────
export interface CleanAddress {
  name: string; company: string; street: string; street2: string; city: string; province: string;
  postalCode: string; country: string; phone: string; email: string;
  residential: boolean; isDefaultFrom: boolean; isDefaultTo: boolean;
}

export function cleanAddress(input: any): Result<CleanAddress> {
  const b = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const country = toCountryCode(b.country ?? 'CA');
  if (!country) return { error: 'Please choose a valid country.' };

  const name = str(b.name, 100);
  const company = str(b.company, 100);
  const street = str(b.street, 120);
  const city = str(b.city, 80);
  let postalCode = str(b.postalCode, 20);
  const phone = str(b.phone, 30);
  const email = str(b.email, 254).toLowerCase();

  // Same required fields as netParcel's Add New Contact: Address Line 1, City, Country, Company, Contact Name and
  // Phone. Email, Province / State and Zip / Postal code are optional.
  if (!street) return { error: 'Address line 1 is required.' };
  if (!city) return { error: 'City is required.' };
  if (!company) return { error: 'Company is required.' };
  if (!name) return { error: 'Contact name is required.' };
  if (!phone) return { error: 'Phone is required.' };

  if (postalCode) {
    const rule = POSTAL[country];
    if (rule) {
      if (!rule.test(postalCode)) {
        return { error: country === 'CA' ? 'Enter a valid Canadian postal code, e.g. M5V 2T6.' : 'Enter a valid US ZIP code, e.g. 90210 or 90210-1234.' };
      }
      if (country === 'CA') postalCode = postalCode.toUpperCase().replace(/[ -]/g, '').replace(/^(.{3})(.{3})$/, '$1 $2');
    } else if (!/^[A-Za-z0-9][A-Za-z0-9 -]{1,18}$/.test(postalCode)) {
      return { error: 'Enter a valid zip / postal code.' };
    }
  }

  const provinceRaw = str(b.province, 60);
  const province = toProvince(country, provinceRaw);
  if (provinceRaw && !province) return { error: 'Choose a valid state / province for the selected country.' };

  if (!/^[0-9+()\-.\s]+$/.test(phone) || phone.replace(/\D/g, '').length < 7) {
    return { error: 'Enter a valid phone number (digits, spaces, + ( ) - only; at least 7 digits).' };
  }
  if (email && !isSingleEmail(email)) return { error: 'Enter a valid email address.' };

  return {
    value: {
      name, company, street, street2: str(b.street2, 120), city, province, postalCode, country,
      phone, email, residential: bool(b.residential), isDefaultFrom: bool(b.isDefaultFrom), isDefaultTo: bool(b.isDefaultTo),
    },
  };
}

// ── Products ─────────────────────────────────────────────────────────────────
export interface CleanProduct {
  productName: string; productCode: string; description: string; harmonizedCode: string; unitPrice: number; originCountry: string;
}

export function cleanProduct(input: any): Result<CleanProduct> {
  const b = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const productName = str(b.productName, 100);
  const productCode = str(b.productCode, 50);
  const description = str(b.description, 200);
  if (!productName) return { error: 'Product name is required.' };
  if (!description) return { error: 'Description is required.' };
  if (!str(b.harmonizedCode, 30)) return { error: 'Harmonized HS code is required.' };
  const harmonizedCode = normalizeHsCode(b.harmonizedCode);
  if (!harmonizedCode) return { error: 'Harmonized HS code must be 6, 8 or 10 digits, e.g. 4901.99 or 4901.99.0000.' };
  if (!productCode) return { error: 'Product code is required.' };
  const price = b.unitPrice === '' || b.unitPrice === undefined || b.unitPrice === null ? NaN : num(b.unitPrice);
  if (!Number.isFinite(price) || price < 0) return { error: 'Unit price must be a number of 0 or more.' };
  if (price > 1_000_000) return { error: 'Unit price is too large.' };
  const originCountry = toCountryCode(b.originCountry ?? 'CA');
  if (!originCountry) return { error: 'Please choose a valid origin country.' };
  return { value: { productName, productCode, description, harmonizedCode, unitPrice: Math.round(price * 100) / 100, originCountry } };
}

// ── Packages ─────────────────────────────────────────────────────────────────
export interface CleanPackage {
  name: string; description: string; length: number; width: number; height: number; weight: number; specialHandling: boolean;
}

export function cleanPackage(input: any): Result<CleanPackage> {
  const b = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const name = str(b.name, 60);
  const description = str(b.description, 120);
  if (!name) return { error: 'Package name is required.' };
  if (!description) return { error: 'Description is required.' };
  const dims: Record<string, number> = {};
  for (const [key, label, max] of [['length', 'Length', 1000], ['width', 'Width', 1000], ['height', 'Height', 1000], ['weight', 'Weight', 2000]] as const) {
    const n = num(b[key]);
    if (!Number.isFinite(n) || n <= 0) return { error: `${label} must be a number greater than 0.` };
    if (n > max) return { error: `${label} is too large.` };
    dims[key] = Math.round(n * 100) / 100;
    if (dims[key] <= 0) return { error: `${label} must be a number greater than 0.` };
  }
  return { value: { name, description, length: dims.length, width: dims.width, height: dims.height, weight: dims.weight, specialHandling: bool(b.specialHandling) } };
}

// ── CSV ──────────────────────────────────────────────────────────────────────
/** RFC 4180 parser: quoted fields, doubled quotes, CRLF/LF, BOM. Returns rows of raw cells (blank lines included). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false;
      } else cell += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      rows.push(row); row = [];
    } else cell += c;
  }
  if (inQuotes) throw new Error('The CSV has an unclosed quote.');
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, '');

export const ADDRESS_CSV_COLUMNS: Array<{ header: string; key: string; aliases: string[] }> = [
  { header: 'Company', key: 'company', aliases: ['company', 'companyname', 'companyperson'] },
  { header: 'Contact Name', key: 'name', aliases: ['contactname', 'name', 'fullname', 'contact'] },
  { header: 'Email', key: 'email', aliases: ['email', 'emailaddress'] },
  { header: 'Phone', key: 'phone', aliases: ['phone', 'phonenumber', 'telephone'] },
  { header: 'Address Line 1', key: 'street', aliases: ['addressline1', 'address1', 'address', 'street'] },
  { header: 'Address Line 2', key: 'street2', aliases: ['addressline2', 'address2', 'street2'] },
  { header: 'City', key: 'city', aliases: ['city'] },
  { header: 'Province', key: 'province', aliases: ['province', 'state', 'stateprovince', 'provincestate'] },
  { header: 'Postal Code', key: 'postalCode', aliases: ['postalcode', 'zip', 'zippostalcode', 'postcode'] },
  { header: 'Country', key: 'country', aliases: ['country', 'countrycode'] },
  { header: 'Residential', key: 'residential', aliases: ['residential'] },
  { header: 'Default From', key: 'isDefaultFrom', aliases: ['defaultfrom'] },
  { header: 'Default To', key: 'isDefaultTo', aliases: ['defaultto'] },
];

export const PRODUCT_CSV_COLUMNS: Array<{ header: string; key: string; aliases: string[] }> = [
  { header: 'Product Name', key: 'productName', aliases: ['productname', 'name'] },
  { header: 'Product Code', key: 'productCode', aliases: ['productcode', 'code', 'sku'] },
  { header: 'Description', key: 'description', aliases: ['description', 'productdescription'] },
  { header: 'Harmonized HS Code', key: 'harmonizedCode', aliases: ['harmonizedhscode', 'harmonizedcode', 'hscode', 'hs'] },
  { header: 'Unit Price', key: 'unitPrice', aliases: ['unitprice', 'price'] },
  { header: 'Origin Country', key: 'originCountry', aliases: ['origincountry', 'country', 'countryoforigin'] },
];

/**
 * Parses a CSV into validated rows. Every problem is reported with its spreadsheet row number (header = row 1).
 * Nothing is accepted unless the whole file is valid, so an import never half-applies.
 */
export function importCsv<T>(
  csv: unknown,
  columns: typeof ADDRESS_CSV_COLUMNS,
  clean: (row: any) => Result<T>,
  requiredKeys: string[] = [],
): { rows: T[]; errors: string[] } {
  if (typeof csv !== 'string' || !csv.trim()) return { rows: [], errors: ['The file is empty.'] };
  if (csv.length > MAX_CSV_CHARS) return { rows: [], errors: ['The file is too large. Keep it under 400 KB.'] };
  let table: string[][];
  try { table = parseCsv(csv); } catch (e: any) { return { rows: [], errors: [e.message] }; }
  if (table.length < 2) return { rows: [], errors: ['The file has no data rows below the header row.'] };
  if (table.length - 1 > MAX_CSV_ROWS) return { rows: [], errors: [`The file has ${table.length - 1} rows. The limit is ${MAX_CSV_ROWS} per upload.`] };

  const headers = table[0].map(norm);
  const index: Record<string, number> = {};
  for (const col of columns) {
    const i = headers.findIndex((h) => col.aliases.includes(h));
    if (i >= 0) index[col.key] = i;
  }
  const missing = columns.filter((c) => requiredKeys.includes(c.key) && index[c.key] === undefined).map((c) => c.header);
  if (missing.length) return { rows: [], errors: [`The header row is missing these columns: ${missing.join(', ')}. Download the template and use its header row.`] };
  const rows: T[] = [];
  const errors: string[] = [];
  for (let r = 1; r < table.length; r++) {
    if (!table[r].some((x) => x.trim() !== '')) continue; // blank line: skipped, but row numbers still count it
    const raw: Record<string, string> = {};
    for (const col of columns) raw[col.key] = index[col.key] !== undefined ? (table[r][index[col.key]] ?? '') : '';
    const res = clean(raw);
    if (res.error) {
      if (errors.length < 25) errors.push(`Row ${r + 1}: ${res.error}`);
      else if (errors.length === 25) errors.push('More rows have errors. Fix the ones above and upload again.');
    } else rows.push(res.value as T);
  }
  if (errors.length) return { rows: [], errors };
  if (!rows.length) return { rows: [], errors: ['The file has no data rows below the header row.'] };
  return { rows, errors: [] };
}
