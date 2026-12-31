// Explicit test-profile handoff only. The caller closes the editor and signs
// out through PersistentSession first. Neither operation opens a cloud cache.
import { uuid } from '../domain/validation';
import {
  activeCatalog,
  readLedger,
  replaceLedger,
  updateLedger,
} from './cloud-journal';
import { validCatalogAccount } from './cloud-protocol';
import type { Binding, CatalogDatabase, Manifest } from './database';
import { reclaimInterruptedTransfers, stageLibrary } from './transfer';
import { check, fields } from './transfer-validation';
import {
  restoreProfile,
  withDetachedProfile,
  verifyCopy,
  type DetachedSource,
} from './profile-transfer-v8';

export interface ProfileTransfer {
  /** The verified Dexie subject, before V8 derives its private library ID. */
  account: string;
  sourceName: string;
  signal: AbortSignal;
}

const profile = { kind: 'local' } as const;
const key = 'profile-transfer-v8-v1';
interface Origin {
  key: typeof key;
  source: string;
  epoch: string;
}

async function withSource<T>(
  db: CatalogDatabase,
  { account, sourceName, signal }: ProfileTransfer,
  work: (source: DetachedSource) => Promise<T>,
) {
  signal.throwIfAborted();

  check(
    validCatalogAccount(account) && navigator.locks,
    'A catalog account and Web Locks are required.',
  );

  return navigator.locks.request(db.name + ':catalog-sync', { signal }, () =>
    withDetachedProfile(sourceName, account, signal, work),
  );
}
async function origin(
  db: CatalogDatabase,
  m: Manifest,
  source: DetachedSource,
  account: string,
) {
  const row = await db.table<Origin, string>('manifest').get(key);
  check(
    row &&
      fields(row, ['key', 'epoch', 'source']) &&
      row.key === key &&
      uuid(row.epoch) &&
      row.source === source.stamp,
    'The original V8 profile changed.',
  );
  const ledger = await readLedger(db, account, m);
  check(ledger, 'Missing catalog account.');
  return { row, ledger };
}

export function transferV8Profile(
  db: CatalogDatabase,
  options: ProfileTransfer,
): Promise<Manifest> {
  const { account, signal } = options;
  return withSource(db, options, async (source) => {
    const current = await db.manifest.get('active');
    if (current) {
      // A reply may have been lost after the atomic publication. Only
      // acknowledge that original copy, never replace a newer generation.
      const m = await activeCatalog(db);
      const { row } = await origin(db, m, source, account);
      check(
        m.epoch === row.epoch && m.revision === 0,
        'Catalog changed after transfer.',
      );
      await verifyCopy(db, m, source.transfer);
      source.check();
      return m;
    }
    await reclaimInterruptedTransfers(db, profile);
    const {
      backup: {
        library: { items, groups },
        device,
      },
      purges,
    } = source.transfer;
    return stageLibrary(
      db,
      profile,
      {
        items,
        ...(groups && { groups }),
        ...device,
        purges: purges.map(({ id, purgedAt }) => ({ id, purgedAt })),
      },
      null,
      async (m) => {
        source.check();
        await replaceLedger(
          db,
          undefined,
          updateLedger(account, m, null, null),
          signal,
        );
        await db
          .table<Origin, string>('manifest')
          .add({ key, source: source.stamp, epoch: m.epoch });
        source.check();
      },
    );
  });
}

export function rollbackV8Profile(
  db: CatalogDatabase,
  options: ProfileTransfer & { targetName: string; expected: Binding },
): Promise<void> {
  const {
    account,
    sourceName,
    targetName,
    expected: { epoch, revision },
  } = options;
  return withSource(db, options, async (source) => {
    check(targetName !== sourceName, 'Choose a separate V8 destination.');
    return db.transaction('r', db.tables, async (lock) => {
      const m = await activeCatalog(db);
      check(m.epoch === epoch && m.revision === revision, 'Catalog changed.');
      const { row, ledger } = await origin(db, m, source, account);
      check(
        !ledger.pending && (row.epoch === m.epoch || ledger.baseline),
        'Resolve outstanding catalog sync before rollback.',
      );
      await restoreProfile(db, m, targetName, source, () => {
        source.check();
        check(lock.active, 'Catalog changed during rollback.');
      });
    });
  });
}
