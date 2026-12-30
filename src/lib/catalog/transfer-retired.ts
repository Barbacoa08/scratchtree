import {
  exactKey,
  type Binding,
  type CatalogDatabase,
  type Manifest,
  type Profile,
} from './database';
import { check, fields, integer, sameProfile } from './transfer-validation';

// These markers are terminal. They are never eligible for staging cleanup.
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
export type RetiredLibrary = Omit<
  Manifest,
  'key' | 'groups' | 'undoDeleteIds'
> & {
  retiredAt: number;
};

function records(db: CatalogDatabase) {
  return db.table<Retirement, string>('manifest');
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
  await records(db).add({
    key: retirementKey(manifest.epoch),
    manifest,
    checksum,
    retiredAt: Date.now(),
    ordinal: await all(db).count(),
  });
}

function verify(
  row: Retirement | undefined,
  profile: Profile,
): asserts row is Retirement {
  check(
    row &&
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
  const captured = structuredClone(profile);
  check(captured.kind === 'local', 'Only local catalogs have rollback copies.');
  // Read one marker at a time. A retired manifest can include many group
  // members and deleted IDs, none of which a list of copies needs to retain.
  const result: { ordinal: number; summary: RetiredLibrary }[] = [];
  await all(db).each((row) => {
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
  return result
    .sort((a, b) => b.ordinal - a.ordinal)
    .map(({ ordinal, summary }, i) => {
      check(ordinal === result.length - i - 1, 'Invalid retirement order.');
      return summary;
    });
}
