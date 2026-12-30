import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { jwtSecret } from '../config/env';
import User from '../models/User';
import AdminAudit from '../models/AdminAudit';
import logger from '../utils/logger';

interface JwtPayload {
  userId: string;
  role: string;
  mfa?: boolean;
  purpose?: string;
  iat: number;
  exp: number;
}

// Short-lived tokens used inside the admin sign-in steps (a code to type, or an authenticator to set up) carry a
// `purpose`. They are never accepted as a login: only a full token has no purpose.
const decode = (token: string): JwtPayload | null => {
  try {
    const decoded = jwt.verify(token, jwtSecret(), { algorithms: ['HS256'] }) as JwtPayload;
    return decoded.purpose ? null : decoded;
  } catch {
    return null;
  }
};

export const authenticate = (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'Authentication required.' });
  }

  const decoded = decode(authHeader.split(' ')[1]);
  if (!decoded) return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
  (req as any).user = decoded;
  next();
};

export const optionalAuth = (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    const decoded = decode(authHeader.split(' ')[1]);
    if (decoded) (req as any).user = decoded;
  }
  next();
};

/** When true, an admin token is only accepted if the admin also passed the authenticator code. */
export const adminTwoFactorRequired = (): boolean => process.env.ADMIN_REQUIRE_2FA === 'true';

/**
 * Admin routes. The token says "admin", but a token can be days old, so the account is looked up on every call:
 * a demoted or deactivated admin is locked out at once, not when the token expires.
 */
export const requireAdmin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const token = (req as any).user;
    if (!token || token.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Admin access required.' });
    }
    if (adminTwoFactorRequired() && token.mfa !== true) {
      return res.status(403).json({ success: false, code: 'MFA_REQUIRED', message: 'Sign in again with your authenticator code.' });
    }
    const account: any = await User.findById(token.userId).select('role isActive').lean();
    if (!account || account.role !== 'admin' || account.isActive === false) {
      return res.status(403).json({ success: false, message: 'Admin access required.' });
    }
    next();
  } catch (error) {
    next(error);
  }
};

/** Only the account named in STRIPE_KEY_OWNER_EMAIL may change the Stripe key. Not set = nobody can. */
export const isStripeKeyOwner = async (userId: string): Promise<boolean> => {
  const owner = String(process.env.STRIPE_KEY_OWNER_EMAIL || '').trim().toLowerCase();
  if (!owner) return false;
  const account: any = await User.findById(userId).select('email').lean();
  return String(account?.email || '').trim().toLowerCase() === owner;
};

/** Use after requireAdmin. */
export const requireStripeKeyOwner = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (await isStripeKeyOwner((req as any).user.userId)) return next();
    res.status(403).json({ success: false, message: 'Only the owner can change the Stripe key.' });
  } catch (error) {
    next(error);
  }
};

const ID_IN_PATH = /\/([a-f\d]{24})(?=\/|$)/i;

/**
 * Records every change an admin makes, and every refused attempt on an admin route. It runs when the response is
 * finished, so it sees the real outcome. A failure to write the record never breaks the request.
 */
const makeAudit = (includeDenied: boolean) => (req: Request, res: Response, next: NextFunction) => {
  res.on('finish', () => {
    const user = (req as any).user;
    const isAdminActor = user?.role === 'admin';
    const denied = includeDenied && (res.statusCode === 401 || res.statusCode === 403);
    // Reads by an admin are not recorded (too noisy); changes and refusals are.
    if (req.method === 'GET' && !denied) return;
    if (!isAdminActor && !denied) return;
    const path = (req.baseUrl + req.path).slice(0, 200);
    AdminAudit.create({
      adminId: user?.userId, method: req.method, path, targetId: ID_IN_PATH.exec(path)?.[1],
      status: res.statusCode, ip: req.ip, userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
    }).catch((e: Error) => logger.error(`Admin audit write failed: ${e.message}`));
  });
  next();
};

/** For /admin routes: changes and refused attempts. */
export const auditAdmin = makeAudit(true);
/** For routes shared with customers (such as cancel): only what an admin did, never a customer's refused request. */
export const auditAdminActions = makeAudit(false);
