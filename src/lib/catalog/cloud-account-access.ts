import { nativeCatalog } from './build-policy';
import { prepareSyncNetwork } from '../platform/browser-offline';
import type { CloudLogin } from '../sync/auth';
import type { syncProfile } from '../sync/sync-profile';
import { awaitCatalogSignal } from './cloud-http';
import type { CatalogIdentity } from './cloud-identity';
import { validCatalogAccount } from './cloud-protocol';
import type { CatalogDatabase } from './database';
import { fields } from './transfer-validation';

type Profile = NonNullable<typeof syncProfile>;
const key = 'catalog-session-v1';
type Marker = { key: typeof key; url: string } & (
  | { mode: 'attached'; account: string }
  | { mode: 'cleanup'; account: string | null }
);

const unavailable =
  'This sign-in belongs to another sync configuration. Local notes are available.';

// The editor holds the profile's exclusive lease. The marker is independent of
// the note ledger. Only an explicit action may open for cleanup. Attachment
// permits requesting a fresh grant on reopen, even if the trial hasn't started.
// Publication and trial activation each need separate confirmation.
export async function catalogAccountAccess(
  db: CatalogDatabase,
  profile: Profile,
  signal: AbortSignal,
) {
  const url = profile.databaseUrl;
  const table = db.table<Marker, string>('manifest');
  let saved = await table.get(key);
  signal.throwIfAborted();
  if (
    saved !== undefined &&
    !(
      fields(saved, ['key', 'mode', 'url', 'account']) &&
      saved.key === key &&
      saved.url === url &&
      (saved.mode === 'attached'
        ? validCatalogAccount(saved.account)
        : saved.mode === 'cleanup' &&
          (saved.account === null || validCatalogAccount(saved.account)))
    )
  )
    throw Error(unavailable);

  let identity: CatalogIdentity | undefined;
  let opening: AbortController | undefined;
  function release() {
    opening?.abort();
    opening = undefined;
    identity?.close();
    identity = undefined;
  }

  async function write(record: Marker) {
    signal.throwIfAborted();
    await table.put(record);
    saved = record;
    signal.throwIfAborted();
  }

  async function open(caller: AbortSignal, openingMode?: 'mac-resume') {
    caller.throwIfAborted();
    if (identity) return identity;
    const owner = (opening = new AbortController());
    const lifetime = AbortSignal.any([signal, owner.signal]);
    const cancel = () => owner.abort();
    caller.addEventListener('abort', cancel, { once: true });
    try {
      const budget = AbortSignal.any([lifetime, AbortSignal.timeout(30_000)]);
      await awaitCatalogSignal(budget, async () => {
        if (nativeCatalog) {
          const { requireNativeCatalog } = await import('./native-identity');
          await requireNativeCatalog(true);
        } else await prepareSyncNetwork(profile.policy.id);
      });
      const { openCatalogIdentity } = await import('./cloud-identity');
      lifetime.throwIfAborted();
      const cache = await openCatalogIdentity(
        url,
        lifetime,
        profile.policy.setup === true && profile.register,
        openingMode,
      );
      if (lifetime.aborted) cache.close();
      lifetime.throwIfAborted();
      identity = cache;
      return cache;
    } catch (error) {
      owner.abort();
      throw error;
    } finally {
      caller.removeEventListener('abort', cancel);
      if (opening === owner) opening = undefined;
    }
  }

  // A timed-out SDK has closed its store. Keep the cleanup barrier intact and
  // require a fresh adapter on retry, even when the provider reported success.
  async function cleanup() {
    try {
      if (saved?.mode === 'attached')
        await write({ key, url, mode: 'cleanup', account: saved.account });
      if (saved?.mode !== 'cleanup') return;
      const cache = await open(signal);
      await cache.logout();
      signal.throwIfAborted();
      // Keep the account ledger and any pending upload intact for rejoin.
      await table.delete(key);
      saved = undefined;
    } finally {
      release();
    }
  }
  return {
    get marker() {
      return saved;
    },
    get subject() {
      return identity?.subject() ?? null;
    },
    open,
    release,
    cleanup,
    async prepare(caller: AbortSignal): Promise<CloudLogin> {
      if (saved?.mode === 'cleanup') await cleanup();
      caller.throwIfAborted();
      await write({ key, url, mode: 'cleanup', account: null });
      const cache = await open(caller);
      // A transfer operator may have released this editor and then exited
      // before logout. No attachment authorizes using that identity here.
      // Clear it under the cleanup barrier only on an explicit sign-in.
      if (cache.subject()) {
        await cache.logout();
        caller.throwIfAborted();
        signal.throwIfAborted();
      }
      return {
        ...cache.login,
        login: (hint) =>
          awaitCatalogSignal(caller, () => cache.login.login(hint)),
      };
    },
    async identify(account: string) {
      if (saved?.mode !== 'cleanup' || saved.account !== null)
        throw Error('Finish signing out before continuing.');
      await write({ key, url, mode: 'cleanup', account });
    },
    async attach(account: string) {
      if (
        saved?.mode !== 'cleanup' ||
        saved.account !== account ||
        identity?.subject() !== account
      )
        throw Error('The sync account changed.');
      await write({ key, url, mode: 'attached', account });
    },
  };
}
