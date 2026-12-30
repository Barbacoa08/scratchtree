import { CatalogDatabase, type Profile } from '../../src/lib/catalog/database';
import { CatalogSession } from '../../src/lib/catalog/session';
import { exportLibrary, stageLibrary } from '../../src/lib/catalog/transfer';
import { item } from './items';

export { CatalogDatabase, CatalogSession };
export * from '../../src/lib/catalog/transfer';
export {
  exportWindowRecovery,
  archiveWindowRecovery,
} from '../../src/lib/catalog/window-recovery';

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
