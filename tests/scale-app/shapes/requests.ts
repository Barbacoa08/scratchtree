import type { Header } from '../../../src/lib/catalog/database';
import { putVersionedHeaders } from '../../../src/lib/catalog/metadata';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { stageLibrary } from '../../../src/lib/catalog/transfer';
import { utf8Bytes } from '../../../src/lib/domain/utf8';
import { disposable, fails } from '../../fixtures/catalog-transfer';
import { item } from '../../fixtures/items';
import { uuid } from '../../performance/catalog/workload';

const profile = { kind: 'local' } as const;

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}

export async function auditRequests() {
  const writes = await auditBatchWrites();
  const navigation = await auditDeepNavigation(0);
  const fallback = await auditDeepNavigation(4017);
  check(
    fallback >= 80,
    'Expected full ancestry validation above the tree prefetch limit.',
  );
  check(
    writes.length <= 2 &&
      writes.every((bytes) => bytes <= 8 * 1024 * 1024) &&
      navigation <= 40,
    `Expected at most 2 source batches within 8 MiB each and at most 40 single-header reads. Got batches ${writes.join(', ')} bytes and ${navigation} single-header reads.`,
  );
  return { sourceBatchBytes: writes, navigation, fallback };
}

async function auditBatchWrites() {
  const db = disposable();
  try {
    const ordinary = 'Small unchanged source 雪\r\n';
    const large = 'x'.repeat(1024 * 1024);
    const notes = Array.from({ length: 106 }, (_, i) =>
      item({ id: uuid(i), markdown: i < 96 ? ordinary : large, position: i }),
    );
    const { epoch } = await stageLibrary(
      db,
      profile,
      {
        items: notes,
        drafts: [],
        purgedIds: [],
        undoDeleteIds: [],
      },
      null,
    );
    const keys = notes.map(({ id }): [string, string] => [epoch, id]);
    const original = await db.headers.bulkGet(keys);
    check(
      original.every((row) => row !== undefined),
      'Fixture headers missing.',
    );
    const updated = original.map((header) => ({ ...header, updatedAt: 1 }));

    const reads = db.sources.bulkGet.bind(db.sources);
    const sizes: number[] = [];
    const bytesById = new Map(
      notes.map((note) => [note.id, utf8Bytes(note.markdown)]),
    );
    const observed: string[] = [];
    db.sources.bulkGet = (batch) => {
      sizes.push(
        batch.reduce((sum, [e, key]) => {
          const bytes = bytesById.get(key);
          check(e === epoch && bytes !== undefined, 'Unexpected source read.');
          observed.push(key);
          return sum + bytes;
        }, 0),
      );
      return reads(batch);
    };

    // The last source has the same UTF-8 byte count, with a different label.
    // Failure in a later batch must roll back the earlier header writes.
    const last = keys[keys.length - 1];
    const saved = await db.sources.get(last);
    check(saved, 'Fixture source missing.');
    await db.sources.put({ ...saved, markdown: 'y' + large.slice(1) });
    const write = (headers: Header[]) =>
      db.transaction('rw', [db.headers, db.sources], () =>
        putVersionedHeaders(db, headers, 1),
      );
    await fails(() => write(updated), /saved notes changed/);
    check(
      (await db.headers.get(keys[0]))?.version === 0 &&
        (await db.sources.get(keys[0]))?.version === 0,
      'Failed batch leaked an earlier write.',
    );

    await db.sources.put(saved);
    sizes.length = 0;
    observed.length = 0;
    db.sources.bulkPut = () => {
      throw Error('Metadata rewrote Markdown.');
    };
    await write(updated);
    check(
      observed.length === notes.length &&
        new Set(observed).size === notes.length,
      'Expected a single read of every fixture source.',
    );
    const counts = sizes.slice();
    const exactHeaders = await db.headers.bulkGet(keys);
    const exactSources = await reads(keys);
    check(
      exactHeaders.every(
        (row) =>
          row?.version === 1 && row.sourceVersion === 0 && row.updatedAt === 1,
      ) &&
        exactSources.every(
          (row, i) => row?.version === 0 && row.markdown === notes[i].markdown,
        ),
      'Batch write changed Markdown or mismatched source and header versions.',
    );
    const advanced = exactHeaders.map((row) => {
      check(row, 'Missing advanced header.');
      return row;
    });
    await db.transaction('rw', [db.headers, db.sources], () =>
      putVersionedHeaders(db, advanced, 2),
    );
    const twice = await db.headers.get(last);
    check(
      twice?.version === 2 && twice.sourceVersion === 0,
      'Lost original source revision.',
    );
    // A valid-looking body at the current header version is still stale
    // unless it matches the exact content revision pinned by that header.
    await db.sources.put({ ...saved, version: 2 });
    await fails(
      () =>
        db.transaction('rw', [db.headers, db.sources], () =>
          putVersionedHeaders(db, [twice], 3),
        ),
      /saved notes changed/,
    );
    check(
      (await db.headers.get(last))?.version === 2,
      'Mismatched content advanced the header.',
    );
    return counts;
  } finally {
    await db.delete();
  }
}

async function auditDeepNavigation(extra: number) {
  const db = disposable();
  try {
    const deepest = 79;
    const target = { scope: 'trash', itemId: uuid(deepest) } as const;
    const { epoch } = await stageLibrary(
      db,
      profile,
      {
        items: [
          ...Array.from({ length: deepest + 2 }, (_, i) =>
            item({
              id: uuid(i),
              kind: i <= deepest ? 'tree' : 'note',
              markdown: 'Note ' + i,
              parentId: i > 0 ? uuid(i - 1) : null,
              deletedAt: i === 0 ? 1 : null,
            }),
          ),
          ...Array.from({ length: extra }, (_, i) =>
            item({
              id: uuid(deepest + 2 + i),
              parentId: null,
              position: i,
              kind: 'tree',
              markdown: 'Extra tree',
            }),
          ),
        ],
        drafts: [],
        purgedIds: [],
        undoDeleteIds: [],
      },
      null,
    );
    const session = await CatalogSession.open(db, profile);
    const get = db.headers.get.bind(db.headers);
    let reads = 0;
    db.headers.get = ((key: [string, string]) => {
      reads++;
      return get(key);
    }) as typeof db.headers.get;
    const view = await session.displayOrder(target);
    check(
      view.order.length === 1 && view.order[0] === uuid(deepest + 1),
      'Deep Trash order differs.',
    );
    const count = reads;
    await fails(
      () => session.displayOrder({ ...target, scope: 'live' }),
      /Changed location scope/,
    );
    const ancestor = await get([epoch, uuid(10)]);
    check(ancestor, 'Fixture ancestor missing.');
    await db.headers.put({ ...ancestor, parentId: uuid(11) });
    await fails(() => session.displayOrder(target), /Cyclic destination/);
    await db.headers.put({ ...ancestor, version: -1 });
    await fails(() => session.displayOrder(target), /library changed/);
    await db.headers.put({ ...ancestor, kind: 'note' });
    await fails(() => session.displayOrder(target), /library changed/);
    return count;
  } finally {
    await db.delete();
  }
}
