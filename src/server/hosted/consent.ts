import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Consent } from '../../shared/tesla-setup.ts';

/** Change it whenever the meaning of the consent screen changes: owners are then asked again. */
export const CONSENT_VERSION = 1;

type Entry = { version: number; at: number; location: boolean } | { withdrawnAt: number };

export interface ConsentStore {
  current(): Consent | null;
  give(location: boolean, now: number): void;
  withdraw(now: number): void;
}

/** `consents.json`: every answer in order, because the operator must be able to prove them. */
export class FileConsentStore implements ConsentStore {
  readonly #path: string;
  #entries: Entry[] = [];

  constructor(dataDir: string) {
    this.#path = join(dataDir, 'consents.json');
    try {
      this.#entries = JSON.parse(readFileSync(this.#path, 'utf8')) as Entry[];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  current(): Consent | null {
    const last = this.#entries.at(-1);
    return last && 'version' in last && last.version === CONSENT_VERSION
      ? { at: last.at, location: last.location }
      : null;
  }

  give(location: boolean, now: number): void {
    this.#add({ version: CONSENT_VERSION, at: now, location });
  }

  withdraw(now: number): void {
    if (this.current()) this.#add({ withdrawnAt: now });
  }

  #add(entry: Entry): void {
    const entries = [...this.#entries, entry];
    writeFileSync(`${this.#path}.tmp`, JSON.stringify(entries), { mode: 0o600 });
    renameSync(`${this.#path}.tmp`, this.#path);
    this.#entries = entries;
  }
}
