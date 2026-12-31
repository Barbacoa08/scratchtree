import {
  exactKey,
  type Binding,
  type CatalogDatabase,
  type Profile,
} from './database';
import { verifyManifest } from './session';
import { exportRetiredLibrary, previewLibrary } from './transfer';
import { stagedTransfers } from './transfer-cleanup';
import {
  beginPrune,
  finishPrune,
  pendingPrune,
  pruneCandidate,
  retiredLibraries,
  retirementKey,
} from './transfer-retired';
import { check, sameProfile, validateProfile } from './transfer-validation';

const BATCH = 512;
type Marker = Awaited<ReturnType<typeof beginPrune>>;

function standalone(input: Profile) {
  const profile = structuredClone(input);
  validateProfile(profile);
  check(profile.kind === 'local', 'Only local catalogs have rollback copies.');
  return profile;
}

async function guard(
  db: CatalogDatabase,
  profile: Profile,
  expected?: Binding,
) {
  const current = await db.manifest.get('active');
  check(
    current &&
      sameProfile(current.profile, profile) &&
      (!expected ||
        (current.epoch === expected.epoch &&
          current.revision === expected.revision)) &&
      exactKey(current.epoch) === current.epoch &&
      !(await db.manifest.get(retirementKey(current.epoch))),
    'Active catalog changed.',
  );
  verifyManifest(current, profile);
  check(!(await db.holds.count()), 'Outstanding catalog work.');
  check(!(await stagedTransfers(db)).length, 'Catalog transfer in progress.');
}

// Every batch verifies the same authorization in its own transaction.
// A concurrent resume cannot retarget this loop to a later removal.
async function drain(
  db: CatalogDatabase,
  marker: Marker,
  signal?: AbortSignal,
) {
  const { epoch, profile } = marker;
  for (;;) {
    signal?.throwIfAborted();
    if (!db.isOpen()) return;
    const done = await db.transaction('rw', db.tables, async () => {
      const current = await pendingPrune(db, profile);
      if (!current) return true;
      check(
        JSON.stringify(current) === JSON.stringify(marker),
        'Retired catalog changed.',
      );
      await guard(db, profile);
      for (const table of [
        db.headers,
        db.sources,
        db.orders,
        db.drafts,
        db.tombstones,
        db.recovery,
        db.receipts,
      ]) {
        const keys = await table
          .where('epoch')
          .equals(epoch)
          .limit(BATCH)
          .primaryKeys();
        if (!keys.length) continue;
        await table.bulkDelete(keys);
        return false;
      }
      await finishPrune(db, marker);
      return true;
    });
    if (done) return;
  }
}

// The caller supplies the independently reopened saved file. Neither a
// download link nor a checksum supplied by the caller proves it was saved.
export async function pruneRetiredLibrary(
  db: CatalogDatabase,
  input: Profile,
  active: Binding,
  oldest: Binding,
  saved: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  assertActive?: () => void,
) {
  const profile = standalone(input);
  const expected = { epoch: active.epoch, revision: active.revision };
  const selected = { epoch: oldest.epoch, revision: oldest.revision };
  const { original, latest } = await db.transaction(
    'r',
    db.tables,
    async () => {
      await guard(db, profile, expected);
      const { row, latest } = await pruneCandidate(db, profile, selected);
      return { original: row.checksum, latest };
    },
  );
  const { checksum } = await previewLibrary(saved, profile);
  check(
    checksum === original,
    'The saved backup does not match the oldest copy.',
  );
  // Read both immutable generations to their final frame. Never remove
  // the oldest copy if the latest rollback cannot be exported intact.
  for (const copy of [selected, latest])
    for await (const _chunk of exportRetiredLibrary(db, profile, copy)) {
      // Verify the recorded checksum, counts, and journal without buffering.
    }
  const marker = await db.transaction('rw', db.tables, async () => {
    await guard(db, profile, expected);
    assertActive?.();
    const approved = await beginPrune(db, profile, selected, checksum, latest);
    assertActive?.();
    return approved;
  });
  await drain(db, marker);
}

// Startup never selects a new candidate. Only finish an explicit removal
// whose original retirement marker was atomically replaced by a prune marker.
export async function resumeRetiredPrune(
  db: CatalogDatabase,
  input: Profile,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const profile = standalone(input);
  const marker = await db.transaction('r', db.manifest, async () => {
    const pending = await pendingPrune(db, profile);
    if (pending) await retiredLibraries(db, profile);
    return pending;
  });
  if (!marker) return false;
  await drain(db, marker, signal);
  return true;
}
