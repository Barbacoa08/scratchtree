import { CatalogDatabase } from '../../src/lib/catalog/database';
import { stageLibrary } from '../../src/lib/catalog/transfer';
import { workload } from '../performance/catalog/workload';

export async function seedLocal(scale: number) {
  if (location.hostname !== '127.0.0.1') throw Error('Loopback only');
  const db = new CatalogDatabase('scratchtree-synthetic-catalog-editor');
  try {
    const info = await stageLibrary(
      db,
      { kind: 'local' },
      workload(scale),
      null,
    );
    return { pending: info.pending, revision: info.revision };
  } finally {
    db.close();
  }
}

// Exercise the real editor at the decimal sync allowance without a cloud login.
export async function seedStorageLimit() {
  if (location.hostname !== '127.0.0.1') throw Error('Loopback only');
  const db = new CatalogDatabase('scratchtree-synthetic-catalog-editor');
  try {
    const items = Array.from({ length: 36 }, (_, i) => ({
      id: crypto.randomUUID(),
      kind: 'note' as const,
      parentId: null,
      position: i === 0 ? 0 : i - 1,
      markdown: ('Note ' + i + '\n').padEnd(1_000_000, 'x'),
      done: false,
      color: null,
      createdAt: 1,
      updatedAt: 1,
      deletedAt: i === 0 ? Date.now() : null,
      restoreIndex: i === 0 ? 0 : null,
      restoreParentId: null,
    }));
    await stageLibrary(
      db,
      { kind: 'local' },
      {
        items,
        drafts: [],
        purgedIds: [],
        undoDeleteIds: [items[0].id],
        recovery: [],
      },
      null,
    );
  } finally {
    db.close();
  }
}
