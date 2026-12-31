import { CatalogSession } from '../../src/lib/catalog/session';
import {
  archiveWindowRecovery,
  exportWindowRecovery,
} from '../../src/lib/catalog/window-recovery';
import { readV8Profile } from '../../src/lib/catalog/export-v8';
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

export async function seedSeparateRecovery() {
  if (location.hostname !== '127.0.0.1') throw Error('Loopback only');
  const db = new CatalogDatabase('scratchtree-synthetic-catalog-editor');
  const profile = { kind: 'local' } as const;
  const size = 1024 * 1024;
  try {
    await stageLibrary(
      db,
      profile,
      {
        items: [],
        drafts: [],
        purgedIds: [],
        undoDeleteIds: [],
        recovery: Array.from({ length: 31 }, () => ({
          id: crypto.randomUUID(),
          kind: 'source' as const,
          originEpoch: crypto.randomUUID(),
          itemId: crypto.randomUUID(),
          recordedAt: 1,
          reason: 'unknown' as const,
          markdown: 'a'.repeat(size),
        })),
      },
      null,
    );
    const session = await CatalogSession.open(db, profile);
    const command = session.command({
      kind: 'capture',
      request: {
        id: crypto.randomUUID(),
        location: { scope: 'live', itemId: null },
        markdown: 'b'.repeat(size - 5) + '雪\r\n',
        draft: { key: 'compose', revision: 1 },
      },
    });
    await session.reserve(command);
    const review = await exportWindowRecovery(db, profile);
    await archiveWindowRecovery(db, profile, review);
    const active = (await db.manifest.get('active'))!;
    const result = await readV8Profile(db, active).then(
      () => null,
      (e: Error) => e.message,
    );
    return { id: command.id, result };
  } finally {
    db.close();
  }
}
