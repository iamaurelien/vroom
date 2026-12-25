import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { chownSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createSetupLink } from '../auth/setup-link.ts';
import type { FromHost, ToHost } from '../hosted/link.ts';
import type { Logger } from '../logger.ts';
import type { CloudConfig } from './config.ts';
import type { Tenant, TenantStore } from './store.ts';

const FIRST_PORT = 20_000;
const FIRST_UID = 100_000;
const STOP_GRACE_MS = 8_000;
const CLOSE_GRACE_MS = 45_000;
const MAX_BACKOFF_MS = 60_000;
/** Between the owner's click and the erasure, so the browser gets its answer. */
const DELETE_DELAY_MS = 1_000;

export interface Programs {
  /** Command lines, without tenant settings: `node main.js`, `python ingestor.py`. */
  vroom: readonly string[];
  ingestor: readonly string[];
  cli: readonly string[];
  /** Variables both programs share: signing proxy, CA files, MQTT host. */
  env: Record<string, string>;
}

type Role = 'vroom' | 'ingestor';

/** One program kept running: restarted with growing delays when it exits. */
class Keeper {
  readonly #start: () => ChildProcess;
  readonly #logger: Logger;
  readonly #name: string;
  child: ChildProcess | null = null;
  #stopping = false;
  #failures = 0;
  #timer: NodeJS.Timeout | null = null;

  constructor(name: string, logger: Logger, start: () => ChildProcess) {
    this.#name = name;
    this.#logger = logger;
    this.#start = start;
    this.#run();
  }

  #run(): void {
    const startedAt = Date.now();
    const child = this.#start();
    this.child = child;
    const gone = (reason: unknown) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.#stopping) return;
      this.#failures = Date.now() - startedAt > MAX_BACKOFF_MS ? 1 : this.#failures + 1;
      const delay = Math.min(1000 * 2 ** (this.#failures - 1), MAX_BACKOFF_MS);
      this.#logger.warn('program stopped, restarting', { name: this.#name, reason: String(reason), delay });
      this.#timer = setTimeout(() => this.#run(), delay);
    };
    child.once('error', gone);
    child.once('exit', (code, signal) => gone(signal ?? code));
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#timer) clearTimeout(this.#timer);
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(kill);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }
}

/**
 * Runs each customer's own Vroom and ingestor. Customers share no database and no process, and,
 * when started as root, each pair runs under its own user id with a folder nobody else can open.
 */
export class Supervisor {
  readonly #config: CloudConfig;
  readonly #store: TenantStore;
  readonly #programs: Programs;
  readonly #logger: Logger;
  readonly #running = new Map<number, Record<Role, Keeper>>();
  readonly #closed = new Map<number, () => void>();
  /** Starts and stops of one customer never overlap. */
  readonly #queues = new Map<number, Promise<void>>();

  constructor(config: CloudConfig, store: TenantStore, programs: Programs, logger: Logger) {
    this.#config = config;
    this.#store = store;
    this.#programs = programs;
    this.#logger = logger;
  }

  port(tenant: Tenant, role: Role): number {
    return FIRST_PORT + tenant.id * 2 + (role === 'ingestor' ? 1 : 0);
  }

  origin(tenant: Tenant): string {
    return `https://${tenant.slug}.${this.#config.domain}`;
  }

  #dir(tenant: Tenant, ...parts: string[]): string {
    return join(this.#config.dataDir, 'tenants', tenant.slug, ...parts);
  }

  #user(tenant: Tenant): { uid: number; gid: number } | Record<string, never> {
    const id = FIRST_UID + tenant.id;
    return process.getuid?.() === 0 ? { uid: id, gid: id } : {};
  }

  #own(tenant: Tenant, path: string): void {
    const { uid, gid } = this.#user(tenant);
    if (uid !== undefined && gid !== undefined) chownSync(path, uid, gid);
  }

  #env(tenant: Tenant, role: Role): Record<string, string> {
    // Nothing is inherited: the host's environment holds the Stripe keys.
    const base = { PATH: process.env.PATH ?? '', NODE_ENV: 'production', ...this.#programs.env };
    const history = this.#dir(tenant, 'history', 'vehicle.db');
    if (role === 'ingestor') {
      return {
        ...base,
        PYTHONUNBUFFERED: '1',
        PYTHONDONTWRITEBYTECODE: '1',
        SQLITE_PATH: history,
        API_HOST: '127.0.0.1',
        API_PORT: String(this.port(tenant, 'ingestor')),
        EXPECTED_VIN: tenant.lastVin ?? '',
        MQTT_ONLY_VIN: tenant.vin ?? '',
        MQTT_CLIENT_ID: `vroom-${tenant.slug}`,
        EVENT_RETENTION_DAYS: '90',
      };
    }
    return {
      ...base,
      HOST: '127.0.0.1',
      PORT: String(this.port(tenant, 'vroom')),
      ORIGIN: this.origin(tenant),
      UPSTREAM_URL: `http://127.0.0.1:${this.port(tenant, 'ingestor')}`,
      DATA_DIR: this.#dir(tenant, 'vroom'),
      HISTORY_DB: history,
      HOSTED_DOMAIN: this.#config.domain,
      TESLA_CLIENT_ID: this.#config.tesla.clientId,
      TESLA_CLIENT_SECRET: this.#config.tesla.clientSecret,
      HOSTED_OPERATOR: this.#config.operator.name,
      HOSTED_CONTACT: this.#config.operator.contact,
      HOSTED_PRIVACY_URL: this.#config.operator.privacyUrl,
      VAPID_PUBLIC_KEY: tenant.vapidPublicKey,
      VAPID_PRIVATE_KEY: tenant.vapidPrivateKey,
    };
  }

  #spawn(id: number, role: Role): ChildProcess {
    // Read again at every start: the car may have changed.
    const tenant = this.#store.byId(id);
    if (!tenant) throw new Error('unknown tenant');
    const [command = '', ...args] = this.#programs[role];
    const child = spawn(command, args, {
      cwd: this.#dir(tenant),
      env: this.#env(tenant, role),
      stdio: role === 'vroom' ? ['ignore', 'inherit', 'inherit', 'ipc'] : ['ignore', 'inherit', 'inherit'],
      ...this.#user(tenant),
    });
    if (role === 'vroom') child.on('message', (message) => this.#onMessage(id, message as ToHost));
    return child;
  }

  #tell(id: number, message: FromHost): void {
    const child = this.#running.get(id)?.vroom.child;
    if (child?.connected) child.send(message);
  }

  #onMessage(id: number, message: ToHost): void {
    const tenant = this.#store.byId(id);
    if (tenant?.status !== 'active') {
      if (message.type === 'closed') this.#closed.get(id)?.();
      return;
    }
    switch (message.type) {
      case 'hello': {
        // Catches up with a change that got lost in a crash. Never takes a car from someone else.
        if (message.vin === tenant.vin) return;
        const taken = message.vin && this.#store.list().some((t) => t.vin === message.vin);
        if (taken) this.#tell(id, { type: 'release' });
        else this.#setVin(tenant, message.vin);
        return;
      }
      case 'vin':
        this.#setVin(tenant, message.vin);
        return;
      case 'delete':
        setTimeout(() => void this.erase(id), DELETE_DELAY_MS);
        return;
      case 'closed':
        this.#closed.get(id)?.();
    }
  }

  #setVin(tenant: Tenant, vin: string | null): void {
    if (vin === tenant.vin) return;
    if (vin) {
      const previous = this.#store.claimVin(tenant.id, vin);
      if (previous) {
        this.#tell(previous.id, { type: 'release' });
        void this.#restartIngestor(previous.id);
      }
    } else {
      this.#store.releaseVin(tenant.id);
    }
    void this.#restartIngestor(tenant.id);
  }

  #queue(id: number, task: () => Promise<void>): Promise<void> {
    const next = (this.#queues.get(id) ?? Promise.resolve()).then(task).catch((err) => {
      this.#logger.error('tenant task failed', { id, err: String(err) });
    });
    this.#queues.set(id, next);
    return next;
  }

  #restartIngestor(id: number): Promise<void> {
    return this.#queue(id, async () => {
      const running = this.#running.get(id);
      if (!running) return;
      await running.ingestor.stop();
      running.ingestor = this.#keep(id, 'ingestor');
    });
  }

  #keep(id: number, role: Role): Keeper {
    return new Keeper(`${role} ${id}`, this.#logger, () => this.#spawn(id, role));
  }

  start(id: number): Promise<void> {
    return this.#queue(id, async () => {
      const tenant = this.#store.byId(id);
      if (tenant?.status !== 'active' || this.#running.has(id)) return;
      mkdirSync(join(this.#config.dataDir, 'tenants'), { recursive: true, mode: 0o711 });
      for (const path of [this.#dir(tenant), this.#dir(tenant, 'vroom'), this.#dir(tenant, 'history')]) {
        mkdirSync(path, { recursive: true, mode: 0o700 });
        this.#own(tenant, path);
      }
      this.#running.set(id, { ingestor: this.#keep(id, 'ingestor'), vroom: this.#keep(id, 'vroom') });
    });
  }

  async #stop(id: number): Promise<void> {
    const running = this.#running.get(id);
    this.#running.delete(id);
    if (running) await Promise.all([running.vroom.stop(), running.ingestor.stop()]);
  }

  startAll(): void {
    for (const tenant of this.#store.list()) if (tenant.status === 'active') void this.start(tenant.id);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.#running.keys()].map((id) => this.#queue(id, () => this.#stop(id))));
  }

  /** True once the customer's Vroom answers. */
  async ready(tenant: Tenant): Promise<boolean> {
    try {
      const url = `http://127.0.0.1:${this.port(tenant, 'vroom')}/healthz`;
      return (await fetch(url, { signal: AbortSignal.timeout(2000) })).ok;
    } catch {
      return false;
    }
  }

  /** One-hour link to create the first passkey. Useless once there is one. */
  setupLink(tenant: Tenant, now: number): string {
    const dir = this.#dir(tenant, 'vroom');
    const link = createSetupLink(dir, this.origin(tenant), now);
    this.#own(tenant, join(dir, 'setup-link.json'));
    return link;
  }

  /** For a customer who lost their passkey, once the operator checked who is asking. */
  resetPasskeys(tenant: Tenant, now: number): string {
    const [command = '', ...args] = this.#programs.cli;
    const result = spawnSync(command, [...args, 'reset-passkeys', '--confirm'], {
      env: this.#env(tenant, 'vroom'),
      encoding: 'utf8',
      ...this.#user(tenant),
    });
    if (result.status !== 0) throw new Error(`reset-passkeys failed: ${result.stderr || String(result.error)}`);
    return this.setupLink(tenant, now);
  }

  /** After a refund: stops the car's stream, then the programs. The data waits until `purgeAt`. */
  close(id: number, purgeAt: number): Promise<void> {
    if (this.#store.byId(id)?.status !== 'active') return Promise.resolve();
    this.#store.close(id, purgeAt);
    return this.#queue(id, async () => {
      if (this.#running.get(id)?.vroom.child?.connected) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, CLOSE_GRACE_MS);
          this.#closed.set(id, () => {
            clearTimeout(timer);
            resolve();
          });
          this.#tell(id, { type: 'close' });
        });
        this.#closed.delete(id);
      }
      await this.#stop(id);
    });
  }

  /** Deletes the customer's folder for good. */
  erase(id: number): Promise<void> {
    return this.#queue(id, async () => {
      const tenant = this.#store.byId(id);
      if (!tenant || tenant.status === 'deleted') return;
      await this.#stop(id);
      rmSync(this.#dir(tenant), { recursive: true, force: true });
      this.#store.markDeleted(id);
      this.#logger.info('tenant erased', { id });
    });
  }

  async purge(now: number): Promise<void> {
    for (const t of this.#store.list()) if (t.status === 'closed' && (t.purgeAt ?? 0) <= now) await this.erase(t.id);
  }
}
