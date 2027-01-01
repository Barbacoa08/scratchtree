import type Dexie from 'dexie';
import { libraryIdForUser } from '../sync/intents';
import { type Attempt, withCatalogDatabase } from './cloud-publication';
import { CatalogSyncError } from './cloud-diagnostic-error';
import { catalogSlotId, validateCatalogSlot } from './cloud-head';
import { dexieCatalog, type Slot } from './cloud-dexie';
import { catalogStorage, base64 } from './cloud-rest';
import { equal, readLedger } from './cloud-journal';
import { check } from './transfer-validation';
import type { CatalogDatabase } from './database';
import {
  ALLOWANCE,
  chunkDigest,
  validateHead,
  type Head,
} from './cloud-protocol';
import type { SyncCheckProgress } from '../diagnostics/sync-check';

export interface Batch {
  base: Head;
  head: Head;
  bytes: Uint8Array;
}
export type BatchProof =
  | { status: 'stale'; head: Head }
  | { status: 'accepted'; head: Head; current: Head; bytes?: Uint8Array };

function invalidProof(): never {
  throw new CatalogSyncError(
    'invalid-response',
    'Publication has not been verified.',
  );
}

function view(
  attempt: Attempt,
  db: Dexie,
  station: CatalogDatabase,
  floor: Head,
) {
  const { account, issuer, signal } = attempt;
  const unavailable = async (): Promise<never> => {
    throw Error('Read-only catalog snapshot.');
  };
  const storage = catalogStorage({
    account,
    url: issuer.origin,
    station,
    signal,
    token: unavailable,
    add: unavailable,
    snapshot: (table, id) => db.table(table).get(id),
  });
  return { storage, port: dexieCatalog(account, storage, floor) };
}

export function checkSnapshot(
  attempt: Attempt,
  station: CatalogDatabase,
  floor: Head,
) {
  return withCatalogDatabase(attempt, 'metadata', (db) =>
    view(attempt, db, station, floor).port.head(),
  );
}

// Only a fresh single-block replacement can use this path. The existing
// journal owns recovery if either the commit or its proof is interrupted.
export async function publishBatch(
  attempt: Attempt,
  station: CatalogDatabase,
  batch: Batch,
  progress?: SyncCheckProgress,
): Promise<BatchProof> {
  const { account } = attempt;
  const { base, head, bytes } = batch;
  validateHead(base, account);
  validateHead(head, account);
  check(
    head.base === base.revision &&
      head.library === base.library &&
      head.bytes <= ALLOWANCE &&
      base.chunks.length === 1 &&
      head.chunks.length === 1 &&
      head.chunks[0] !== base.chunks[0] &&
      bytes.length === head.size &&
      (await chunkDigest(bytes)) === head.chunks[0],
  );
  const namespace = await libraryIdForUser(account);
  const expected: Slot = {
    id: catalogSlotId(namespace, head.revision),
    head,
    sources: [head.id],
  };
  const id = 'p1-' + head.id + '-' + head.chunks[0];
  progress?.('discovery');
  const outcome = await withCatalogDatabase(
    attempt,
    'writer',
    async (db, _, current) => {
      const { storage, port } = view(attempt, db, station, base);
      const latest = await port.head();
      check(latest);
      if (!equal(latest, base)) {
        check(latest.revision > base.revision);
        return { stale: latest };
      }
      const previousId = catalogSlotId(namespace, base.revision);
      const previous = await storage.slot(previousId);
      validateCatalogSlot(previous, previousId, base.revision, account);
      const old = 'p1-' + previous.sources[0] + '-' + base.chunks[0];
      await port.get(base, 0);
      const part = { id, data: base64(bytes) };
      progress?.('publication');
      await station.transaction(
        'r',
        station.manifest,
        station.holds,
        async () => {
          const active = await station.manifest.get('active');
          check(active);
          const ledger = await readLedger(station, account, active);
          const { revision: _, bytes: __, ...pending } = head;
          check(
            ledger &&
              !ledger.replacing &&
              ledger.maintenanceRevision === undefined &&
              equal(ledger.baseline, base) &&
              equal(ledger.pending, pending),
          );
        },
      );
      current();
      const slots = db.table('catalogSlots'),
        parts = db.table('catalogParts');
      // A duplicate immutable slot must reject the entire transaction.
      // Never put/upsert a slot, or retire a predecessor in a separate write.
      await db.transaction('rw', slots, parts, async () => {
        current();
        await slots.add(structuredClone(expected));
        await parts.add(part);
        await parts.delete(old);
        current();
      });
      current();
      await db.cloud.sync({ purpose: 'push', wait: true });
      return { old };
    },
  );
  if ('stale' in outcome && outcome.stale)
    return { status: 'stale', head: outcome.stale };
  progress?.('confirmation');
  return withCatalogDatabase(
    attempt,
    'proof',
    async (db): Promise<BatchProof> => {
      const { storage, port } = view(attempt, db, station, base);
      const current = await port.head();
      if (!current || current.revision < head.revision) invalidProof();
      const winner = await storage.slot(expected.id);
      validateCatalogSlot(winner, expected.id, head.revision, account);
      if (winner.head.id !== head.id) {
        check(
          !winner.sources.includes(head.id) &&
            (await storage.read(id)) === null,
        );
        return { status: 'stale', head: current };
      }
      if (
        !equal(expected, winner) ||
        !outcome.old ||
        (await storage.read(outcome.old)) !== null
      )
        invalidProof();
      return {
        status: 'accepted',
        head,
        current,
        ...(current.revision === head.revision && {
          bytes: await port.get(current, 0).catch((error) => {
            attempt.signal.throwIfAborted();
            if (
              error instanceof DOMException ||
              error instanceof CatalogSyncError
            )
              throw error;
            return invalidProof();
          }),
        }),
      };
    },
  );
}
