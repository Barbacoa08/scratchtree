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
export async function seedStorageLimit(flat = false, policy = '') {
  if (location.hostname !== '127.0.0.1') throw Error('Loopback only');
  if (policy && !/^[0-9a-f]{64}$/.test(policy))
    throw Error('Invalid test policy.');
  const db = new CatalogDatabase(
    'scratchtree-synthetic-catalog-editor' + (policy ? '-' + policy : ''),
  );
  try {
    const owner = crypto.randomUUID();
    const title = 'Large notes';
    // The default layout keeps the large bodies outside the rendered window.
    // The flat stress layout mounts every near-maximum note in Root.
    const items = Array.from({ length: flat ? 36 : 37 }, (_, i) => ({
      id: i === 36 ? owner : crypto.randomUUID(),
      kind: i === 36 ? ('tree' as const) : ('note' as const),
      parentId: flat || i === 0 || i === 36 ? null : owner,
      position: i === 0 || i === 36 ? 0 : i - 1,
      markdown:
        i === 36
          ? title
          : ('Note ' + i + '\n').padEnd(
              1_000_000 - (i === 1 && !flat ? title.length : 0),
              'x',
            ),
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
