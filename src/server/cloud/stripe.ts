import { createHmac, timingSafeEqual } from 'node:crypto';

const API = 'https://api.stripe.com/v1';
/** Marks our payments: the same Stripe account can sell other things. */
export const PRODUCT = 'vroom-hosted';
const SIGNATURE_TOLERANCE_S = 300;

export interface CheckoutSession {
  id: string;
  url: string | null;
  payment_status: string;
  payment_intent: string | null;
  customer_details: { email: string | null } | null;
  metadata: Record<string, string> | null;
}

export interface StripeEvent {
  type: string;
  data: { object: Record<string, unknown> };
}

export interface CheckoutRequest {
  slug: string;
  domain: string;
  priceCents: number;
  currency: string;
  requireTerms: boolean;
}

export class StripeClient {
  readonly #key: string;
  readonly #fetch: typeof fetch;

  constructor(key: string, fetchImpl: typeof fetch = fetch) {
    this.#key = key;
    this.#fetch = fetchImpl;
  }

  async #call<T>(path: string, form?: Record<string, string>): Promise<T> {
    const res = await this.#fetch(`${API}${path}`, {
      method: form ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${this.#key}`,
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json()) as T & { error?: { message?: string } };
    if (!res.ok) throw new Error(`Stripe HTTP ${res.status}: ${body.error?.message ?? 'unknown error'}`);
    return body;
  }

  createCheckout({ slug, domain, priceCents, currency, requireTerms }: CheckoutRequest): Promise<CheckoutSession> {
    return this.#call('/checkout/sessions', {
      mode: 'payment',
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': currency,
      'line_items[0][price_data][unit_amount]': String(priceCents),
      'line_items[0][price_data][product_data][name]': 'Vroom',
      'metadata[product]': PRODUCT,
      'metadata[slug]': slug,
      // Shown on Stripe's receipt, so the buyer keeps their address.
      'payment_intent_data[description]': `Vroom: https://${slug}.${domain}`,
      success_url: `https://${domain}/welcome?session={CHECKOUT_SESSION_ID}`,
      cancel_url: 'https://usevroom.app/',
      ...(requireTerms ? { 'consent_collection[terms_of_service]': 'required' } : {}),
    });
  }

  getCheckout(id: string): Promise<CheckoutSession> {
    return this.#call(`/checkout/sessions/${encodeURIComponent(id)}`);
  }
}

/** Parses a webhook body only if Stripe signed it less than five minutes ago. */
export function verifyEvent(payload: string, header: string, secret: string, now: number): StripeEvent | null {
  const parts = header.split(',').map((part) => part.trim().split('='));
  const timestamp = parts.find(([key]) => key === 't')?.[1] ?? '';
  if (!secret || !/^\d+$/.test(timestamp)) return null;
  if (Math.abs(now / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_S) return null;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest();
  const valid = parts.some(([key, value]) => {
    const given = key === 'v1' ? Buffer.from(value ?? '', 'hex') : null;
    return given?.length === expected.length && timingSafeEqual(given, expected);
  });
  return valid ? (JSON.parse(payload) as StripeEvent) : null;
}
