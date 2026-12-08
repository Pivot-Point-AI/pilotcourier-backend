import crypto from 'crypto';

// Time-based one-time passwords (RFC 6238, SHA-1, 6 digits, 30 s) for authenticator apps such as
// Google Authenticator, Microsoft Authenticator and 1Password. No third-party library: the maths is short and the
// RFC test vectors are in the tests.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_STEP_SECONDS = 30;

export const base32Encode = (buf: Buffer): string => {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
};

export const base32Decode = (text: string): Buffer => {
  const clean = text.replace(/=+$/g, '').replace(/\s+/g, '').toUpperCase();
  let bits = 0, value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 text');
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(bytes);
};

export const generateTotpSecret = (): string => base32Encode(crypto.randomBytes(20));

export const totpStep = (atMs: number = Date.now()): number => Math.floor(atMs / 1000 / TOTP_STEP_SECONDS);

export const totpCode = (secret: string, step: number, digits = 6): string => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
};

/**
 * Check a code against the current step and one step either side (clock drift). Returns the matching step or null.
 * Callers keep the last accepted step so the same code cannot be used twice.
 */
export const verifyTotp = (secret: string, code: string, atMs: number = Date.now()): number | null => {
  const given = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(given)) return null;
  const now = totpStep(atMs);
  let matched: number | null = null;
  for (const step of [now - 1, now, now + 1]) {
    const expected = totpCode(secret, step);
    // Compare every candidate in constant time and keep going, so timing does not reveal which one matched.
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given)) && matched === null) matched = step;
  }
  return matched;
};

export const otpauthUrl = (account: string, secret: string, issuer = 'Pilot Courier Admin'): string =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${TOTP_STEP_SECONDS}`;

// ── Secret storage ─────────────────────────────────────────────────────────────
// The secret is stored encrypted (AES-256-GCM, key derived from JWT_SECRET), so a copy of the database alone
// cannot be used to generate codes.
const key = (): Buffer => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not set');
  return Buffer.from(crypto.hkdfSync('sha256', secret, 'pilot-courier-totp', 'totp-secret-encryption', 32));
};

export const encryptSecret = (plain: string): string => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
};

export const decryptSecret = (stored: string): string => {
  const [iv, tag, enc] = stored.split('.').map(p => Buffer.from(p, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
};
