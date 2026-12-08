import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { jwtSecret } from '../config/env';
import User from '../models/User';
import { asString } from '../utils/sanitize';
import { adminTwoFactorRequired } from '../middleware/auth.middleware';
import { decryptSecret, encryptSecret, generateTotpSecret, otpauthUrl, verifyTotp } from '../utils/totp';

// Sign-in for the admin site (admin.pilotcourier.com): password, then (when switched on) a code from an
// authenticator app. Admin tokens last hours, not days, and the steps in between use short-lived tokens that
// cannot be used as a login (see middleware/auth.middleware.ts).

export const ADMIN_PASSWORD_MIN = 12;
const GENERIC_FAIL = 'Invalid email or password.';

const sign = (payload: object, expiresIn: string | number): string =>
  jwt.sign(payload, jwtSecret(), { expiresIn, algorithm: 'HS256' } as any);

const issueAdminToken = (userId: string, mfa: boolean): string =>
  sign({ userId, role: 'admin', mfa }, process.env.ADMIN_JWT_EXPIRES_IN || '8h');

const readPurposeToken = (token: unknown, purpose: string): string | null => {
  if (typeof token !== 'string' || !token) return null;
  try {
    const decoded = jwt.verify(token, jwtSecret(), { algorithms: ['HS256'] }) as any;
    return decoded.purpose === purpose && decoded.userId ? String(decoded.userId) : null;
  } catch {
    return null;
  }
};

const publicUser = (u: any) => ({ id: u._id, firstName: u.firstName, lastName: u.lastName, email: u.email, role: u.role, totpEnabled: !!u.totpEnabled });

/** Who is calling: a full admin token, or the setup token handed out when 2FA is required but not yet set up. */
const adminIdFromBearer = (req: Request, allowSetupToken: boolean): string | null => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.split(' ')[1];
  try {
    const decoded = jwt.verify(token, jwtSecret(), { algorithms: ['HS256'] }) as any;
    if (!decoded.purpose && decoded.role === 'admin' && decoded.userId) return String(decoded.userId);
    if (allowSetupToken && decoded.purpose === 'mfa-setup' && decoded.userId) return String(decoded.userId);
  } catch { /* fall through */ }
  return null;
};

const markStepUsed = async (userId: string, step: number): Promise<boolean> => {
  const r = await User.updateOne({ _id: userId, $or: [{ lastTotpStep: { $lt: step } }, { lastTotpStep: { $exists: false } }] }, { $set: { lastTotpStep: step } });
  return r.modifiedCount === 1;
};

export const adminLogin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const email = asString(req.body?.email).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password.slice(0, 128) : '';
    if (!email || !password) return res.status(400).json({ success: false, message: 'Email and password are required.' });

    const user: any = await User.findOne({ email }).select('+password');
    const passwordOk = !!user && (await user.comparePassword(password));
    // A customer account gets the same answer as a wrong password, so this door does not reveal who is an admin.
    if (!user || !passwordOk || user.role !== 'admin') return res.status(401).json({ success: false, message: GENERIC_FAIL });
    if (!user.isActive) return res.status(403).json({ success: false, message: 'This account has been deactivated.' });

    const id = String(user._id);
    if (user.totpEnabled) {
      return res.json({ success: true, requires2fa: true, challengeToken: sign({ userId: id, purpose: '2fa' }, '5m') });
    }
    if (adminTwoFactorRequired()) {
      return res.json({ success: true, needsSetup: true, setupToken: sign({ userId: id, purpose: 'mfa-setup' }, '15m') });
    }
    res.json({ success: true, token: issueAdminToken(id, false), user: publicUser(user) });
  } catch (error) { next(error); }
};

export const adminVerifyCode = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = readPurposeToken(req.body?.challengeToken, '2fa');
    if (!userId) return res.status(401).json({ success: false, code: 'CHALLENGE_EXPIRED', message: 'Sign in again.' });
    const user: any = await User.findById(userId).select('+totpSecret');
    if (!user || user.role !== 'admin' || !user.isActive || !user.totpEnabled || !user.totpSecret) {
      return res.status(401).json({ success: false, code: 'CHALLENGE_EXPIRED', message: 'Sign in again.' });
    }
    const step = verifyTotp(decryptSecret(user.totpSecret), asString(req.body?.code, 12));
    if (step === null) return res.status(401).json({ success: false, message: 'That code is not right.' });
    // A code works once: the same code cannot be replayed by someone who watched it being typed.
    if (!(await markStepUsed(userId, step))) return res.status(401).json({ success: false, message: 'That code was already used. Wait for the next one.' });
    res.json({ success: true, token: issueAdminToken(userId, true), user: publicUser(user) });
  } catch (error) { next(error); }
};

export const adminSetupStart = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = adminIdFromBearer(req, true);
    if (!userId) return res.status(401).json({ success: false, message: 'Sign in again.' });
    const user: any = await User.findById(userId);
    if (!user || user.role !== 'admin' || !user.isActive) return res.status(403).json({ success: false, message: 'Admin access required.' });
    if (user.totpEnabled) return res.status(409).json({ success: false, message: 'An authenticator is already set up for this account.' });

    const secret = generateTotpSecret();
    await User.updateOne({ _id: userId }, { $set: { totpSecret: encryptSecret(secret), totpEnabled: false }, $unset: { lastTotpStep: '' } });
    res.json({ success: true, secret, otpauthUrl: otpauthUrl(user.email, secret) });
  } catch (error) { next(error); }
};

export const adminSetupConfirm = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = adminIdFromBearer(req, true);
    if (!userId) return res.status(401).json({ success: false, message: 'Sign in again.' });
    const user: any = await User.findById(userId).select('+totpSecret');
    if (!user || user.role !== 'admin' || !user.isActive) return res.status(403).json({ success: false, message: 'Admin access required.' });
    if (user.totpEnabled) return res.status(409).json({ success: false, message: 'An authenticator is already set up for this account.' });
    if (!user.totpSecret) return res.status(400).json({ success: false, message: 'Start the setup first.' });

    const step = verifyTotp(decryptSecret(user.totpSecret), asString(req.body?.code, 12));
    if (step === null) return res.status(401).json({ success: false, message: 'That code is not right. Check the time on your phone and try the next code.' });
    await User.updateOne({ _id: userId }, { $set: { totpEnabled: true, lastTotpStep: step } });
    user.totpEnabled = true;
    res.json({ success: true, token: issueAdminToken(userId, true), user: publicUser(user) });
  } catch (error) { next(error); }
};

/** Used by the admin site after sign-in. The account is read fresh, so a stale token cannot show stale rights. */
export const adminMe = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user: any = await User.findById((req as any).user.userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    res.json({ success: true, user: publicUser(user), twoFactorRequired: adminTwoFactorRequired() });
  } catch (error) { next(error); }
};

export const adminChangePassword = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const current = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword.slice(0, 128) : '';
    const next_ = typeof req.body?.newPassword === 'string' ? req.body.newPassword.slice(0, 128) : '';
    if (next_.length < ADMIN_PASSWORD_MIN) return res.status(400).json({ success: false, message: `The new password must be at least ${ADMIN_PASSWORD_MIN} characters.` });
    if (!/[a-z]/i.test(next_) || !/\d/.test(next_)) return res.status(400).json({ success: false, message: 'Use letters and at least one number.' });
    const user: any = await User.findById((req as any).user.userId).select('+password');
    if (!user || !(await user.comparePassword(current))) return res.status(401).json({ success: false, message: 'The current password is not right.' });
    if (current === next_) return res.status(400).json({ success: false, message: 'The new password must be different.' });
    user.password = next_;
    await user.save();
    res.json({ success: true, message: 'Password changed.' });
  } catch (error) { next(error); }
};
