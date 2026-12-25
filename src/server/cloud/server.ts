import { createServer, type IncomingMessage, request, type Server, type ServerResponse } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import type { CloudConfig } from './config.ts';
import { copyFor, PAGE_CSP, page } from './pages.ts';
import { SLUG_PATTERN, type Tenant, type TenantStore } from './store.ts';
import type { Supervisor } from './supervisor.ts';

type Routing = {
  config: Pick<CloudConfig, 'domain'>;
  store: TenantStore;
  supervisor: Pick<Supervisor, 'port'>;
};

export function tenantOf(host: string | undefined, { config, store }: Routing): Tenant | null {
  const name = (host ?? '').toLowerCase().replace(/:\d+$/, '');
  const suffix = `.${config.domain}`;
  const slug = name.endsWith(suffix) ? name.slice(0, -suffix.length) : '';
  const tenant = SLUG_PATTERN.test(slug) ? store.bySlug(slug) : null;
  return tenant?.status === 'active' ? tenant : null;
}

function answer(req: IncomingMessage, res: ServerResponse, status: number): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const t = copyFor(req.headers['accept-language']);
  const [title, body, refresh] = status === 404 ? [t.notFoundTitle] : ([t.downTitle, t.downBody, 5] as const);
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': PAGE_CSP,
  });
  res.end(page(title, body, undefined, refresh));
}

function forward(req: IncomingMessage, res: ServerResponse, port: number): void {
  const { connection: _connection, 'keep-alive': _keepAlive, upgrade: _upgrade, ...headers } = req.headers;
  const upstream = request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers }, (reply) => {
    const { connection: _c, 'keep-alive': _k, ...replyHeaders } = reply.headers;
    res.writeHead(reply.statusCode ?? 502, replyHeaders);
    reply.pipe(res);
    reply.on('error', () => res.destroy());
  });
  upstream.on('error', () => answer(req, res, 503));
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

/** Public side, behind Caddy: each address goes to its customer's own Vroom, the rest to `app`. */
export function createCloudServer(routing: Routing, app: { fetch: Parameters<typeof getRequestListener>[0] }): Server {
  const own = getRequestListener(app.fetch);
  return createServer((req, res) => {
    const host = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
    if (host === routing.config.domain) {
      void own(req, res);
      return;
    }
    const tenant = tenantOf(host, routing);
    if (tenant) forward(req, res, routing.supervisor.port(tenant, 'vroom'));
    else answer(req, res, 404);
  });
}

/** Private side: Caddy asks here before it requests a certificate for an address. */
export function createAskServer(routing: Routing): Server {
  return createServer((req, res) => {
    const domain = new URL(req.url ?? '/', 'http://ask').searchParams.get('domain') ?? '';
    res.writeHead(tenantOf(domain, routing) ? 200 : 404).end();
  });
}
