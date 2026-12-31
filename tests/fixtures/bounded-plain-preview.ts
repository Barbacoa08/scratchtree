import { CatalogDatabase } from '../../src/lib/catalog/database';
import { stageLibrary } from '../../src/lib/catalog/transfer';

export const plainSource =
  'Plain preview first row\n' + 'unbroken'.repeat(8_500) + '\nUnique suffix';
export const sparseSource =
  'Sparse preview' + ' '.repeat(5_000) + ' ' + 'plain'.repeat(13_000);
export const formattedSource =
  '**Formatted preview**\n' + 'unbroken'.repeat(8_500);

export async function seed() {
  if (location.hostname !== '127.0.0.1') throw Error('Loopback only');
  const db = new CatalogDatabase('scratchtree-synthetic-catalog-editor');
  const items = [plainSource, sparseSource, formattedSource].map(
    (markdown, position) => ({
      id: crypto.randomUUID(),
      kind: 'note' as const,
      parentId: null,
      position,
      markdown,
      done: false,
      color: 'blue' as const,
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
      restoreIndex: null,
      restoreParentId: null,
    }),
  );
  try {
    await stageLibrary(
      db,
      { kind: 'local' },
      { items, drafts: [], purgedIds: [], undoDeleteIds: [], recovery: [] },
      null,
    );
    return items.map(({ id }) => id);
  } finally {
    db.close();
  }
}
