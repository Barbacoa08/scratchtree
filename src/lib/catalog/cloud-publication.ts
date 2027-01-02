import Dexie from 'dexie';
import dexieCloud from 'dexie-cloud-addon';
import type { UpgradeControl } from './cloud-activation';
import type { Slot } from './cloud-dexie';
import { CatalogSyncError } from './cloud-diagnostic-error';
import { awaitCatalogSignal } from './cloud-http';
import {
  observeRecordChanges,
  type CachedRecords,
  type RecordReadCache,
} from './records/read-cache';
import {
  catalogPublicationName,
  isPublicationName,
} from './cloud-publication-names';

// Dexie Cloud 4.4.16 refreshes credentials when five minutes or less remain.
// Only the login cache can renew. Leave enough time for the whole attempt.
export const sdkRefreshWindow = 5 * 60_000;

// Only a snapshot with no local writes is reusable. Its name is held
// in memory for one login. A restarted editor never opens it.
export class SnapshotCursor {
  constructor(private readonly ttl?: number) {}
  private timer?: ReturnType<typeof setTimeout>;
  private saved?: {
    name: string;
    account: string;
    token: string;
    login: number;
    expires: number;
    records?: CachedRecords;
  };
  take(account: string, token: string, login: number) {
    const saved = this.saved;
    if (
      saved &&
      saved.account === account &&
      saved.token === token &&
      saved.login === login &&
      Date.now() < saved.expires
    ) {
      clearTimeout(this.timer);
      this.saved = undefined;
      return { name: saved.name, records: saved.records };
    }
    this.clear();
  }
  keep(
    name: string,
    account: string,
    token: string,
    login: number,
    records?: CachedRecords,
  ) {
    this.clear();
    const next = {
      name,
      account,
      token,
      login,
      records,
      expires: Date.now() + (this.ttl ?? Infinity),
    };
    this.saved = next;
    if (this.ttl !== undefined)
      this.timer = setTimeout(() => {
        if (this.saved === next) this.clear();
      }, this.ttl);
  }
  clear() {
    clearTimeout(this.timer);
    const previous = this.saved;
    this.saved = undefined;
    if (previous) void Dexie.delete(previous.name).catch(() => {});
  }
}

export interface Attempt {
  issuer: URL;
  account: string;
  snapshots?: {
    metadata: SnapshotCursor;
    proof: SnapshotCursor;
    login: number;
  };
  credential: { token: string; expiresAt: number };
  signal: AbortSignal;
  check(): void;
}
interface Publication extends Attempt {
  slot: Slot | UpgradeControl;
  beforeInsert?(signal: AbortSignal): Promise<void>;
}

// Take the same issuer lock for publication and crash cleanup. Never open an
// old SDK queue, including when another tab is publishing during sign-out.
function lock(issuer: URL) {
  return 'scratchtree-catalog-publications-' + issuer.hostname;
}

export function removePublicationCaches(issuer: URL, signal: AbortSignal) {
  return navigator.locks.request(lock(issuer), { signal }, async () => {
    for (const { name } of await awaitCatalogSignal(signal, () =>
      indexedDB.databases(),
    )) {
      signal.throwIfAborted();
      if (name && isPublicationName(name, issuer.hostname))
        await awaitCatalogSignal(signal, () => Dexie.delete(name));
    }
  });
}

/** Give the SDK one disposable insert. The scoped object read verifies it. */
export function publishCatalogSlot(attempt: Publication) {
  const { slot, beforeInsert } = attempt;
  return withCatalogDatabase(attempt, 'slot', async (db, signal, current) => {
    const cloud = db.cloud;
    const table = db.table<Slot | UpgradeControl, string>('catalogSlots');
    // The issuer lock owns this disposable database. Keep the unrelated
    // editor read outside the SDK transaction, after its initial pull.
    const prior = await table.get(slot.id);
    current();
    if (!prior) {
      // The guard can record an irreversible local decision after its
      // final checks. It cannot enqueue remote changes. Cancellation
      // releases the issuer lock even when a peer cannot respond.
      await beforeInsert?.(signal);
      current();
      await table.add(slot);
    }
    current();
    await cloud.sync({ purpose: 'push', wait: true });
    current();
  });
}

// In the block protocol each proof starts empty. The next writer can take
// that replica after a pull, and its writes are always discarded.
// Record readers keep an independent read-only cursor. Only a record
// commit can defer its pull, and failures discard its local queue.
type Scope =
  | 'slot'
  | 'metadata'
  | 'writer'
  | 'proof'
  | 'records-reader'
  | 'records-writer'
  | 'records-commit';
export function withCatalogDatabase<T>(
  attempt: Attempt,
  scope: Scope,
  use: (
    db: Dexie,
    signal: AbortSignal,
    current: () => void,
    warm: boolean,
    recordCache?: RecordReadCache,
  ) => Promise<T>,
) {
  return navigator.locks.request(
    lock(attempt.issuer),
    { signal: attempt.signal },
    () => openOnce(attempt, scope, use),
  );
}

async function openOnce<T>(
  { issuer, account, credential, signal: owner, check, snapshots }: Attempt,
  scope: Scope,
  use: (
    db: Dexie,
    signal: AbortSignal,
    current: () => void,
    warm: boolean,
    recordCache?: RecordReadCache,
  ) => Promise<T>,
) {
  owner.throwIfAborted();
  check();
  const replica =
    scope === 'records-reader'
      ? snapshots?.proof
      : scope === 'records-writer' || scope === 'records-commit'
        ? snapshots?.metadata
        : undefined;
  const source =
    replica ??
    (scope === 'metadata'
      ? snapshots?.metadata
      : scope === 'writer'
        ? snapshots?.proof
        : undefined);
  // Another tab can sweep a closed cursor. A cold open already pulls.
  // Leave the expiry timer in place until the cancellable lookup succeeds.
  let previous: string | undefined;
  // Only the incoming editor replica can reuse decoded rows. Recovery,
  // independent publication proof, and commits always inspect their own rows.
  const recordCache: RecordReadCache | undefined =
    replica && scope === 'records-writer' ? {} : undefined;
  if (source && snapshots) {
    const databases = await awaitCatalogSignal(owner, () =>
      indexedDB.databases(),
    );
    owner.throwIfAborted();
    check();
    const saved = source.take(account, credential.token, snapshots.login);
    if (saved && databases.some((db) => db.name === saved.name)) {
      previous = saved.name;
      if (recordCache) recordCache.before = saved.records;
    }
  }
  let retained = false;
  const db = new Dexie(previous ?? catalogPublicationName(issuer.hostname), {
    addons: [dexieCloud],
    autoOpen: false,
  });
  const cloud = db.cloud;
  const failure = new AbortController();
  const signal = AbortSignal.any([owner, failure.signal]);
  if (recordCache) recordCache.changes = observeRecordChanges(db, recordCache);
  let subscription: { unsubscribe(): void } | undefined;
  let closed = false;
  const unavailable = () =>
    new CatalogSyncError('unavailable', 'Catalog publication was interrupted.');
  function close() {
    if (closed) return;
    closed = true;
    db.close();
  }
  function current() {
    signal.throwIfAborted();
    check();
  }
  signal.addEventListener('abort', close, { once: true });
  try {
    db.version(1).stores({
      catalogSlots: 'id',
      ...(scope !== 'slot' && { libraries: 'id' }),
      ...((scope.startsWith('records-') ||
        scope === 'writer' ||
        scope === 'proof') && {
        catalogParts: 'id',
      }),
    });
    cloud.configure({
      databaseUrl: issuer.origin,
      requireAuth: true,
      nameSuffix: false,
      customLoginGui: true,
      socialAuth: false,
      tryUseServiceWorker: false,
      disableWebSocket: true,
      disableEagerSync: true,
      unsyncedTables: ['members', 'roles', 'realms'],
      blobMode: 'lazy',
      // Keep the existing base64 REST representation interoperable.
      largeStringThreshold: Infinity,
      async fetchTokens() {
        current();
        if (credential.expiresAt <= Date.now() + sdkRefreshWindow)
          throw unavailable();
        return {
          type: 'tokens',
          claims: { sub: account },
          userType: 'client',
          accessToken: credential.token,
          accessTokenExpiration: credential.expiresAt,
        };
      },
    });
    // The first failed fetch is exposed before the SDK's automatic retry.
    subscription = cloud.syncState.subscribe(({ phase }) => {
      if (phase === 'error') failure.abort(unavailable());
      if (phase === 'offline') failure.abort(new CatalogSyncError('network'));
    });
    return await awaitCatalogSignal(signal, async () => {
      await db.open();
      current();
      const warmWriter = previous && scope === 'records-commit';
      if (previous) {
        const user = cloud.currentUser.getValue();
        if (!user.isLoggedIn || user.userId !== account) throw unavailable();
        if (!warmWriter) await cloud.sync({ purpose: 'pull', wait: true });
        current();
      }
      const user = cloud.currentUser.getValue();
      if (
        !user.isLoggedIn ||
        user.userId !== account ||
        (cloud.syncState.getValue().phase !== 'in-sync' &&
          !(warmWriter && cloud.syncState.getValue().phase === 'initial'))
      )
        throw unavailable();
      const result = await use(db, signal, current, !!warmWriter, recordCache);
      current();
      const keep =
        replica ??
        (scope === 'metadata'
          ? snapshots?.metadata
          : scope === 'proof'
            ? snapshots?.proof
            : undefined);
      if (keep && snapshots) {
        keep.keep(
          db.name,
          account,
          credential.token,
          snapshots.login,
          recordCache?.after,
        );
        retained = true;
      }
      return result;
    });
  } finally {
    signal.removeEventListener('abort', close);
    subscription?.unsubscribe();
    close();
    // A cleanup error must not hide a successful insert from the verifier.
    // Both cold open and logout require a successful sweep before proceeding.
    if (!retained) void Dexie.delete(db.name).catch(() => {});
  }
}
