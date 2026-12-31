import {
  CatalogDatabase,
  type Receipt,
} from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { stageLibrary } from '../../../src/lib/catalog/transfer';
import { composeKey } from '../../../src/lib/domain/hierarchy';
import { seedStorageLimit } from '../../fixtures/catalog-local';
import { expected, queries } from '../../performance/catalog/reference';
import { params, uuid, workload } from '../../performance/catalog/workload';

const profile = { kind: 'local' } as const;
function database(storageId: string) {
  if (
    location.hostname !== '127.0.0.1' ||
    !/^(?:[a-f0-9]{64})?$/.test(storageId)
  )
    throw Error('Expected a disposable catalog origin.');
  return new CatalogDatabase(
    'scratchtree-synthetic-catalog-editor' + (storageId ? '-' + storageId : ''),
  );
}

export { expected, seedStorageLimit };

export async function seed(scale: number, storageId: string) {
  const db = database(storageId);
  try {
    const { N, Q, B, F, W } = params(scale);
    const now = Date.now();
    const staged = await stageLibrary(db, profile, workload(scale, now), null);
    if (
      staged.items !== N ||
      staged.drafts !== F ||
      staged.purges !== N ||
      staged.bytes !== B
    )
      throw Error('Scale dimensions changed.');
    const session = await CatalogSession.open(db, profile);
    for (let i = 500; i < 500 + Q; i++) {
      const command = session.command({
        kind: 'done',
        id: uuid(i),
        version: 0,
        done: i % 19 === 0,
      });
      command.at = now - N + i;
      await session.commit(command);
    }
    const manifest = session.info;
    if (
      manifest.sequence !== Q ||
      manifest.pending !== 0 ||
      (await db.receipts.count()) !== Q
    )
      throw Error('Scale seed lost its exact local receipts.');
    return {
      epoch: manifest.epoch,
      notes: N,
      bytes: B,
      widest: W,
      drafts: F,
      purges: N,
      seededReceipts: Q,
      manifestPending: manifest.pending,
      trees: [uuid(0), uuid(1)],
      queries,
    };
  } finally {
    db.close();
  }
}

export async function verify(
  scale: number,
  storageId: string,
  epoch: string,
  ids: string[],
) {
  const db = database(storageId);
  try {
    const { N, Q, W } = params(scale);
    const session = await CatalogSession.open(db, profile);
    const current = session.info;
    const widest = await session.read(
      { scope: 'live', itemId: uuid(0) },
      0,
      16,
    );
    if (
      current.epoch !== epoch ||
      current.items !== N + ids.length ||
      current.pending !== 0 ||
      current.sequence !== Q + 2 * ids.length ||
      widest.total !== W ||
      (await db.holds.count()) !== 0 ||
      (await db.receipts.count()) !== Q + 2 * ids.length ||
      new Set(ids).size !== ids.length
    )
      throw Error('Unexpected catalog after reload.');
    const receipt = (n: number) =>
      db.receipts.where('[epoch+sequence]').equals([epoch, n]).first();
    for (let first = 0; first < Q; first += 512) {
      const end = Math.min(first + 512, Q);
      const rows = await db.receipts
        .where('[epoch+sequence]')
        .between([epoch, first + 1], [epoch, end], true, true)
        .toArray();
      if (rows.length !== end - first)
        throw Error('Missing original receipts.');
      for (const [offset, row] of rows.entries()) {
        const i = first + offset;
        const change = row.command.change;
        if (
          row.sequence !== i + 1 ||
          change.kind !== 'done' ||
          change.id !== uuid(500 + i) ||
          change.done !== ((500 + i) % 19 === 0)
        )
          throw Error('A seeded receipt was changed.');
      }
    }
    const entries = await session.lookup(ids);
    const belongs = (row: Receipt | undefined, sequence: number) =>
      row?.sequence === sequence &&
      row.command.bound.epoch === epoch &&
      row.command.bound.sequence === sequence - 1;
    for (const [i, id] of ids.entries()) {
      const entry = entries[i];
      const source = 'Scale check ' + i + ' 雪';
      const seq = Q + 2 * i + 1;
      const capture = await receipt(seq);
      const trash = await receipt(seq + 1);
      const c = capture?.command.change;
      const t = trash?.command.change;
      if (
        entry?.id !== id ||
        entry.markdown !== source ||
        entry.deletedAt === null ||
        entry.parentId !== null ||
        entry.restoreParentId !== uuid(0) ||
        entry.restoreIndex !== W ||
        !belongs(capture, seq) ||
        c?.kind !== 'capture' ||
        c.request.id !== id ||
        c.request.markdown !== source ||
        c.request.location.itemId !== uuid(0) ||
        c.request.draft.key !== composeKey(uuid(0)) ||
        !belongs(trash, seq + 1) ||
        t?.kind !== 'trash' ||
        t.id !== id ||
        t.location.itemId !== uuid(0) ||
        t.position !== W
      )
        throw Error('Capture or Trash result did not survive exactly.');
    }
    return {
      recovered: ids.length,
      originalReceipts: Q,
      verifiedWrites: ids.length * 2,
    };
  } finally {
    db.close();
  }
}

export async function verifyCapacity(
  storageId: string,
  id: string,
  source: string,
) {
  const db = database(storageId);
  try {
    const session = await CatalogSession.open(db, profile);
    const [entry] = await session.lookup([id]);
    if (
      entry?.id !== id ||
      entry.markdown !== source ||
      session.info.bytes !== 36_000_007
    )
      throw Error('The exact overage note or usage was lost.');
    return session.info.bytes;
  } finally {
    db.close();
  }
}

declare global {
  interface Window {
    scaleFixture: typeof import('./fixture');
  }
}
