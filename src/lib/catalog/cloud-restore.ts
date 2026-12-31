import type { CatalogDatabase, Manifest } from './database';
import {
  activeCatalog,
  equal,
  readLedger,
  replaceLedger,
  updateLedger,
  type Ledger,
} from './cloud-journal';
import {
  validCatalogAccount,
  type SharedCatalog,
  type Head,
} from './cloud-protocol';
import { check } from './transfer-validation';
import { reclaimInterruptedTransfers, stageLibrary } from './transfer';
import type { AdoptCatalog } from './cloud-local';

const replacementKey = 'catalog-replacement-v1';

// Notice, local safety copy, and new shared baseline commit together.
// A late dismissal must never acknowledge a second replacement.
export async function replacementNotice(
  db: CatalogDatabase,
  epoch?: string,
  previous?: string,
) {
  const table = db.table<
    { epoch: string; previous: string; reason: 'remote' | 'conflict' },
    string
  >('manifest');
  const row = await table.get(replacementKey);
  if (!row || !epoch || row.epoch !== epoch || row.previous !== previous)
    return;
  return {
    conflict: row.reason === 'conflict',
    async dismiss() {
      await db.transaction('rw', table, async () => {
        if (equal(await table.get(replacementKey), row))
          await table.delete(replacementKey);
      });
    },
  };
}

const reviewAgain = 'Sync changed. Review the backup again.';
const keys = ['catalog-account-v1', 'catalog-session-v1'];

// Read no credentials and do not acquire a network session. A detached device
// retains its binding, even when the backup came from a different library.
export async function reviewRestoreBinding(
  db: CatalogDatabase,
  expected: Manifest,
) {
  const table = db.table<
    Ledger | { mode: string; account: string | null },
    string
  >('manifest');
  const [account, session] = await table.bulkGet(keys);
  const ledger =
    account && validCatalogAccount(account.account)
      ? await readLedger(db, account.account, expected)
      : undefined;
  check(
    account === undefined || (ledger && equal(ledger, account)),
    reviewAgain,
  );
  check(
    session === undefined ||
      (session &&
        'mode' in session &&
        session.mode === 'attached' &&
        ledger &&
        session.account === ledger.account),
    'Finish signing in or signing out before restoring a backup.',
  );
  return {
    shared: !!(ledger?.baseline || ledger?.pending || ledger?.replacing),
    pending: !!ledger?.pending,
    async activate(next: Manifest) {
      // Runs inside activation, along with the verified local safety copy.
      const before = await activeCatalog(db);
      const [link, marker] = await table.bulkGet(keys);
      check(
        equal(before, expected) &&
          equal(account, link) &&
          equal(session, marker),
        reviewAgain,
      );
      if (!ledger) return;
      // A replacement supersedes unsent automatic cleanup. If cleanup already
      // won, the unchanged baseline forces conflict handling on the next pull.
      const pending =
        ledger.maintenanceRevision === undefined ? ledger.pending : null;
      await replaceLedger(
        db,
        ledger,
        {
          ...updateLedger(
            ledger.account,
            next,
            ledger.baseline,
            pending,
            !!(ledger.baseline || ledger.pending || ledger.replacing),
          ),
          ...(pending && { priorUpload: true as const }),
        },
        new AbortController().signal,
        undefined,
        { cancelledMaintenance: true },
      );
    },
  };
}

// A stale edit or a losing replacement cannot be replayed onto another
// generation. The previous local generation keeps its own drafts, recovery,
// and unsent notes. Only the new shared contents enter the new generation.
export async function adoptReplacement(
  db: CatalogDatabase,
  m: Manifest,
  link: Ledger,
  remote: { data: SharedCatalog; bytes: Uint8Array },
  head: Head,
  signal: AbortSignal,
  adopt: AdoptCatalog,
) {
  const { items, purges, groups } = remote.data;
  const profile = { kind: 'local' } as const;
  await reclaimInterruptedTransfers(db, profile);
  signal.throwIfAborted();
  await stageLibrary(
    db,
    profile,
    { items, purges, ...(groups && { groups }), drafts: [], undoDeleteIds: [] },
    m,
    async (next) => {
      await db.table('manifest').put({
        key: replacementKey,
        epoch: next.epoch,
        previous: m.epoch,
        reason: link.replacing ? 'conflict' : 'remote',
      });
      await replaceLedger(
        db,
        link,
        updateLedger(link.account, next, head, null),
        signal,
        { proposal: head, bytes: remote.bytes },
      );
    },
    adopt,
  );
}
