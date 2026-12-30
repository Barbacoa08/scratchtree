import type { DatabaseSync } from 'node:sqlite';
import { validCatalogAccount } from '../../src/lib/catalog/cloud-protocol';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import { liveEditor } from '../../src/lib/sync/production';
import { createDexieVerification } from '../billing/dexie';
import { record } from '../billing/service';
import { createCatalogHandler } from './handler';
import { CatalogStore } from './store';

const version = 1;
export const CATALOG_PATH = `/api/catalog/v${version}`;

export interface CatalogAuthorization {
  /** Exact subjects explicitly provisioned for this catalog and Dexie database. */
  allowedSubjects: ReadonlySet<string>;
  /**
   * Resolve the current Scratchtree account status for this exact subject and
   * database from trusted billing state. Bind any upstream status request to
   * this same user bearer and database. Return null for no current grant.
   */
  accountStatus(
    input: Readonly<{
      databaseUrl: string;
      subject: string;
      token: string;
      signal: AbortSignal;
    }>,
  ): Promise<unknown>;
}

function bindDatabase(db: DatabaseSync, databaseUrl: string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const exists = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'catalog_binding'",
      )
      .get();
    if (exists) {
      const binding = db
        .prepare(
          'SELECT origin, version FROM catalog_binding WHERE singleton = 1',
        )
        .get();
      if (binding?.origin !== databaseUrl || binding.version !== version)
        throw Error('Catalog database binding does not match this service.');
    } else {
      const existingSchema = db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1",
        )
        .get();
      if (existingSchema) throw Error('Use a new SQLite database for Catalog.');
      db.exec(`CREATE TABLE catalog_binding (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        origin TEXT NOT NULL,
        version INTEGER NOT NULL
      ) STRICT`);
      db.prepare('INSERT INTO catalog_binding VALUES (1, ?, ?)').run(
        databaseUrl,
        version,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function canSync(value: unknown, subject: string) {
  const grant = record(value);
  if (grant?.subject !== subject || grant.canSync !== true) return false;
  const { state, accessUntil } = grant;
  if (state === 'lifetime') return accessUntil === null;
  if (typeof accessUntil !== 'string') return false;
  const deadline = Date.parse(accessUntil);
  if (
    !(deadline > Date.now()) ||
    new Date(deadline).toISOString() !== accessUntil
  )
    return false;
  if (state === 'checking-renewal')
    return grant.firstPaymentSyncUntil === accessUntil;
  return state === 'trial' || state === 'paid' || state === 'grace';
}

/** Compose one authority for a dedicated catalog and isolated Dexie clients. */
export function createCatalogService(options: {
  db: DatabaseSync;
  origin: string;
  databaseUrl: string;
  authorization: CatalogAuthorization;
  fetch?: typeof fetch;
}) {
  const { db, origin, databaseUrl, authorization } = options;
  const database = URL.parse(databaseUrl);
  if (
    !database ||
    !/^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(database.origin) ||
    (databaseUrl !== database.origin &&
      databaseUrl !== `${database.origin}/`) ||
    database.origin === cloudConfiguration.databaseUrl ||
    origin === liveEditor
  )
    throw Error('Use an isolated Dexie database and editor for Catalog.');

  const send = options.fetch ?? fetch;
  const handler = createCatalogHandler({
    origin,
    async authenticate(token, signal) {
      const verification = createDexieVerification({
        databaseUrl: database.origin,
        fetch: (url, init) =>
          send(url, {
            ...init,
            signal: init?.signal
              ? AbortSignal.any([init.signal, signal])
              : signal,
          }),
      });
      const identity = await verification.authenticate(token);
      signal.throwIfAborted();
      const subject = identity?.subject;
      if (
        !validCatalogAccount(subject) ||
        !authorization.allowedSubjects.has(subject)
      )
        return null;
      const grant = await authorization.accountStatus({
        databaseUrl: database.origin,
        subject,
        token,
        signal,
      });
      signal.throwIfAborted();
      return authorization.allowedSubjects.has(subject) &&
        canSync(grant, subject)
        ? subject
        : null;
    },
    port: (subject) => store.forAccount(subject),
  });
  bindDatabase(db, database.origin);
  const store = new CatalogStore(db);
  return (request: Request) => {
    const target = new URL(request.url);
    if (target.pathname !== CATALOG_PATH || target.search)
      return Response.json(
        { error: 'Catalog request failed.' },
        {
          status: 404,
          headers: {
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    return handler(request);
  };
}
