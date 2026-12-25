import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError } from '../config.ts';
import { createLogger } from '../logger.ts';
import { TeslaService } from '../tesla/service.ts';
import { FileTeslaStateStore } from '../tesla/store.ts';
import { createCloudApp } from './app.ts';
import { type CloudConfig, loadCloudConfig } from './config.ts';
import { programs } from './programs.ts';
import { createAskServer, createCloudServer } from './server.ts';
import { TenantStore } from './store.ts';
import { StripeClient } from './stripe.ts';
import { Supervisor } from './supervisor.ts';

const PORT = 8780;
const ASK_PORT = 8781;
const HOUR_MS = 3_600_000;
const logger = createLogger('info');

/** Registers the host's domain with Tesla, once for all customers. Tesla first checks the public key on it. */
async function registerWithTesla(config: CloudConfig): Promise<void> {
  const store = new FileTeslaStateStore(join(config.dataDir, 'host'));
  const { clientId, regions } = store.read();
  if (clientId === config.tesla.clientId && regions?.length === 2) return;
  const service = new TeslaService({
    store,
    logger,
    origin: `https://${config.domain}`,
    signingProxyUrl: process.env.TESLA_SIGNING_PROXY ?? '',
    telemetryCa: () => readFileSync(process.env.TELEMETRY_CA_FILE ?? '', 'utf8'),
    telemetryPort: 8443,
  });
  try {
    await service.saveApp(config.tesla.clientId, config.tesla.clientSecret);
    if (store.read().regions?.length === 2) logger.info('registered with Tesla');
    else logger.warn('registered in one Tesla region only, will retry');
  } catch (err) {
    logger.warn('Tesla registration failed, will retry', { err: String(err) });
  }
}

async function main(): Promise<void> {
  const config = loadCloudConfig();
  const store = TenantStore.open(config.dataDir);
  const supervisor = new Supervisor(config, store, programs(), logger);
  const stripe = new StripeClient(config.stripeSecretKey);
  const routing = { config, store, supervisor };
  const server = createCloudServer(routing, createCloudApp({ config, store, stripe, supervisor, logger }));
  const ask = createAskServer(routing);

  server.listen(PORT, () =>
    logger.info('listening', { domain: config.domain, sold: store.sold(), max: config.maxCars }),
  );
  ask.listen(ASK_PORT);
  supervisor.startAll();

  // The first attempt waits for Caddy to get its certificate.
  setTimeout(() => void registerWithTesla(config), 30_000);
  setInterval(() => {
    void registerWithTesla(config);
    void supervisor.purge(Date.now());
  }, HOUR_MS);

  const shutdown = () => {
    server.close();
    ask.close();
    void supervisor.stopAll().then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

try {
  await main();
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  process.stderr.write(`Configuration error: ${err.message}\n`);
  process.exitCode = 1;
}
