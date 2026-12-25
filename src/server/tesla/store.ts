import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export type TeslaRegion = 'na' | 'eu';

/** Everything Vroom keeps about the owner's Tesla app and account. Holds secrets: never log it. */
export interface TeslaState {
  clientId?: string;
  clientSecret?: string;
  /** Regions where the domain is registered with Tesla. */
  regions?: TeslaRegion[];
  region?: TeslaRegion;
  accessToken?: string;
  accessExpiresAt?: number;
  refreshToken?: string;
  refreshedAt?: number;
  vin?: string;
  vehicleName?: string | null;
  configExpiresAt?: number;
  configCheckedAt?: number;
  problem?: 'login' | 'key' | 'renewal' | null;
  timeZone?: string;
  /** The car's configuration no longer matches the owner's consent and must be sent again. */
  configStale?: boolean;
}

export interface TeslaStateStore {
  read(): TeslaState;
  write(state: TeslaState): void;
  clear(): void;
}

/**
 * `tesla.json` (mode 600) in DATA_DIR. Tesla refresh tokens are single use, so a write must be
 * durable before the new token is relied on: temp file, fsync, rename.
 */
export class FileTeslaStateStore implements TeslaStateStore {
  readonly #path: string;
  #state: TeslaState;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.#path = join(dataDir, 'tesla.json');
    this.#state = this.#load();
  }

  #load(): TeslaState {
    let raw: string;
    try {
      raw = readFileSync(this.#path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw err;
    }
    return JSON.parse(raw) as TeslaState;
  }

  read(): TeslaState {
    return this.#state;
  }

  write(state: TeslaState): void {
    const tmp = `${this.#path}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify(state));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.#path);
    this.#state = state;
  }

  clear(): void {
    rmSync(this.#path, { force: true });
    this.#state = {};
  }
}
