import { randomInt } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** active: running. closed: refunded, data kept until purge_at. deleted: data erased, sale kept for the books. */
export type TenantStatus = 'active' | 'closed' | 'deleted';

export interface Tenant {
  id: number;
  /** First label of the customer's address. */
  slug: string;
  status: TenantStatus;
  checkoutId: string;
  paymentIntent: string | null;
  email: string | null;
  /** Car whose stream this customer receives. Unique among customers. */
  vin: string | null;
  /** Last car, so its history stays readable once disconnected. */
  lastVin: string | null;
  vapidPublicKey: string;
  vapidPrivateKey: string;
  createdAt: number;
  purgeAt: number | null;
}

export interface NewTenant {
  slug: string;
  checkoutId: string;
  paymentIntent: string | null;
  email: string | null;
  vapid: { publicKey: string; privateKey: string };
  now: number;
}

const COLUMNS = `id, slug, status, checkout_id AS checkoutId, payment_intent AS paymentIntent, email, vin,
  last_vin AS lastVin, vapid_public AS vapidPublicKey, vapid_private AS vapidPrivateKey,
  created_at AS createdAt, purge_at AS purgeAt`;

/** No vowels or look-alikes: easy to read aloud, and never a word. */
const SLUG_ALPHABET = 'bcdfghjkmnpqrstvwxz23456789';
export const SLUG_PATTERN = /^[a-z0-9]{10}$/;

export function newSlug(): string {
  return Array.from({ length: 10 }, () => SLUG_ALPHABET[randomInt(SLUG_ALPHABET.length)]).join('');
}

/** Customers of the hosted version: who paid, and which car is theirs. Never their data. */
export class TenantStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS tenants (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        slug           TEXT    NOT NULL UNIQUE,
        status         TEXT    NOT NULL DEFAULT 'active',
        checkout_id    TEXT    NOT NULL UNIQUE,
        payment_intent TEXT,
        email          TEXT,
        vin            TEXT    UNIQUE,
        last_vin       TEXT,
        vapid_public   TEXT    NOT NULL,
        vapid_private  TEXT    NOT NULL,
        created_at     INTEGER NOT NULL,
        purge_at       INTEGER
      )`);
  }

  static open(dataDir: string): TenantStore {
    mkdirSync(dataDir, { recursive: true });
    const path = join(dataDir, 'cloud.sqlite');
    const db = new DatabaseSync(path, { timeout: 5000 });
    db.exec('PRAGMA journal_mode = WAL');
    chmodSync(path, 0o600);
    return new TenantStore(db);
  }

  #one(where: string, value: string | number): Tenant | null {
    return (
      (this.#db.prepare(`SELECT ${COLUMNS} FROM tenants WHERE ${where} = ?`).get(value) as Tenant | undefined) ?? null
    );
  }

  bySlug = (slug: string) => this.#one('slug', slug);
  byId = (id: number) => this.#one('id', id);
  byCheckout = (id: string) => this.#one('checkout_id', id);
  byPaymentIntent = (id: string) => this.#one('payment_intent', id);

  list(): Tenant[] {
    return this.#db.prepare(`SELECT ${COLUMNS} FROM tenants ORDER BY id`).all() as unknown as Tenant[];
  }

  /** Cars sold. A refund frees its place, a deleted account does not. */
  sold(): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS n FROM tenants WHERE status != 'closed' AND purge_at IS NULL")
      .get();
    return Number((row as { n: number }).n);
  }

  /** Idempotent: Stripe can announce the same payment several times. */
  create(tenant: NewTenant): Tenant {
    this.#db
      .prepare(
        `INSERT INTO tenants (slug, checkout_id, payment_intent, email, vapid_public, vapid_private, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (checkout_id) DO NOTHING`,
      )
      .run(
        tenant.slug,
        tenant.checkoutId,
        tenant.paymentIntent,
        tenant.email,
        tenant.vapid.publicKey,
        tenant.vapid.privateKey,
        tenant.now,
      );
    const saved = this.byCheckout(tenant.checkoutId);
    if (!saved) throw new Error('tenant was not saved');
    return saved;
  }

  /** Gives the car to `id` and takes it from whoever had it, who is returned. */
  claimVin(id: number, vin: string): Tenant | null {
    const previous = this.#one('vin', vin);
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('UPDATE tenants SET vin = NULL WHERE vin = ?').run(vin);
      this.#db.prepare('UPDATE tenants SET vin = ?, last_vin = ? WHERE id = ?').run(vin, vin, id);
      this.#db.exec('COMMIT');
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
    return previous && previous.id !== id ? previous : null;
  }

  releaseVin(id: number): void {
    this.#db.prepare('UPDATE tenants SET vin = NULL WHERE id = ?').run(id);
  }

  close(id: number, purgeAt: number): void {
    this.#db.prepare("UPDATE tenants SET status = 'closed', vin = NULL, purge_at = ? WHERE id = ?").run(purgeAt, id);
  }

  /** Keeps the sale (Stripe ids, date) and forgets the person and the car. */
  markDeleted(id: number): void {
    this.#db
      .prepare("UPDATE tenants SET status = 'deleted', vin = NULL, last_vin = NULL, email = NULL WHERE id = ?")
      .run(id);
  }
}
