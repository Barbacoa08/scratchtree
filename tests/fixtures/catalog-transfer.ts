import Dexie from 'dexie';
import { CatalogDatabase, type Profile } from '../../src/lib/catalog/database';
import { CatalogSession } from '../../src/lib/catalog/session';
import {
  exportLibrary,
  stageLibrary,
  restoreLibrary,
  exportRetiredLibrary,
} from '../../src/lib/catalog/transfer';
import { item } from './items';

import {
  exportWindowRecovery,
  archiveWindowRecovery,
} from '../../src/lib/catalog/window-recovery';
export {
  CatalogDatabase,
  CatalogSession,
  exportWindowRecovery,
  archiveWindowRecovery,
};
export { readSavedMarkdown } from '../../src/lib/catalog/metadata';
export * from '../../src/lib/catalog/transfer';
export { openLocalCatalog } from '../../src/lib/catalog/local-editor';
export {
  pruneRetiredLibrary,
  resumeRetiredPrune,
} from '../../src/lib/catalog/transfer-prune';

export function disposable() {
  return new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
}

export async function seed(profile: Profile = { kind: 'local' }) {
  const db = disposable();
  const root = crypto.randomUUID();
  const child = crypto.randomUUID();
  const previous = await stageLibrary(
    db,
    profile,
    {
      items: [
        item({ id: root, markdown: 'Parent', kind: 'tree', deletedAt: 42 }),
        item({ id: child, parentId: root, markdown: 'Inherited Trash' }),
      ],
      groups: [{ id: 'favorites', name: 'Favorites', itemIds: [root, child] }],
      drafts: [
        {
          key: 'compose:' + root,
          markdown: 'draft',
          updatedAt: 3,
          revision: 2,
        },
      ],
      purgedIds: [crypto.randomUUID()],
      undoDeleteIds: [root],
    },
    null,
  );
  const session = await CatalogSession.open(db, profile);
  const before = await collect(exportLibrary(db, profile, previous));
  const request = {
    id: crypto.randomUUID(),
    location: { scope: 'live' as const, itemId: null },
    markdown: 'New note 🌱',
    draft: { key: 'compose', revision: 1 },
  };
  const command = session.command({ kind: 'capture', request });
  await session.reserve(command);
  const receipt = await session.commit(command);
  return { db, session, before, request, receipt, profile };
}

// Seed the prior disposable schema with unmodified matching pairs. Freeze
// the historical table definitions here independently of the new opener.
export async function copyToEarlierCatalog(
  source: CatalogDatabase,
  name: string,
  version: 2 | 3 | 4,
) {
  if (
    name === source.name ||
    !name.startsWith('scratchtree-synthetic-catalog-')
  )
    throw Error('Expected an empty disposable test destination.');
  const old = new Dexie(name, { addons: [] });
  old.version(version).stores({
    manifest: 'key',
    headers:
      '[epoch+key],epoch,[epoch+kind],[epoch+deletedAt]' +
      (version === 4 ? ',[epoch+parentId]' : ''),
    sources: '[epoch+key],epoch',
    orders: '[epoch+owner],epoch',
    drafts: '[epoch+key],epoch',
    tombstones: '[epoch+key],epoch',
    receipts: '[epoch+id],&[epoch+sequence],epoch',
    holds: '[epoch+id],epoch',
    recovery: '[epoch+id],epoch',
  });
  try {
    for (const table of old.tables)
      await table.bulkAdd(await source.table(table.name).toArray());
  } finally {
    old.close();
  }
}

export async function collect(stream: AsyncIterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}
export async function fails(work: () => Promise<unknown>, reason: RegExp) {
  try {
    await work();
  } catch (error) {
    if (reason.test(String(error))) return;
    throw error;
  }
  throw Error('Accepted unsafe transfer ' + reason);
}

export async function rollbackCopies() {
  const fixture = await seed();
  const { db, profile, before, session, request } = fixture;
  await session.reserve(
    session.command({
      kind: 'capture',
      request: { ...request, id: crypto.randomUUID(), markdown: 'Interrupted' },
    }),
  );
  const oldest = await archiveWindowRecovery(
    db,
    profile,
    await exportWindowRecovery(db, profile),
  );
  const latest = await restoreLibrary(db, profile, before, oldest);
  const active = await restoreLibrary(db, profile, before, latest);
  const saved = await collect(exportRetiredLibrary(db, profile, oldest));
  return { ...fixture, oldest, latest, active, saved };
}
