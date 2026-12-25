/**
 * Owner/operator CLI. Runs on the server host against the same DATA_DIR as the server
 * (SQLite WAL allows it while the server runs). Never prints secrets or hashes.
 *
 *   echo <CODE> | docker compose exec -T vroom node dist/server/cli.js approve-setup -   # preferred
 *   node dist/server/cli.js approve-setup <CODE>                                                 # still works
 *   npm run cli -- list-setup-requests
 *   npm run cli -- list-passkeys
 *   npm run cli -- reset-passkeys --confirm     # deletes ALL passkeys + sessions + pending requests
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { createSetupLink } from './auth/setup-link.ts';
import { SetupPairingService } from './auth/setup-pairing.ts';
import { openAuthDatabase, SqliteAuthStore } from './auth/store.ts';
import { ConfigError, loadConfig } from './config.ts';
import { generateVapidKeyPair, validateVapidSubject } from './push/webpush.ts';

const USAGE = `Usage: cli <command> [options]

Commands:
  approve-setup <CODE>|-    Approve a pending reverse-pairing code (valid 5 more minutes).
                            '-' reads the code from stdin (trimmed) so it never appears in ps:
                            echo <CODE> | docker compose exec -T vroom node dist/server/cli.js approve-setup -
  setup-link                Print a one-hour link that registers the first passkey directly.
  list-setup-requests       List active setup requests (id prefix, state, created, expires, requester).
  list-passkeys             List registered passkeys (id prefix, label, created, last used).
  reset-passkeys --confirm  Delete every passkey, session, and pending setup request.
  vapid-generate <FILE>     Generate a P-256 VAPID keypair for Web Push, append it to <FILE>
                            with mode 600, and print ONLY the public key (never the private key).
                            Optional: --subject mailto:you@example.com  --force

Never approve a code you did not see on the owner's own screen: anyone can display a
code on /setup, and approving it lets that browser register the first passkey.
`;

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Whole standard input, read on demand by `approve-setup -` (blocks until EOF). */
  stdin?: () => string;
}

const DEFAULT_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  stdin: () => readFileSync(0, 'utf8'),
};

function formatTimestamp(epochMs: number, config: { locale: string; timeZone: string }): string {
  const fmt = new Intl.DateTimeFormat(config.locale, {
    timeZone: config.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return `${fmt.format(new Date(epochMs))} (${config.timeZone})`;
}

export function runCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  io: CliIo = DEFAULT_IO,
  now: () => number = Date.now,
): number {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      confirm: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      subject: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const command = positionals[0];
  if (values.help || command === undefined) {
    io.stdout(USAGE);
    return command === undefined && !values.help ? 1 : 0;
  }

  if (command === 'vapid-generate') {
    const targetPath = positionals[1]?.trim();
    if (!targetPath) {
      io.stderr('Missing output file path. Usage: cli vapid-generate <FILE> [--subject mailto:you@example.com]\n');
      return 1;
    }
    const subject = values.subject?.trim();
    if (subject !== undefined && !validateVapidSubject(subject)) {
      io.stderr('Invalid --subject: must be mailto:user@domain or an https:// URL.\n');
      return 1;
    }
    let existing = '';
    if (existsSync(targetPath)) {
      existing = readFileSync(targetPath, 'utf8');
      if (!values.force && /^\s*VAPID_PRIVATE_KEY=/m.test(existing)) {
        io.stderr(`Refusing: ${targetPath} already defines VAPID_PRIVATE_KEY. Pass --force to append a new keypair.\n`);
        return 2;
      }
    } else {
      mkdirSync(dirname(targetPath), { recursive: true });
    }

    const { publicKey, privateKey } = generateVapidKeyPair();
    const lines = [
      '',
      '# Web Push VAPID keys (keep VAPID_PRIVATE_KEY secret)',
      `VAPID_PUBLIC_KEY=${publicKey}`,
      `VAPID_PRIVATE_KEY=${privateKey}`,
    ];
    if (subject) lines.push(`VAPID_SUBJECT=${subject}`);
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    writeFileSync(targetPath, `${existing}${prefix}${lines.join('\n')}\n`, { mode: 0o600 });
    try {
      chmodSync(targetPath, 0o600);
    } catch {
      // Ignore on filesystems that do not support chmod.
    }

    io.stdout(`VAPID_PUBLIC_KEY=${publicKey}\n`);
    io.stdout(`Wrote VAPID keys (mode 600) to ${targetPath}. Private key was not printed.\n`);
    if (!subject) {
      io.stdout('Also set VAPID_SUBJECT=mailto:you@example.com in your .env file before restarting.\n');
    }
    return 0;
  }

  const config = loadConfig(env);
  const db = openAuthDatabase(config.dataDir);
  const store = new SqliteAuthStore(db);

  try {
    switch (command) {
      case 'approve-setup': {
        const rawCode = positionals[1] === '-' ? (io.stdin?.() ?? '').trim() : positionals.slice(1).join(' ').trim();
        if (!rawCode) {
          io.stderr('Missing code. Usage: cli approve-setup <CODE>  |  echo <CODE> | cli approve-setup -\n');
          return 1;
        }
        const svc = new SetupPairingService({ store, now });
        const result = svc.approve(rawCode);
        if (result.status === 'already_registered') {
          io.stderr(
            'Refusing: a passkey is already registered. Run `reset-passkeys --confirm` first to reopen setup.\n',
          );
          return 2;
        }
        if (result.status === 'not_found') {
          io.stderr(`[${new Date(now()).toISOString()}] approve-setup failed: unknown or expired pairing code.\n`);
          return 1;
        }
        const idPrefix = result.id.slice(0, 8);
        io.stdout(
          `Setup request ${idPrefix} approved. Valid until ${formatTimestamp(result.expiresAt, config)}.\n` +
            "Never approve a code you did not see on the owner's own screen.\n",
        );
        return 0;
      }

      case 'setup-link': {
        if (store.countPasskeys() > 0) {
          io.stderr('Refusing: a passkey is already registered.\n');
          return 2;
        }
        io.stdout(`${createSetupLink(config.dataDir, config.origin, now())}\n`);
        return 0;
      }

      case 'list-setup-requests': {
        const current = now();
        store.purgeExpired(current);
        const requests = store.listSetupRequests(current);
        if (requests.length === 0) {
          io.stdout('No active setup requests.\n');
          return 0;
        }
        for (const r of requests) {
          const idPrefix = r.id.slice(0, 8);
          const state = r.approvedAt !== null ? 'approved' : 'pending';
          const created = formatTimestamp(r.createdAt, config);
          const expires = formatTimestamp(r.expiresAt, config);
          const requester = r.userAgent ?? 'unknown browser';
          io.stdout(`${idPrefix}  state=${state}  created=${created}  expires=${expires}  requester=${requester}\n`);
        }
        io.stdout("Never approve a code you did not see on the owner's own screen.\n");
        return 0;
      }

      case 'list-passkeys': {
        const keys = store.listPasskeys();
        if (keys.length === 0) {
          io.stdout('No passkeys registered.\n');
          return 0;
        }
        for (const k of keys) {
          const idPrefix = k.id.slice(0, 8);
          const label = k.label ?? '—';
          const created = formatTimestamp(k.createdAt, config);
          const lastUsed = k.lastUsedAt ? formatTimestamp(k.lastUsedAt, config) : 'never';
          io.stdout(`${idPrefix}  label=${label}  created=${created}  lastUsed=${lastUsed}\n`);
        }
        return 0;
      }

      case 'reset-passkeys': {
        if (!values.confirm) {
          io.stderr('Refusing: reset-passkeys deletes every passkey and session. Re-run with --confirm.\n');
          return 2;
        }
        const before = store.countPasskeys();
        store.deleteAllPasskeys();
        io.stdout(`Deleted ${before} passkey(s), all sessions and pending setup requests. Setup is now open.\n`);
        return 0;
      }

      default:
        io.stderr(`Unknown command: ${command}\n\n${USAGE}`);
        return 1;
    }
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${err.message}\n`);
      process.exitCode = 1;
    } else {
      throw err;
    }
  }
}
