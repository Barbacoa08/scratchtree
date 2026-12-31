// Explicit test-profile handoff only. The caller closes the editor and signs
// out through PersistentSession first. Neither operation opens a cloud cache.
import { readV8Profile } from './export-v8';
import { requireReservation } from './transfer-cleanup';
import { disposableV8, storeTransferCompanion } from './profile-marker';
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
  emptyDestination,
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
  options: ProfileTransfer & { expectedSource?: string; reservation?: string },
): Promise<Manifest> {
  const { account, signal, sourceName, expectedSource, reservation } = options;
  return withSource(db, options, async (source) => {
    check(
      expectedSource === undefined || expectedSource === source.stamp,
      'The reviewed V8 profile changed.',
    );
    const current = await db.manifest.get('active');
    if (current) {
      // A reply may have been lost after the atomic publication. Only
      // acknowledge that original copy, never replace a newer generation.
      async function validateCopy() {
        if (reservation !== undefined)
          await requireReservation(db, reservation);
        const m = await activeCatalog(db);
        const { row } = await origin(db, m, source, account);
        check(
          m.epoch === row.epoch && m.revision === 0,
          'Catalog changed after transfer.',
        );
        return { m, row };
      }
      // A paged export can outlive an IndexedDB transaction. Verify the
      // snapshot first, then pin that same generation for the receipt.
      const recheck = await verifyCopy(
        db,
        (await validateCopy()).m,
        source.transfer,
      );
      return db.transaction('rw', db.tables, async () => {
        const { m, row } = await validateCopy();
        await recheck();
        source.check();
        // An earlier transfer may predate editor companion records.
        await storeTransferCompanion(
          db,
          sourceName,
          account,
          source.stamp,
          row.epoch,
        );
        source.check();
        return m;
      });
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
        if (reservation !== undefined)
          await requireReservation(db, reservation);
        await replaceLedger(
          db,
          undefined,
          updateLedger(account, m, null, null),
          signal,
        );
        await db
          .table<Origin, string>('manifest')
          .add({ key, source: source.stamp, epoch: m.epoch });
        await storeTransferCompanion(
          db,
          sourceName,
          account,
          source.stamp,
          m.epoch,
        );
        source.check();
      },
      undefined,
      reservation,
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
    check(disposableV8(targetName), 'Select a disposable V8 profile.');
    async function validate() {
      source.check();
      const m = await activeCatalog(db);
      check(m.epoch === epoch && m.revision === revision, 'Catalog changed.');
      const { row, ledger } = await origin(db, m, source, account);
      check(
        !ledger.pending && (row.epoch === m.epoch || ledger.baseline),
        'Resolve outstanding catalog sync before rollback.',
      );
      return { m, row };
    }
    // A failed transaction in a fresh V8 database can leave its empty schema
    // behind. Reserve the exact disposable name before creating it. A name
    // reservation never confirms a rollback or authorizes an overwrite.
    async function remember(row: Origin) {
      for (const name of [sourceName, targetName]) {
        await storeTransferCompanion(
          db,
          sourceName,
          account,
          source.stamp,
          row.epoch,
          name,
        );
      }
      source.check();
    }
    // Keep the long paged read outside the write lock. Recheck the exact
    // manifest, outstanding work, and archives inside it before copying.
    const copy = await readV8Profile(db, (await validate()).m);
    const fresh = await emptyDestination(targetName);
    if (fresh)
      await db.transaction('rw', db.tables, async () => {
        const { row } = await validate();
        await remember(row);
      });
    return db.transaction('rw', db.tables, async (lock) => {
      const { m, row } = await validate();
      await restoreProfile(db, m, targetName, copy, source, () => {
        source.check();
        check(lock.active, 'Catalog changed during rollback.');
      });
      if (!fresh) await remember(row);
    });
  });
}
