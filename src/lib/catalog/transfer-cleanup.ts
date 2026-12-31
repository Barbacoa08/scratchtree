import { stationKey } from './cloud-activation';
import { uuid } from '../domain/validation';
import { exactKey, type CatalogDatabase, type Profile } from './database';
import {
  check,
  fields,
  sameProfile,
  validateProfile,
} from './transfer-validation';
import { retirementKey } from './transfer-retired';

const PREFIX = 'staging-v1:';
const BATCH = 512;

export interface Attempt {
  epoch: string;
  token: string;
  profile: Profile;
}

interface Marker extends Attempt {
  key: string;
  state: 'staging' | 'discarding';
}

// Use separate keys in the existing manifest store. Only 'active' is ever
// opened as a catalog. An unmarked generation is never a cleanup candidate.
function markers(db: CatalogDatabase) {
  return db.table<Marker, string>('manifest');
}

function stagedTables(db: CatalogDatabase) {
  return [db.headers, db.sources, db.orders, db.drafts, db.tombstones];
}

async function checkUnowned(db: CatalogDatabase, epoch: string) {
  check(
    !(await db.manifest.get(retirementKey(epoch))),
    'Protected retired catalog.',
  );
  for (const table of [db.holds, db.receipts, db.recovery])
    check(
      !(await table.where('epoch').equals(epoch).count()),
      'Protected catalog work.',
    );
}

async function exclusive<T>(
  db: CatalogDatabase,
  epoch: string,
  work: () => Promise<T>,
) {
  check(navigator.locks, 'Catalog transfer requires Web Locks.');
  return navigator.locks.request(
    db.name + ':transfer:' + epoch,
    { ifAvailable: true },
    async (lock) => {
      check(lock, 'Catalog transfer is busy.');
      return work();
    },
  );
}

// Call inside the transaction that writes the batch or publishes the manifest.
// A writer that lost ownership cannot append to a partially discarded stage.
export async function requireStage(
  db: CatalogDatabase,
  { epoch, token, profile }: Attempt,
  allowDiscarding = false,
) {
  const key = PREFIX + epoch;
  const row = await markers(db).get(key);
  check(
    row &&
      fields(row, ['key', 'epoch', 'token', 'profile', 'state']) &&
      row.key === key &&
      row.epoch === epoch &&
      exactKey(epoch) === epoch &&
      row.token === token &&
      exactKey(token) === token &&
      sameProfile(row.profile, profile) &&
      (row.state === 'staging' ||
        (allowDiscarding && row.state === 'discarding')),
    'Missing or changed catalog transfer.',
  );
  return row;
}

// One transaction deletes at most BATCH primary keys. Never materialize
// source bodies. Keep the marker until the very last row has been removed.
async function discardBatch(
  db: CatalogDatabase,
  attempt: Attempt,
  mode: 'rollback' | 'reclaim',
) {
  const { epoch } = attempt;
  return db.transaction('rw', db.tables, async () => {
    const marker = await requireStage(db, attempt, mode === 'reclaim');
    const active = await db.manifest.get('active');
    check(
      !active ||
        (active.epoch !== epoch && sameProfile(active.profile, marker.profile)),
      'Active or unrelated catalog.',
    );
    await checkUnowned(db, epoch);
    for (const table of stagedTables(db)) {
      const keys = await table
        .where('epoch')
        .equals(epoch)
        .limit(BATCH)
        .primaryKeys();
      if (!keys.length) continue;
      // A failed writer has unwound and cannot append. Explicit reclaim
      // must also fence a stale writer before deleting its first batch.
      if (mode === 'reclaim' && marker.state === 'staging')
        await markers(db).put({ ...marker, state: 'discarding' });
      await table.bulkDelete(keys);
      return false;
    }
    await markers(db).delete(marker.key);
    return true;
  });
}

export async function requireReservation(db: CatalogDatabase, id: string) {
  const row = await db
    .table<{ key: string; id: string }, string>('manifest')
    .get(stationKey);
  check(
    row &&
      fields(row, ['key', 'id']) &&
      row.key === stationKey &&
      uuid(id) &&
      row.id === id,
    'The transfer reservation changed.',
  );
}

export async function withStage<T>(
  db: CatalogDatabase,
  profile: Profile,
  guard: () => Promise<{ epoch: string } | undefined>,
  write: (attempt: Attempt) => Promise<T>,
  reservation?: string,
) {
  const epoch = crypto.randomUUID();
  const attempt = { epoch, token: crypto.randomUUID(), profile };
  return exclusive(db, epoch, async () => {
    await db.transaction('rw', db.tables, async () => {
      const active = await guard();
      check(active?.epoch !== epoch);
      // With no active catalog the first initializer owns the profile.
      // Reclaim any interrupted bootstrap before admitting another one.
      if (!active) {
        // Only the coordinated V8 transfer can use the preclaimed
        // destination. Ordinary initializers still require an empty store.
        if (reservation !== undefined)
          await requireReservation(db, reservation);
        check(
          (await markers(db).count()) === (reservation === undefined ? 0 : 1),
          'Catalog is initializing.',
        );
        // Losing the activation record must never make an existing store
        // look like a safe destination for a new empty library.
        for (const table of [...stagedTables(db), db.recovery])
          check(!(await table.count()), 'Unbound catalog data.');
      }
      await checkUnowned(db, epoch);
      for (const table of stagedTables(db))
        check(!(await table.where('epoch').equals(epoch).count()));
      await markers(db).add({
        ...attempt,
        key: PREFIX + epoch,
        state: 'staging',
      });
    });
    try {
      return await write(attempt);
    } catch (error) {
      // Roll back this writer's own failed import only. A lost publication
      // reply, quota failure, or ownership change must preserve the cause.
      try {
        while (!(await discardBatch(db, attempt, 'rollback'))) {
          // Each batch checks this writer's ownership again.
        }
      } catch {
        // Any unfinished cleanup can be retried explicitly after reopening.
      }
      throw error;
    }
  });
}

// Publication and marker deletion must commit in the same transaction.
export async function finishStage(db: CatalogDatabase, attempt: Attempt) {
  const marker = await requireStage(db, attempt);
  await markers(db).delete(marker.key);
}

export async function stagedTransfers(
  db: CatalogDatabase,
  afterEpoch = '',
): Promise<Attempt[]> {
  if (afterEpoch) check(exactKey(afterEpoch) === afterEpoch);
  const rows = await markers(db)
    .where('key')
    .between(PREFIX + afterEpoch, PREFIX + '\uffff', false, false)
    .limit(64)
    .toArray();
  return rows.map(({ key, epoch, token, profile }) => {
    check(
      key === PREFIX + epoch && exactKey(epoch) === epoch,
      'Invalid transfer marker.',
    );
    return { epoch, token, profile };
  });
}

// Explicitly reclaim one batch of one abandoned transfer. Call again with
// the same attempt until true. Only use in a shared Web Locks domain. Separate
// WKWebView processes require an independently established single owner.
export function reclaimStagedTransfer(db: CatalogDatabase, selected: Attempt) {
  const attempt = structuredClone(selected);
  check(exactKey(attempt.epoch) === attempt.epoch);
  return exclusive(db, attempt.epoch, () =>
    discardBatch(db, attempt, 'reclaim'),
  );
}

// Startup must already own the editor. Web Locks and the transaction checks
// fence a live importer, even if another connection bypasses that editor.
export async function reclaimInterruptedTransfers(
  db: CatalogDatabase,
  profile: Profile,
) {
  const captured = structuredClone(profile);
  validateProfile(captured);
  let cursor = '';
  for (;;) {
    const page = await stagedTransfers(db, cursor);
    if (!page.length) return;
    for (const attempt of page) {
      check(
        sameProfile(captured, attempt.profile),
        'Unrelated catalog transfer.',
      );
      while (!(await reclaimStagedTransfer(db, attempt))) {
        // Reacquire the lock and check the marker again between batches.
      }
      cursor = attempt.epoch;
    }
  }
}
