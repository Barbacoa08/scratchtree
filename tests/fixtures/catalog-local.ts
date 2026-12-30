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
