// Synthetic workspace recovery is separate from the catalog transfer stream.
// The latter must refuse outstanding commands, even when their text is needed.
import { acquireEditor } from '../platform/editor-lock';
import { canonicalJson } from '../sync/intents';
import {
  indexHeader,
  type CatalogDatabase,
  type Profile,
  type Receipt,
  type Recovery,
  type Reservation,
  type SnapshotHeader,
} from './database';
import { verifyManifest } from './session';
import {
  appendInterrupted,
  recoveryRecord,
  requireUnarchived,
} from './interrupted-archive';
import {
  check,
  fields,
  RecoveryValidation,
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
// even when an inconsistent receipt blocks repair.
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
            (row, i) =>
              fields(row, ['epoch', 'id', 'index', 'record']) &&
              row.index === i &&
              row.id === row.record.id,
          ),
        'Inconsistent recovery records. Keep the export.',
      );
      const validator = new RecoveryValidation();
      for (const row of recovery) validator.accept(row.record);
      check(
        validator.fits,
        'Existing recovery exceeds capacity. Keep the export.',
      );
      const records = holds.map((hold) => {
        const record = recoveryRecord(hold, bound);
        validator.accept(record);
        return record;
      });
      // Only the aggregate size can divert a valid batch. Never split a
      // review or retry a failed write through the alternate archive.
      await requireUnarchived(db, holds);
      if (validator.fits) {
        let index = recovery.length;
        for (const record of records) {
          await db.recovery.add({
            epoch: bound.epoch,
            index: index++,
            record,
            id: record.id,
          });
        }
        active.recovery = index;
      } else {
        for (const hold of holds) await appendInterrupted(db, bound, hold);
      }
      await db.holds.bulkDelete(holds.map(({ id }) => [bound.epoch, id]));
      active.revision++;
      verifyManifest(active, identity);
      await db.manifest.put(active);
      return active;
    });
  } finally {
    await release();
  }
}
