// Synthetic workspace recovery is separate from the catalog transfer stream.
// The latter must refuse outstanding commands, even when their text is needed.
import { uuid } from '../domain/validation';
import { acquireEditor } from '../platform/editor-lock';
import type { RecoveryRecord } from '../sync/backup';
import { canonicalJson } from '../sync/intents';
import {
  exactKey,
  indexHeader,
  type CatalogDatabase,
  type Profile,
  type Receipt,
  type Recovery,
  type Reservation,
  type SnapshotHeader,
} from './database';
import { checkCommand, verifyManifest } from './session';
import {
  check,
  fields,
  integer,
  TransferValidation,
  validateProfile,
} from './transfer-validation';

export interface WindowRecovery {
  bound: SnapshotHeader;
  holds: Reservation[];
  recovery: Recovery[];
  conflicts: Receipt[];
}

function tables(db: CatalogDatabase) {
  return [db.manifest, db.holds, db.receipts, db.recovery];
}

// Read only the active generation. Preserve the original commands for export
// even when an inconsistent receipt or a full recovery archive blocks repair.
async function inspect(
  db: CatalogDatabase,
  bound: SnapshotHeader,
): Promise<WindowRecovery> {
  const { epoch } = bound;
  const holds = await db.holds.where('epoch').equals(epoch).toArray();
  const recovery = await db.recovery.where('epoch').equals(epoch).toArray();
  recovery.sort((a, b) => (a.index ?? -1) - (b.index ?? -1));
  const receipts = await db.receipts.bulkGet(
    holds.map(({ id }) => [epoch, id]),
  );
  return {
    bound,
    holds,
    recovery,
    conflicts: receipts.filter((row): row is Receipt => !!row),
  };
}

export function exportWindowRecovery(db: CatalogDatabase, profile: Profile) {
  const identity = structuredClone(profile);
  validateProfile(identity);
  return db.transaction('r', tables(db), async () => {
    const active = await db.manifest.get('active');
    verifyManifest(active, identity);
    return inspect(db, indexHeader(active));
  });
}

// Reject unknown input before reducing a complete command to a source record.
function recoveryRecord(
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

// Confirm only the exact export. This archives sources without replaying old
// commands. One transaction fences the earlier writer and preserves drafts.
export async function archiveWindowRecovery(
  db: CatalogDatabase,
  profile: Profile,
  reviewed: WindowRecovery,
) {
  const identity = structuredClone(profile);
  validateProfile(identity);
  const expected = canonicalJson(reviewed);
  const release = await acquireEditor(new AbortController().signal);
  if (!release) throw Error('Scratchtree is open in another tab.');
  try {
    return await db.transaction('rw', tables(db), async () => {
      const active = await db.manifest.get('active');
      verifyManifest(active, identity);
      const current = await inspect(db, indexHeader(active));
      // A new reservation alone does not advance the manifest revision.
      check(
        current.holds.length && canonicalJson(current) === expected,
        'The interrupted work changed. Review a fresh recovery export.',
      );
      const { bound, holds, recovery, conflicts } = current;
      check(
        !conflicts.length &&
          recovery.length === (active.recovery ?? 0) &&
          recovery.every(
            (row, i) => row.index === i && row.id === row.record.id,
          ),
        'Inconsistent recovery records. Keep the export.',
      );
      const validator = new TransferValidation({ undoDeleteIds: [] });
      for (const row of recovery) validator.accept(['recovery', row.record]);
      const records = holds.map((hold) => {
        const record = recoveryRecord(hold, bound);
        validator.accept(['recovery', record]);
        return record;
      });
      let index = recovery.length;
      for (const record of records) {
        await db.recovery.add({
          epoch: bound.epoch,
          index: index++,
          record,
          id: record.id,
        });
        await db.holds.delete([bound.epoch, record.id]);
      }
      active.recovery = index;
      active.revision++;
      verifyManifest(active, identity);
      await db.manifest.put(active);
      return active;
    });
  } finally {
    await release();
  }
}
