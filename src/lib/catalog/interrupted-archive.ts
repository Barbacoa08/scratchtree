import { uuid } from '../domain/validation';
import type { RecoveryRecord } from '../sync/backup';
import { canonicalJson } from '../sync/intents';
import {
  exactKey,
  type CatalogDatabase,
  type Profile,
  type Reservation,
  type SnapshotHeader,
} from './database';
import { checkCommand, verifyManifest } from './session';
import {
  check,
  fields,
  integer,
  sameProfile,
  validateProfile,
} from './transfer-validation';

// Reject unknown input before reducing a complete command to a source record.
export function recoveryRecord(
  hold: Reservation,
  current: SnapshotHeader,
): RecoveryRecord {
  const { command } = hold;
  const queued = Object.hasOwn(hold, 'queuedAt');
  const error = 'Inconsistent interrupted command. Keep the export.';
  check(
    fields(hold, ['epoch', 'id', 'command', ...(queued ? ['queuedAt'] : [])]) &&
      fields(command, ['id', 'at', 'bound', 'change']),
    error,
  );
  const { bound, change } = command;
  check(
    fields(bound, ['profile', 'epoch', 'revision', 'sequence']) &&
      hold.id === exactKey(command.id) &&
      hold.epoch === current.epoch &&
      bound.epoch === current.epoch &&
      fields(bound.profile, Object.keys(current.profile)) &&
      canonicalJson(bound.profile) === canonicalJson(current.profile) &&
      integer(bound.revision) &&
      bound.revision <= current.revision &&
      integer(bound.sequence) &&
      bound.sequence <= bound.revision &&
      bound.sequence <= current.sequence &&
      current.sequence - bound.sequence <= current.revision - bound.revision,
    error,
  );
  let source: { id: string; markdown: string };
  if (change?.kind === 'edit') {
    check(
      !queued &&
        fields(change, ['kind', 'id', 'markdown', 'draft', 'version']) &&
        fields(change.draft, ['key', 'revision']) &&
        integer(change.version) &&
        change.version <= bound.revision,
      error,
    );
    source = change;
  } else {
    check(
      change?.kind === 'capture' && fields(change, ['kind', 'request']),
      error,
    );
    const { request } = change;
    check(
      (!queued || integer(hold.queuedAt)) &&
        fields(request, ['location', 'id', 'markdown', 'draft']) &&
        fields(request.draft, ['key', 'revision']) &&
        fields(request.location, ['scope', 'itemId']) &&
        (request.location.scope === 'live' ||
          request.location.scope === 'trash') &&
        (request.location.itemId === null || uuid(request.location.itemId)),
      error,
    );
    source = request;
  }
  checkCommand(command);
  return {
    id: hold.id,
    kind: 'source',
    reason: 'unknown',
    recordedAt: hold.queuedAt ?? command.at,
    originEpoch: current.epoch,
    itemId: source.id,
    markdown: source.markdown,
  };
}

// Append-only device records survive replacement and retirement cleanup.
// They have no authority to replay a command or change the portable backup.
const PREFIX = 'interrupted-work-v1:';
interface Entry {
  key: string;
  bound: SnapshotHeader;
  hold: Reservation;
}

function entries(db: CatalogDatabase) {
  return db.table<Entry, string>('manifest');
}

const keyOf = (hold: Reservation) => PREFIX + hold.epoch + ':' + hold.id;

// Both checks and inserts run in the transaction that retires the holds.
// Reject duplicate archive entries even when a later batch fits normally.
export async function requireUnarchived(
  db: CatalogDatabase,
  holds: Reservation[],
) {
  const duplicate = await entries(db)
    .where('key')
    .anyOf(holds.map(keyOf))
    .limit(1)
    .primaryKeys();
  check(!duplicate.length, 'Duplicate interrupted command.');
}

export function appendInterrupted(
  db: CatalogDatabase,
  bound: SnapshotHeader,
  hold: Reservation,
) {
  return entries(db).add({ key: keyOf(hold), bound, hold });
}

function archiveCount(db: CatalogDatabase, profile: Profile) {
  return db.transaction('r', db.manifest, async () => {
    verifyManifest(await db.manifest.get('active'), profile);
    return entries(db).where('key').startsWith(PREFIX).count();
  });
}

export async function hasInterruptedArchive(
  db: CatalogDatabase,
  profile: Profile,
) {
  const identity = structuredClone(profile);
  validateProfile(identity);
  return (await archiveCount(db, identity)) > 0;
}

export function exportInterruptedArchive(
  db: CatalogDatabase,
  profile: Profile,
): AsyncGenerator<Uint8Array> {
  const identity = structuredClone(profile);
  validateProfile(identity);
  return stream();

  async function* stream() {
    const count = await archiveCount(db, identity);
    check(count, 'No interrupted work to export.');
    const encoder = new TextEncoder();
    yield encoder.encode(
      '{"format":"scratchtree-interrupted-archive","version":1,"entries":[',
    );
    let cursor = PREFIX;
    // Never keep a transaction open across the file writer or buffer older
    // commands. An append during export invalidates the incomplete file.
    for (let i = 0; i < count; i++) {
      const row = await db.transaction('r', db.manifest, async () => {
        verifyManifest(await db.manifest.get('active'), identity);
        return entries(db)
          .where('key')
          .between(cursor, PREFIX + '\uffff', false, false)
          .first();
      });
      check(
        row &&
          fields(row, ['key', 'bound', 'hold']) &&
          row.key === keyOf(row.hold) &&
          fields(row.bound, ['epoch', 'profile', 'revision', 'sequence']) &&
          uuid(row.bound.epoch) &&
          integer(row.bound.revision) &&
          integer(row.bound.sequence) &&
          sameProfile(row.bound.profile, identity),
        'Invalid interrupted archive.',
      );
      const { key, bound, hold } = row;
      recoveryRecord(hold, bound);
      cursor = key;
      yield encoder.encode((i ? ',' : '') + JSON.stringify({ bound, hold }));
    }
    check(
      (await archiveCount(db, identity)) === count,
      'Interrupted work changed. Try exporting again.',
    );
    yield encoder.encode(']}');
  }
}
