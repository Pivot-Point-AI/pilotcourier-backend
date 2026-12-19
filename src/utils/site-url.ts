const PUBLIC_SITE = 'https://www.pilotcourier.com';

/**
 * Base address for links inside emails. Emails reach real inboxes even when sent from a developer machine
 * (local runs share the live database), so a local or missing FRONTEND_URL never ends up in one.
 */
export const siteUrl = (): string => {
  const url = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '');
  const unusable = !url || /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|(www\.)?pilotcourier\.com)/i.test(url);
  return unusable ? PUBLIC_SITE : url;
};
