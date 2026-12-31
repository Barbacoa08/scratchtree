import {
  CatalogDatabase,
  indexHeader,
  type Manifest,
} from '../../src/lib/catalog/database';
import { prepareBatchedLocalSweep } from '../../src/lib/catalog/retention';
import { exportLibrary, stageLibrary } from '../../src/lib/catalog/transfer';
import { item } from './items';

const local = { kind: 'local' } as const;
const id = (n: number) =>
  'aabb0000-0000-4000-8000-' + String(n).padStart(12, '0');
const signal = () => new AbortController().signal;
const disposable = () =>
  new CatalogDatabase(
    'scratchtree-synthetic-catalog-retention-' + crypto.randomUUID(),
  );

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}

async function validate(db: CatalogDatabase, m: Manifest) {
  for await (const _ of exportLibrary(db, local, m)) {
    // Consuming the export validates the entire persisted prefix.
  }
}

async function batch(
  db: CatalogDatabase,
  epoch: string,
  commit: NonNullable<Awaited<ReturnType<typeof prepareBatchedLocalSweep>>>,
) {
  const permit = crypto.randomUUID();
  const next = await commit(permit);
  const result = await db.receipts.get([epoch, permit]);
  check(result?.command.change.kind === 'retention', 'Missing permit receipt');
  return { ...next, removed: result.command.change.removed };
}

export async function sweepTreeInPrefixes() {
  const db = disposable();
  const parent = id(1);
  const young = id(2);
  const children = Array.from({ length: 385 }, (_, i) => id(i + 3));
  const [first] = children;
  const later = children[250];
  try {
    const initial = await stageLibrary(
      db,
      local,
      {
        items: [
          item({ id: parent, kind: 'tree', deletedAt: 42 }),
          item({
            id: young,
            position: 2,
            deletedAt: Date.now(),
            restoreParentId: parent,
            restoreIndex: 11,
          }),
          ...children.map((id, i) =>
            item({
              id,
              position: i * 2,
              parentId: parent,
              ...(id === later && {
                deletedAt: 42,
                restoreParentId: first,
                restoreIndex: 6,
              }),
            }),
          ),
        ],
        drafts: [],
        purgedIds: [],
        undoDeleteIds: [later, parent, young],
        groups: [
          {
            id: 'favorites',
            name: 'Favorites',
            itemIds: [first, later, young],
          },
        ],
      },
      null,
    );
    const { epoch } = initial;
    const commit = await prepareBatchedLocalSweep(
      db,
      signal(),
      indexHeader(initial),
    );
    check(commit, 'No eligible sweep');
    const a = await batch(db, epoch, commit);
    await validate(db, a.manifest);
    const laterHeader = await db.headers.get([epoch, later]);
    const laterSource = await db.sources.get([epoch, later]);
    const b = await batch(db, epoch, commit);
    await validate(db, b.manifest);
    const c = await batch(db, epoch, commit);
    await validate(db, c.manifest);
    const surviving = await db.headers.get([epoch, young]);
    return {
      sizes: [a.removed.length, b.removed.length, c.removed.length],
      more: [a.more, b.more, c.more],
      exactOrder:
        [...a.removed, ...b.removed, ...c.removed].join() ===
        [...children, parent].join(),
      updatedLater: [
        laterHeader?.restoreParentId,
        laterHeader?.restoreIndex,
        laterHeader?.version,
        laterHeader?.sourceVersion,
        laterSource?.version,
      ],
      undoCounts: [a, b, c].map(
        ({ manifest }) => manifest.undoDeleteIds.length,
      ),
      groupCounts: [a, b, c].map(
        ({ manifest }) => manifest.groups?.[0].itemIds.length,
      ),
      survivor: [surviving?.restoreParentId, surviving?.restoreIndex],
      remaining: c.manifest.items,
    };
  } finally {
    await db.delete();
  }
}

export async function interruptedSourceBoundSweep() {
  const db = disposable();
  const items = Array.from({ length: 4 }, (_, position) =>
    item({
      id: id(position + 1),
      position,
      markdown: 'large source\n' + 'x'.repeat(800_000),
      deletedAt: 42,
    }),
  );
  try {
    const initial = await stageLibrary(
      db,
      local,
      { items, drafts: [], purgedIds: [], undoDeleteIds: [] },
      null,
    );
    const { epoch } = initial;
    const commit = await prepareBatchedLocalSweep(
      db,
      signal(),
      indexHeader(initial),
    );
    check(commit, 'No eligible sweep');
    const first = await batch(db, epoch, commit);
    await validate(db, first.manifest);
    await db.table('manifest').put({ key: 'catalog-account-v1' });
    let refused = false;
    try {
      await commit(crypto.randomUUID());
    } catch (error) {
      refused = String(error).includes('catalog changed');
    }
    const countBeforeResume = await db.receipts.count();
    await db.manifest.delete('catalog-account-v1');
    const stopped = await db.manifest.get('active');
    check(stopped, 'Missing committed prefix');
    const resume = await prepareBatchedLocalSweep(
      db,
      signal(),
      indexHeader(stopped),
    );
    check(resume, 'No eligible work after reopening');
    const next = await batch(db, epoch, resume);
    await validate(db, next.manifest);
    return {
      sizes: [first.removed.length, next.removed.length],
      more: [first.more, next.more],
      refused,
      countBeforeResume,
      exactHistory:
        [...first.removed, ...next.removed].join() ===
        items.map(({ id }) => id).join(),
      remaining: next.manifest.items,
    };
  } finally {
    await db.delete();
  }
}
