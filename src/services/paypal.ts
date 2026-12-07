import axios from 'axios';

export const paypalBase = () => process.env.PAYPAL_MODE === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';

export async function paypalHeaders() {
  const token = await axios.post(`${paypalBase()}/v1/oauth2/token`, 'grant_type=client_credentials', {
    auth: { username: process.env.PAYPAL_CLIENT_ID || '', password: process.env.PAYPAL_CLIENT_SECRET || '' },
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000,
  });
  return { Authorization: `Bearer ${token.data.access_token}`, 'Content-Type': 'application/json' };
}
