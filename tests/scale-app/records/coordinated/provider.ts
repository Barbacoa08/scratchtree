import {
  SnapshotCursor,
  withCatalogDatabase,
  type Attempt,
} from '../../../../src/lib/catalog/cloud-publication';
import { check } from '../../../../src/lib/catalog/transfer-validation';
import type { CoordinatedProvider } from './operator';

// Only the separate operator owns this adapter. Each inspection opens an empty
// replica so that the editor and the uploader never supply their own proof.
export function coordinatedProvider(attempt: Attempt): CoordinatedProvider {
  const { account } = attempt;
  const issuer = attempt.issuer.origin;
  // Reuse the writer for this one attempt, never as proof. A cold writer
  // for every batch would download the entire growing library each time.
  const cursor = new SnapshotCursor(30000);
  const writer = {
    ...attempt,
    snapshots: { metadata: cursor, proof: new SnapshotCursor(), login: 0 },
  };
  attempt.signal.addEventListener('abort', () => cursor.clear(), {
    once: true,
  });
  function checkScope(subject: string) {
    attempt.signal.throwIfAborted();
    attempt.check();
    check(subject === account && issuer === attempt.issuer.origin);
  }
  return {
    issuer,
    read(subject) {
      checkScope(subject);
      return withCatalogDatabase(
        { ...attempt, snapshots: undefined },
        'proof',
        async (db, _signal, current) => {
          const slots = db.table('catalogSlots'),
            parts = db.table('catalogParts'),
            libraries = db.table('libraries');
          const view = await db.transaction(
            'r',
            slots,
            parts,
            libraries,
            async () => ({
              slots: await slots.toArray(),
              parts: await parts.toArray(),
              libraries: await libraries.toArray(),
            }),
          );
          current();
          return view;
        },
      );
    },
    async stage(subject, rows) {
      checkScope(subject);
      await withCatalogDatabase(
        writer,
        'records-writer',
        async (db, _signal, current) => {
          current();
          await db.table('catalogParts').bulkAdd(structuredClone([...rows]));
          current();
          await db.cloud.sync({ purpose: 'push', wait: true });
          current();
        },
      );
    },
    async publish(subject, slot, tip) {
      checkScope(subject);
      await withCatalogDatabase(
        writer,
        'records-writer',
        async (db, _signal, current) => {
          const slots = db.table('catalogSlots'),
            parts = db.table('catalogParts');
          await db.transaction('rw', slots, parts, async () => {
            current();
            await slots.add(structuredClone(slot));
            await parts.add(structuredClone(tip));
            current();
          });
          current();
          await db.cloud.sync({ purpose: 'push', wait: true });
          current();
        },
      );
    },
  };
}
