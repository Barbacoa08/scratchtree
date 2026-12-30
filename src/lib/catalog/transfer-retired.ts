import {
  exactKey,
  type Binding,
  type CatalogDatabase,
  type Manifest,
  type Profile,
} from './database';
import { check, fields, integer, sameProfile } from './transfer-validation';

// Retired generations are never eligible for staging cleanup.
// Preserving the original manifest keeps its exact receipts, recovery, and
// generation intact without copying another library into the same store.
const PREFIX = 'retired-v1:';
interface Retirement {
  key: string;
  manifest: Manifest;
  checksum: string;
  retiredAt: number;
  ordinal: number;
}
// Preserve absolute retirement order without rewriting every survivor.
// The first explicit removal creates this cursor. The matching retirement
// key remains occupied even if cleanup is interrupted after its first batch.
const CURSOR = 'retirement-order-v1';
interface Cursor {
  key: typeof CURSOR;
  first: number;
  pending: string | null;
}
interface Pruning extends Binding {
  key: string;
  state: 'pruning';
  ordinal: number;
  checksum: string;
  successor: string;
  profile: Profile;
}
function cursors(db: CatalogDatabase) {
  return db.table<Cursor, string>('manifest');
}

async function cursor(db: CatalogDatabase): Promise<Cursor> {
  const row = await cursors(db).get(CURSOR);
  if (!row) return { key: CURSOR, first: 0, pending: null };
  check(
    fields(row, ['key', 'first', 'pending']) &&
      row.key === CURSOR &&
      integer(row.first) &&
      (row.pending === null || exactKey(row.pending) === row.pending),
    'Invalid retirement order.',
  );
  return row;
}

export type RetiredLibrary = Omit<
  Manifest,
  'key' | 'groups' | 'undoDeleteIds'
> & {
  retiredAt: number;
};

function records(db: CatalogDatabase) {
  return db.table<Retirement | Pruning, string>('manifest');
}
function all(db: CatalogDatabase) {
  return records(db).where('key').startsWith(PREFIX);
}
export function retirementKey(epoch: string) {
  return PREFIX + epoch;
}

// Always inside the publication transaction. Only a previously validated
// standalone generation can be retained as a rollback source.
export async function retire(
  db: CatalogDatabase,
  manifest: Manifest,
  checksum: string,
) {
  check(manifest.profile.kind === 'local');
  const ordinal = (await cursor(db)).first + (await all(db).count());
  check(integer(ordinal));
  await records(db).add({
    key: retirementKey(manifest.epoch),
    manifest,
    checksum,
    retiredAt: Date.now(),
    ordinal,
  });
}

function verify(
  row: Retirement | Pruning | undefined,
  profile: Profile,
): asserts row is Retirement {
  check(
    row &&
      'manifest' in row &&
      fields(row, ['key', 'manifest', 'checksum', 'retiredAt', 'ordinal']) &&
      row.manifest.key === 'active' &&
      profile.kind === 'local' &&
      sameProfile(row.manifest.profile, profile) &&
      row.key === retirementKey(exactKey(row.manifest.epoch)) &&
      integer(row.manifest.revision) &&
      integer(row.retiredAt) &&
      integer(row.ordinal) &&
      typeof row.checksum === 'string' &&
      /^[0-9a-f]{64}$/.test(row.checksum),
    'Invalid retired catalog.',
  );
}

export async function retirement(
  db: CatalogDatabase,
  profile: Profile,
  expected: Binding,
) {
  const row = await records(db).get(retirementKey(expected.epoch));
  verify(row, profile);
  check(
    row.manifest.epoch === expected.epoch &&
      row.manifest.revision === expected.revision,
    'Retired catalog changed.',
  );
  return row;
}

export async function retiredLibraries(
  db: CatalogDatabase,
  profile: Profile,
): Promise<RetiredLibrary[]> {
  return (await retirementStatus(db, profile)).copies;
}
export async function retirementStatus(db: CatalogDatabase, profile: Profile) {
  const captured = structuredClone(profile);
  check(captured.kind === 'local', 'Only local catalogs have rollback copies.');
  return db.transaction('r', db.manifest, async () => {
    const { first, pending } = await cursor(db);
    const prune = pending ? await pendingPrune(db, captured) : undefined;
    // Read one marker at a time. A retired manifest can include many group
    // members and deleted IDs, none of which a list of copies needs to retain.
    const result: { ordinal: number; summary: RetiredLibrary }[] = [];
    await all(db).each((row) => {
      if (row.key === prune?.key) return;
      verify(row, captured);
      const {
        key: _key,
        groups: _groups,
        undoDeleteIds: _ids,
        ...summary
      } = row.manifest;
      result.push({
        ordinal: row.ordinal,
        summary: { ...summary, retiredAt: row.retiredAt },
      });
    });
    const copies = result
      .sort((a, b) => b.ordinal - a.ordinal)
      .map(({ ordinal, summary }, i) => {
        check(
          ordinal === first + (prune ? 1 : 0) + result.length - i - 1,
          'Invalid retirement order.',
        );
        return summary;
      });
    check(
      !prune || copies.at(-1)?.epoch === prune.successor,
      'Missing rollback copy.',
    );
    return { copies, cleanupPending: !!prune };
  });
}

// Bind eligibility before reading a file, then recheck in the commit transaction.
export async function pruneCandidate(
  db: CatalogDatabase,
  profile: Profile,
  selected: Binding,
) {
  const order = await cursor(db);
  check(!order.pending, 'A removal is already in progress.');
  const copies = await retiredLibraries(db, profile);
  const oldest = copies.at(-1),
    successor = copies.at(-2);
  check(
    successor &&
      oldest?.epoch === selected.epoch &&
      oldest.revision === selected.revision,
    'Only the oldest copy can be removed. Keep the latest rollback copy.',
  );
  const row = await retirement(db, profile, selected);
  const { epoch, revision } = copies[0];
  const { checksum } = await retirement(db, profile, copies[0]);
  return { order, row, successor, latest: { epoch, revision, checksum } };
}

export async function beginPrune(
  db: CatalogDatabase,
  profile: Profile,
  selected: Binding,
  checksum: string,
  verifiedLatest: Binding & { checksum: string },
) {
  const { order, row, successor, latest } = await pruneCandidate(
    db,
    profile,
    selected,
  );
  check(
    latest.epoch === verifiedLatest.epoch &&
      latest.revision === verifiedLatest.revision &&
      latest.checksum === verifiedLatest.checksum,
    'The latest rollback copy changed.',
  );
  check(
    row.checksum === checksum,
    'The saved backup does not match the oldest copy.',
  );
  const marker: Pruning = {
    key: row.key,
    state: 'pruning',
    ordinal: row.ordinal,
    epoch: selected.epoch,
    revision: selected.revision,
    checksum,
    profile,
    successor: successor.epoch,
  };
  await records(db).put(marker);
  await cursors(db).put({ ...order, pending: marker.epoch });
  return marker;
}

export async function pendingPrune(db: CatalogDatabase, profile: Profile) {
  const { first, pending } = await cursor(db);
  if (!pending) return;
  const row = await records(db).get(retirementKey(pending));
  check(
    row &&
      'state' in row &&
      row.state === 'pruning' &&
      fields(row, [
        'key',
        'state',
        'ordinal',
        'epoch',
        'revision',
        'checksum',
        'profile',
        'successor',
      ]) &&
      row.key === retirementKey(pending) &&
      row.epoch === pending &&
      row.ordinal === first &&
      integer(row.revision) &&
      profile.kind === 'local' &&
      sameProfile(row.profile, profile) &&
      typeof row.checksum === 'string' &&
      /^[0-9a-f]{64}$/.test(row.checksum) &&
      row.successor !== pending &&
      exactKey(row.successor) === row.successor &&
      (await records(db)
        .where('key')
        .equals(retirementKey(row.successor))
        .count()),
    'Invalid retirement cleanup.',
  );
  return row;
}

// Only after every table has been drained and pendingPrune was rechecked
// in this transaction. Never reuse an ordinal after a removal.
export async function finishPrune(db: CatalogDatabase, marker: Pruning) {
  const first = marker.ordinal + 1;
  check(integer(first));
  await records(db).delete(marker.key);
  await cursors(db).put({ key: CURSOR, first, pending: null });
}
