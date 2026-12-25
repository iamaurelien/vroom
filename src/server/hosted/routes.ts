import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { ACCOUNT_ROUTES } from '../../shared/account.ts';
import type { HostedConfig } from '../config.ts';
import type { AppEnv } from '../http/env.ts';
import type { TeslaService } from '../tesla/service.ts';
import { exportArchive } from './export.ts';
import type { HostLink } from './link.ts';

export interface AccountDeps {
  hosted: HostedConfig;
  host: HostLink;
  dataDir: string;
  tesla: TeslaService | null;
}

/** /api/account: session and CSRF guards are applied in app.ts. */
export function accountRoutes({ hosted, host, dataDir, tesla }: AccountDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get(ACCOUNT_ROUTES.export, (c) => {
    const archive = exportArchive({ dataDir, historyDb: hosted.historyDb, now: Date.now() });
    c.header('Content-Type', 'application/gzip');
    c.header('Content-Disposition', 'attachment; filename="vroom-export.tar.gz"');
    return c.body(Readable.toWeb(archive) as ReadableStream);
  });

  app.delete(ACCOUNT_ROUTES.root, async (c) => {
    await tesla?.disconnect();
    host.send({ type: 'delete' });
    return c.json({ ok: true }, 202);
  });

  return app;
}
