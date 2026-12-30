import { Request, Response, NextFunction } from 'express';
import { isStripeKeyOwner } from '../middleware/auth.middleware';
import { checker, saveStripeKey } from '../services/stripe-key.service';

// GET /api/admin/stripe-key/access
// Tells the admin site whether to show the page to this admin. Says nothing about the key itself.
export const getStripeKeyAccess = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, allowed: await isStripeKeyOwner((req as any).user.userId) });
  } catch (error) { next(error); }
};

// POST /api/admin/stripe-key
// Write-only: the key goes in and never comes back out. There is deliberately no route to read it.
export const updateStripeKey = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
    if (!/^sk_(live|test)_[A-Za-z0-9]{10,240}$/.test(key)) {
      return res.status(400).json({ success: false, message: 'This is not a Stripe secret key. It starts with "sk_". Please copy it again.' });
    }
    const result = await checker.check(key);
    if (result === 'refused') return res.status(400).json({ success: false, message: 'Stripe did not accept this key. Nothing was changed. Please copy it again.' });
    if (result === 'unreachable') return res.status(502).json({ success: false, message: 'Stripe could not be reached. Nothing was changed. Please try again in a minute.' });
    await saveStripeKey(key, (req as any).user.userId);
    res.json({ success: true });
  } catch (error) { next(error); }
};
