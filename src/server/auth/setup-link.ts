import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashesEqual, hashSecret, randomSecret } from './crypto.ts';

/**
 * One-time setup link printed by the installer: whoever holds it may register the first passkey,
 * without the code-and-approve round trip. Only the hash is stored, for one hour, and the link is
 * useless once a passkey exists.
 */
export const SETUP_LINK_TTL_MS = 60 * 60_000;
/** The token travels in the URL fragment, so it never reaches a server log. */
export const SETUP_LINK_HASH_PREFIX = '#link=';
const FILENAME = 'setup-link.json';

export function createSetupLink(dataDir: string, origin: string, now: number): string {
  const token = randomSecret(32);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, FILENAME),
    JSON.stringify({ tokenHash: hashSecret(token), expiresAt: now + SETUP_LINK_TTL_MS }),
    { mode: 0o600 },
  );
  return `${origin}/setup${SETUP_LINK_HASH_PREFIX}${token}`;
}

export function verifySetupLink(dataDir: string, token: string, now: number): boolean {
  try {
    const saved = JSON.parse(readFileSync(join(dataDir, FILENAME), 'utf8')) as {
      tokenHash?: unknown;
      expiresAt?: unknown;
    };
    return (
      typeof saved.tokenHash === 'string' &&
      typeof saved.expiresAt === 'number' &&
      saved.expiresAt > now &&
      hashesEqual(saved.tokenHash, hashSecret(token))
    );
  } catch {
    return false;
  }
}

export function clearSetupLink(dataDir: string): void {
  rmSync(join(dataDir, FILENAME), { force: true });
}
