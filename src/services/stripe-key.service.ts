import Stripe from 'stripe';
import SecretSetting from '../models/SecretSetting';
import { decryptSecret, encryptSecret } from '../utils/totp';
import logger from '../utils/logger';
import { stripe } from './payment.service';

// The Stripe secret key the owner saves on the admin site. It takes the place of STRIPE_SECRET_KEY.
// The key itself must never be logged, returned, or put in an error message.
const NAME = 'stripe_secret_key';

// Changes the key on the shared client, so every payment, refund and saved-card call uses it from the next request.
// `_setApiKey` is the setter the SDK's own constructor uses; stripe is pinned by package-lock and the tests cover it.
const activate = (key: string): void => (stripe as any)._setApiKey(key);

/** Asks Stripe whether it accepts the key. Reads the account balance only; nothing is created or charged. */
export const checker = {
  async check(key: string): Promise<'ok' | 'refused' | 'unreachable'> {
    try {
      await new Stripe(key, { apiVersion: '2024-04-10' as any, timeout: 10_000, maxNetworkRetries: 1 }).balance.retrieve();
      return 'ok';
    } catch (error) {
      const status = (error as any)?.statusCode;
      return status === 401 || status === 403 ? 'refused' : 'unreachable';
    }
  },
};

export async function saveStripeKey(key: string, adminId: string): Promise<void> {
  await SecretSetting.updateOne({ name: NAME }, { $set: { value: encryptSecret(key), updatedBy: adminId } }, { upsert: true });
  activate(key);
}

/** At startup: use the saved key if there is one, otherwise keep the one from the environment. */
export async function loadStripeKey(): Promise<void> {
  const saved = await SecretSetting.findOne({ name: NAME }).select('+value').lean() as { value?: string } | null;
  if (!saved?.value) return;
  try {
    activate(decryptSecret(saved.value));
  } catch {
    // Happens if JWT_SECRET was changed after the key was saved.
    logger.error('The saved Stripe key could not be read. Save it again on the admin site.');
  }
}
