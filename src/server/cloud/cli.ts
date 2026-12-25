/**
 * Operator commands for the hosted version:
 *   docker compose exec host node dist/server/cloud/cli.js list
 *   docker compose exec host node dist/server/cloud/cli.js reset-passkeys <slug>
 */
import { createLogger } from '../logger.ts';
import { loadCloudConfig } from './config.ts';
import { programs } from './programs.ts';
import { TenantStore } from './store.ts';
import { Supervisor } from './supervisor.ts';

const [command, slug = ''] = process.argv.slice(2);
const config = loadCloudConfig();
const store = TenantStore.open(config.dataDir);

if (command === 'list') {
  for (const t of store.list()) {
    const date = new Date(t.createdAt).toISOString().slice(0, 10);
    process.stdout.write(`${t.slug}  ${t.status}  ${date}  ${t.vin ? 'car connected' : 'no car'}  ${t.email ?? '-'}\n`);
  }
  process.stdout.write(`${store.sold()} of ${config.maxCars} places taken\n`);
} else if (command === 'reset-passkeys' && store.bySlug(slug)?.status === 'active') {
  const tenant = store.bySlug(slug);
  const supervisor = new Supervisor(config, store, programs(), createLogger('error'));
  // Whoever opens this link owns the account: send it only to the address that paid.
  if (tenant)
    process.stdout.write(`${supervisor.resetPasskeys(tenant, Date.now())}\nSend it to ${tenant.email ?? '?'}\n`);
} else {
  process.stderr.write('Usage: cli list | cli reset-passkeys <slug of an active customer>\n');
  process.exitCode = 1;
}
