import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ShareMeta, SharePrecision } from '../../shared/share-api.ts';

/**
 * Persistence for live share links, in `shares.sqlite` next to `auth.sqlite`.
 * Only the SHA-256 hash of a share token is ever stored (same pattern as
 * sessions in auth/store.ts); the plaintext token exists only in the URL
 * returned once at creation time.
 */

export const SHARES_DB_FILENAME = 'shares.sqlite';

/** A resolved share, as the public data endpoint needs it. */
export interface ShareRecord extends ShareMeta {
  /** Trip the link is bound to: it dies as soon as this trip is no longer the open one. */
  tripId: number | null;
}

export interface CreateShareRecord {
  record: ShareRecord;
  /** Plaintext token, shown to the owner once. Never stored. */
  token: string;
}

export interface ShareStore {
  create(input: {
    label: string | null;
    precision: SharePrecision;
    createdAt: number;
    expiresAt: number;
    tripId: number | null;
  }): CreateShareRecord;
  /** Active (not revoked, not expired) shares, newest first. */
  listActive(now: number): ShareMeta[];
  /** Resolve an id + presented token. Null when unknown, revoked, expired or token mismatch. */
  resolve(id: string, token: string, now: number): ShareRecord | null;
  revoke(id: string): boolean;
  touch(id: string, now: number): void;
  purgeExpired(now: number): number;
  close(): void;
}

export function hashShareToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

interface ShareRow {
  id: string;
  token_hash: string;
  label: string | null;
  precision: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  bound_to_trip: number;
  trip_id: number | null;
  last_accessed_at: number | null;
}

function toMeta(row: ShareRow): ShareMeta {
  return {
    id: row.id,
    label: row.label,
    precision: (SHARE_PRECISIONS_SET.has(row.precision) ? row.precision : 'exact') as SharePrecision,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    untilTripEnd: row.bound_to_trip === 1,
    lastAccessedAt: row.last_accessed_at,
  };
}

const SHARE_PRECISIONS_SET = new Set(['exact', 'approx', 'city']);

export class SqliteShareStore implements ShareStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS shares (
        id              TEXT PRIMARY KEY,
        token_hash      TEXT NOT NULL UNIQUE,
        label           TEXT,
        precision       TEXT NOT NULL,
        created_at      INTEGER NOT NULL,
        expires_at      INTEGER NOT NULL,
        revoked_at      INTEGER,
        bound_to_trip   INTEGER NOT NULL DEFAULT 0,
        last_accessed_at INTEGER,
        trip_id         INTEGER
      );
      CREATE INDEX IF NOT EXISTS shares_expires_at ON shares(expires_at);
    `);
    // Databases created before trip_id existed. Their trip-bound links have no trip to match,
    // so they resolve as ended rather than following the car into a later trip.
    const columns = db.prepare('PRAGMA table_info(shares)').all() as unknown as { name: string }[];
    if (!columns.some((column) => column.name === 'trip_id')) {
      db.exec('ALTER TABLE shares ADD COLUMN trip_id INTEGER');
    }
  }

  create(input: {
    label: string | null;
    precision: SharePrecision;
    createdAt: number;
    expiresAt: number;
    tripId: number | null;
  }): CreateShareRecord {
    const id = randomBytes(9).toString('base64url');
    const token = randomBytes(32).toString('base64url');
    this.#db
      .prepare(
        `INSERT INTO shares (id, token_hash, label, precision, created_at, expires_at, bound_to_trip, trip_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        hashShareToken(token),
        input.label,
        input.precision,
        input.createdAt,
        input.expiresAt,
        input.tripId === null ? 0 : 1,
        input.tripId,
      );
    return {
      token,
      record: {
        id,
        label: input.label,
        precision: input.precision,
        createdAt: input.createdAt,
        expiresAt: input.expiresAt,
        untilTripEnd: input.tripId !== null,
        lastAccessedAt: null,
        tripId: input.tripId,
      },
    };
  }

  listActive(now: number): ShareMeta[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM shares
         WHERE revoked_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`,
      )
      .all(now) as unknown as ShareRow[];
    return rows.map(toMeta);
  }

  resolve(id: string, token: string, now: number): ShareRecord | null {
    if (!token) return null;
    const row = this.#db.prepare('SELECT * FROM shares WHERE id = ?').get(id) as ShareRow | undefined;
    if (!row || row.revoked_at !== null || row.expires_at <= now) return null;
    if (!tokensEqual(hashShareToken(token), row.token_hash)) return null;
    return { ...toMeta(row), tripId: row.trip_id };
  }

  revoke(id: string): boolean {
    const res = this.#db
      .prepare('UPDATE shares SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(Date.now(), id);
    return Number(res.changes) > 0;
  }

  touch(id: string, now: number): void {
    this.#db.prepare('UPDATE shares SET last_accessed_at = ? WHERE id = ?').run(now, id);
  }

  purgeExpired(now: number): number {
    const res = this.#db.prepare('DELETE FROM shares WHERE expires_at <= ? OR revoked_at IS NOT NULL').run(now);
    return Number(res.changes);
  }

  close(): void {
    this.#db.close();
  }
}

export function openShareDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dataDir, 0o700);
  } catch {
    // Ignore on filesystems that do not support chmod.
  }
  const dbPath = join(dataDir, SHARES_DB_FILENAME);
  const existed = existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  if (!existed) {
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // Ignore on filesystems that do not support chmod.
    }
  }
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  return db;
}
