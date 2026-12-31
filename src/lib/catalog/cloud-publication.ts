import Dexie from 'dexie';
import dexieCloud from 'dexie-cloud-addon';
import type { UpgradeControl } from './cloud-activation';
import type { Slot } from './cloud-dexie';
import { awaitCatalogSignal } from './cloud-http';
import {
  catalogPublicationName,
  isPublicationName,
} from './cloud-publication-names';

// Dexie Cloud 4.4.16 refreshes credentials when five minutes or less remain.
// Only the login cache can renew. Leave enough time for the whole attempt.
export const sdkRefreshWindow = 5 * 60_000;

interface Publication {
  issuer: URL;
  account: string;
  slot: Slot | UpgradeControl;
  credential: { token: string; expiresAt: number };
  signal: AbortSignal;
  check(): void;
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
  return navigator.locks.request(
    lock(attempt.issuer),
    { signal: attempt.signal },
    () => insertOnce(attempt),
  );
}

async function insertOnce({
  issuer,
  account,
  slot,
  credential,
  signal: owner,
  check,
  beforeInsert,
}: Publication) {
  owner.throwIfAborted();
  check();
  const db = new Dexie(catalogPublicationName(issuer.hostname), {
    addons: [dexieCloud],
    autoOpen: false,
  });
  const cloud = db.cloud;
  const failure = new AbortController();
  const signal = AbortSignal.any([owner, failure.signal]);
  let subscription: { unsubscribe(): void } | undefined;
  let closed = false;
  const unavailable = () => Error('Catalog publication was interrupted.');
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
    db.version(1).stores({ catalogSlots: 'id' });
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
      if (phase === 'error' || phase === 'offline')
        failure.abort(unavailable());
    });
    await awaitCatalogSignal(signal, async () => {
      await db.open();
      current();
      const user = cloud.currentUser.getValue();
      if (
        !user.isLoggedIn ||
        user.userId !== account ||
        cloud.syncState.getValue().phase !== 'in-sync'
      )
        throw unavailable();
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
  } finally {
    signal.removeEventListener('abort', close);
    subscription?.unsubscribe();
    close();
    // A cleanup error must not hide a successful insert from the verifier.
    // Both cold open and logout require a successful sweep before proceeding.
    void Dexie.delete(db.name).catch(() => {});
  }
}
