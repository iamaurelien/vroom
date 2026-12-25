import { ConfigError } from '../config.ts';
import { isValidDomain } from '../install/init.ts';

/** Settings of the hosted version (docs/HOSTED.md). Money is in cents. */
export interface CloudConfig {
  domain: string;
  dataDir: string;
  /** False until HOSTED_SALES=open: customers already there keep working, nobody can buy. */
  salesOpen: boolean;
  priceCents: number;
  currency: string;
  /** Number of cars sold before /buy answers "sold out". */
  maxCars: number;
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  /** Asks the buyer to accept the terms. Their address is set in the Stripe dashboard. */
  requireTerms: boolean;
  tesla: { clientId: string; clientSecret: string };
  /** Shown to customers when they consent, and required by Tesla and the GDPR. */
  operator: { name: string; contact: string; privacyUrl: string };
}

export function loadCloudConfig(env: Record<string, string | undefined> = process.env): CloudConfig {
  const str = (key: string, fallback = '') => env[key]?.trim() || fallback;
  const required = (key: string) => {
    const value = str(key);
    if (!value) throw new ConfigError(`${key} is required`);
    return value;
  };
  const positive = (key: string, fallback: number) => {
    const n = Number(str(key, String(fallback)));
    if (!Number.isSafeInteger(n) || n < 0) throw new ConfigError(`${key} must be a whole number`);
    return n;
  };
  const domain = required('DOMAIN').toLowerCase();
  if (!isValidDomain(domain)) throw new ConfigError('DOMAIN must be a hostname such as cloud.example.org');
  const sales = str('HOSTED_SALES', 'closed');
  if (sales !== 'open' && sales !== 'closed') throw new ConfigError('HOSTED_SALES must be open or closed');
  const currency = str('HOSTED_CURRENCY', 'eur').toLowerCase();
  if (!/^[a-z]{3}$/.test(currency)) throw new ConfigError('HOSTED_CURRENCY must be a three-letter code');
  const salesOpen = sales === 'open';
  const privacyUrl = required('HOSTED_PRIVACY_URL');
  if (!privacyUrl.startsWith('https://')) throw new ConfigError('HOSTED_PRIVACY_URL must start with https://');
  return {
    domain,
    dataDir: str('CLOUD_DATA_DIR', '/data'),
    salesOpen,
    priceCents: positive('HOSTED_PRICE_CENTS', 14_900),
    currency,
    maxCars: positive('HOSTED_MAX_CARS', 100),
    stripeSecretKey: salesOpen ? required('STRIPE_SECRET_KEY') : str('STRIPE_SECRET_KEY'),
    stripeWebhookSecret: salesOpen ? required('STRIPE_WEBHOOK_SECRET') : str('STRIPE_WEBHOOK_SECRET'),
    requireTerms: str('HOSTED_REQUIRE_TERMS', '1') !== '0',
    tesla: { clientId: required('TESLA_CLIENT_ID'), clientSecret: required('TESLA_CLIENT_SECRET') },
    operator: { name: required('HOSTED_OPERATOR'), contact: required('HOSTED_CONTACT'), privacyUrl },
  };
}
