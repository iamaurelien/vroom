import { type Context, Hono } from 'hono';
import { TESLA_ROUTES } from '../../shared/tesla-setup.ts';
import { readJsonBody } from '../http/body.ts';
import type { AppEnv } from '../http/env.ts';
import { TeslaError, type TeslaService } from './service.ts';

function text(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max ? value.trim() : null;
}

function validTimeZone(value: unknown): string | null {
  const zone = text(value, 64);
  if (!zone) return null;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

/**
 * /api/tesla/*: guided connection to the owner's Tesla. Session and CSRF guards are applied in
 * app.ts. Responses never contain the client secret or a token.
 */
export function teslaRoutes(deps: {
  tesla: TeslaService | null;
  onTimeZone?: (timeZone: string) => void;
}): Hono<AppEnv> {
  const { tesla } = deps;
  const app = new Hono<AppEnv>();

  app.get(TESLA_ROUTES.root, (c) => c.json(tesla ? tesla.status() : { enabled: false }));
  if (!tesla) return app;

  const run = async (c: Context<AppEnv>, action: () => Promise<unknown>) => {
    try {
      const extra = await action();
      return c.json(extra ?? tesla.status());
    } catch (err) {
      if (!(err instanceof TeslaError)) throw err;
      const status = err.code === 'tesla_error' ? 502 : err.code === 'bad_request' ? 400 : 409;
      return c.json({ error: err.code, ...(err.reason ? { reason: err.reason } : {}) }, status);
    }
  };

  app.post(TESLA_ROUTES.consent, async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const { vehicle, tesla: teslaNotice, location } = parsed.body;
    return run(c, () =>
      tesla.consent({ vehicle: vehicle === true, tesla: teslaNotice === true, location: location === true }),
    );
  });

  app.post(TESLA_ROUTES.app, async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const clientId = text(parsed.body.clientId, 200);
    const clientSecret = text(parsed.body.clientSecret, 500);
    if (!clientId || !clientSecret) return c.json({ error: 'bad_request' }, 400);
    return run(c, () => tesla.saveApp(clientId, clientSecret));
  });

  app.post(TESLA_ROUTES.login, (c) => run(c, async () => ({ url: tesla.startLogin() })));

  app.post(TESLA_ROUTES.callback, async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const code = text(parsed.body.code, 4000);
    const state = text(parsed.body.state, 200);
    if (!code || !state) return c.json({ error: 'bad_request' }, 400);
    return run(c, () => tesla.finishLogin(code, state));
  });

  app.get(TESLA_ROUTES.vehicles, (c) => run(c, async () => ({ vehicles: await tesla.vehicles() })));

  app.post(TESLA_ROUTES.activate, async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const vin = text(parsed.body.vin, 17);
    if (!vin || !/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return c.json({ error: 'bad_request' }, 400);
    const timeZone = validTimeZone(parsed.body.timeZone);
    return run(c, async () => {
      await tesla.activate(vin, timeZone ?? undefined);
      if (timeZone) deps.onTimeZone?.(timeZone);
    });
  });

  app.delete(TESLA_ROUTES.root, (c) => run(c, () => tesla.disconnect()));

  return app;
}
