import { CatalogDatabase } from '../../../src/lib/catalog/database';
import { stageLibrary } from './transfer';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { workload, profile, queueOffline, uuid } from './workload';
export async function seed(db: CatalogDatabase, scale: number) {
  const now = Date.now();
  const manifest = await stageLibrary(db, profile, workload(scale, now), null);
  const staged = Date.now() - now;
  const info = await queueOffline(db, scale, now);
  const offline = Date.now() - now - staged;
  const first = await CatalogSession.open(db, profile);
  const loc = { scope: 'live' as const, itemId: uuid(0) };
  const widest = await first.read(loc, 0, 16);
  return {
    staged,
    offline,
    source: manifest.bytes,
    drafts: manifest.drafts,
    draftBytes: manifest.draftBytes,
    purges: manifest.purges,
    notes: manifest.items,
    pending: info.pending,
    revision: info.revision,
    width: widest.total,
  };
}
export async function audit() {
  const db = new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
  try {
    return await seed(db, 100);
  } finally {
    await db.delete();
  }
}
