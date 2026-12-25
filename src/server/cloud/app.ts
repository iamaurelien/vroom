import { type Context, Hono } from 'hono';
import { TESLA_CALLBACK_PATH } from '../../shared/tesla-setup.ts';
import { clientIp } from '../http/client-ip.ts';
import type { AppEnv } from '../http/env.ts';
import { rateLimit } from '../http/rate-limit.ts';
import type { Logger } from '../logger.ts';
import { generateVapidKeyPair } from '../push/webpush.ts';
import type { CloudConfig } from './config.ts';
import { copyFor, PAGE_CSP, page } from './pages.ts';
import { newSlug, SLUG_PATTERN, type Tenant, type TenantStore } from './store.ts';
import { type CheckoutSession, PRODUCT, type StripeClient, verifyEvent } from './stripe.ts';
import type { Supervisor } from './supervisor.ts';

/** Data of a refunded customer stays this long. Tesla's agreement (9.3.10) allows 30 days at most. */
export const PURGE_AFTER_MS = 14 * 86_400_000;
const MAX_WEBHOOK_BYTES = 512 * 1024;
const SITE = 'https://usevroom.app/';
/** Caddy, on the private Docker network. */
export const TRUSTED_PROXIES = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];

export interface CloudDeps {
  config: CloudConfig;
  store: TenantStore;
  stripe: StripeClient;
  supervisor: Pick<Supervisor, 'start' | 'close' | 'ready' | 'setupLink' | 'origin'>;
  logger: Logger;
  now?: () => number;
}

/** The host's own pages: buy, welcome, Stripe's webhook, and the return from Tesla's sign-in. */
export function createCloudApp({ config, store, stripe, supervisor, logger, now = Date.now }: CloudDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', clientIp(TRUSTED_PROXIES));
  app.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Strict-Transport-Security', 'max-age=31536000');
    c.header('Content-Security-Policy', PAGE_CSP);
  });

  const copy = (c: Context<AppEnv>) => copyFor(c.req.header('accept-language'));
  const install = (c: Context<AppEnv>) => ({ href: SITE, label: copy(c).install });

  /** Turns a paid checkout into a running Vroom. Safe to call any number of times. */
  const fulfil = (session: CheckoutSession): Tenant | null => {
    const slug = session.metadata?.slug ?? '';
    if (session.metadata?.product !== PRODUCT || session.payment_status !== 'paid' || !SLUG_PATTERN.test(slug)) {
      return null;
    }
    const existing = store.byCheckout(session.id);
    const tenant =
      existing ??
      store.create({
        slug,
        checkoutId: session.id,
        paymentIntent: session.payment_intent,
        email: session.customer_details?.email ?? null,
        vapid: generateVapidKeyPair(),
        now: now(),
      });
    if (!existing) logger.info('car sold', { id: tenant.id, sold: store.sold() });
    void supervisor.start(tenant.id);
    return tenant;
  };

  app.get('/healthz', (c) => c.json({ ok: true }));
  app.get('/', (c) => c.redirect(SITE));

  app.get('/buy', rateLimit({ name: 'buy', windowMs: 60 * 60_000, max: 20, now }), async (c) => {
    const t = copy(c);
    if (!config.salesOpen) return c.html(page(t.closedTitle, '', install(c)));
    if (store.sold() >= config.maxCars) return c.html(page(t.soldOutTitle, t.soldOutBody, install(c)));
    try {
      const session = await stripe.createCheckout({ ...config, slug: newSlug() });
      if (session.url) return c.redirect(session.url, 303);
    } catch (err) {
      logger.error('checkout failed', { err: String(err) });
    }
    return c.html(page(t.errorTitle, t.errorBody), 502);
  });

  app.get('/welcome', rateLimit({ name: 'welcome', windowMs: 5 * 60_000, max: 150, now }), async (c) => {
    const t = copy(c);
    const id = c.req.query('session') ?? '';
    if (!/^cs_[A-Za-z0-9_]{10,200}$/.test(id)) return c.html(page(t.notFoundTitle), 404);
    let tenant = store.byCheckout(id);
    if (!tenant) {
      try {
        // The buyer often comes back before Stripe's webhook does.
        tenant = fulfil(await stripe.getCheckout(id));
      } catch (err) {
        logger.warn('checkout lookup failed', { err: String(err) });
        return c.html(page(t.errorTitle, t.errorBody), 502);
      }
      if (!tenant) return c.html(page(t.payTitle, t.payBody, undefined, 10));
    }
    if (tenant.status !== 'active') return c.html(page(t.goneTitle), 410);
    if (!(await supervisor.ready(tenant))) return c.html(page(t.waitTitle, t.waitBody, undefined, 2));
    return c.html(page(t.readyTitle, t.readyBody, { href: supervisor.setupLink(tenant, now()), label: t.open }));
  });

  app.post('/stripe/webhook', async (c) => {
    if (Number(c.req.header('content-length') ?? Number.POSITIVE_INFINITY) > MAX_WEBHOOK_BYTES) {
      return c.json({ error: 'payload_too_large' }, 413);
    }
    const event = verifyEvent(
      await c.req.text(),
      c.req.header('stripe-signature') ?? '',
      config.stripeWebhookSecret,
      now(),
    );
    if (!event) return c.json({ error: 'bad_signature' }, 400);
    const object = event.data.object;
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      fulfil(object as unknown as CheckoutSession);
    } else if (event.type === 'charge.refunded' && object.refunded === true) {
      // `refunded` is only true for a full refund.
      const tenant = typeof object.payment_intent === 'string' ? store.byPaymentIntent(object.payment_intent) : null;
      if (tenant) void supervisor.close(tenant.id, now() + PURGE_AFTER_MS);
    }
    return c.json({ received: true });
  });

  // Tesla accepts a fixed list of return addresses, so customers share this one. The browser goes on
  // to its own Vroom, which alone can check the state and use the code.
  app.get(TESLA_CALLBACK_PATH, (c) => {
    const slug = (c.req.query('state') ?? '').split('.')[0] ?? '';
    const tenant = SLUG_PATTERN.test(slug) ? store.bySlug(slug) : null;
    if (tenant?.status !== 'active') return c.html(page(copy(c).notFoundTitle), 404);
    return c.redirect(`${supervisor.origin(tenant)}${TESLA_CALLBACK_PATH}${new URL(c.req.url).search}`);
  });

  app.notFound((c) => c.html(page(copy(c).notFoundTitle), 404));
  app.onError((err, c) => {
    logger.error('unhandled error', { path: c.req.path, err: err.message });
    return c.html(page(copy(c).errorTitle), 500);
  });
  return app;
}
