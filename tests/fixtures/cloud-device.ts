import { item } from './items';
import { indexManifest, CatalogDatabase } from '../../src/lib/catalog/database';
import { stageLibrary, retiredLibraries } from '../../src/lib/catalog/transfer';
import { CatalogSession } from '../../src/lib/catalog/session';
import { catalogHttp } from '../../src/lib/catalog/cloud-http';
import { syncCatalog, type JoinReview } from '../../src/lib/catalog/cloud-sync';

const profile = { kind: 'local' } as const;
async function opened<T>(
  name: string,
  work: (db: CatalogDatabase) => Promise<T>,
) {
  const db = new CatalogDatabase('scratchtree-synthetic-catalog-' + name);
  try {
    await db.open();
    return await work(db);
  } finally {
    db.close();
  }
}
export function seed(
  name: string,
  count: number,
  length: number,
  ids?: string[],
) {
  return opened(name, async (db) => {
    const items = Array.from({ length: count }, (_, position) =>
      item({
        id: ids?.[position] ?? crypto.randomUUID(),
        position,
        markdown: ('Note ' + position).padEnd(length, 'x'),
      }),
    );
    await stageLibrary(
      db,
      profile,
      {
        items,
        drafts: count
          ? [{ key: 'compose', markdown: 'PRIVATE', revision: 1, updatedAt: 1 }]
          : [],
        undoDeleteIds: [],
        purgedIds: [],
      },
      null,
    );
    return items.map((i) => i.id);
  });
}
export function run(name: string, account = 'synthetic', consent?: JoinReview) {
  return opened(name, async (db) => {
    const signal = new AbortController().signal;
    const port = catalogHttp({
      url: location.origin + '/catalog',
      account,
      token: async () => 'synthetic-token',
      signal,
    });
    return syncCatalog(db, account, port, {
      signal,
      consent,
      adopt: async (commit) => {
        await commit();
      },
    });
  });
}
export function done(name: string, id: string) {
  return opened(name, async (db) => {
    const session = await CatalogSession.open(db, profile);
    const header = await session.header(id);
    const command = session.command({
      kind: 'done',
      done: true,
      id,
      version: header.version,
    });
    await session.commit(command);
  });
}
export function read(name: string, id: string) {
  return opened(name, async (db) => {
    const session = await CatalogSession.open(db, profile);
    const [note] = await session.lookup([id]);
    const draft = await db.drafts.get([session.bound.epoch, 'compose']);
    return {
      done: note.done,
      text: note.markdown.slice(0, 6),
      size: note.markdown.length,
      draft: draft?.markdown ?? null,
    };
  });
}

export function edit(name: string, id: string, size: number) {
  return opened(name, async (db) => {
    const session = await CatalogSession.open(db, profile);
    const header = await session.header(id);
    const command = session.command({
      kind: 'edit',
      id,
      version: header.version,
      draft: { key: id, revision: 2 },
      markdown: 'Change'.padEnd(size, 'a'),
    });
    await session.reserve(command);
    await session.commit(command);
  });
}
export function checkpoint(name: string, id: string) {
  return opened(name, async (db) => {
    const session = await CatalogSession.open(db, profile);
    await session.checkpoint({
      key: id,
      revision: 1,
      updatedAt: 1,
      markdown: 'Original unsent draft',
    });
  });
}
export function privateDrafts(name: string) {
  return opened(name, async (db) => {
    const session = await CatalogSession.open(db, profile);
    const { epoch } = session.bound;
    const recovery = await db.recovery.where('epoch').equals(epoch).toArray();
    return {
      drafts: await db.drafts.where('epoch').equals(epoch).count(),
      recovery: recovery.map((r) =>
        r.record.kind === 'draft' ? r.record.markdown : '',
      ),
    };
  });
}
export function retainedCount(name: string) {
  return opened(
    name,
    async (db) => (await retiredLibraries(db, profile)).length,
  );
}
export function grow(name: string, size: number) {
  return opened(name, async (db) => {
    const session = await CatalogSession.open(db, profile);
    const order = await db.orders.get([session.bound.epoch, 'root:live']);
    for (const id of order!.ids.filter((_, i) => i === 0 || i > 2)) {
      const command = session.command({
        kind: 'edit',
        id,
        version: 0,
        draft: { key: id, revision: 2 },
        markdown: 'Change'.padEnd(size, 'a'),
      });
      await session.reserve(command);
      await session.commit(command);
    }
  });
}

export function invalidateReaders(name: string) {
  return opened(name, async (db) => {
    const session = await CatalogSession.open(db, profile);
    const bound = session.bound;
    await session.readSavedUsage(bound, true);
    const result = await run(name);
    const active = await db.manifest.get('active');
    const reads = await Promise.allSettled([
      session.readSavedUsage(bound, true),
      Promise.resolve().then(() => indexManifest(active, bound)),
    ]);
    if (reads.some((r) => r.status === 'fulfilled'))
      throw Error('An earlier saved reader survived adoption.');
    return result;
  });
}

export function promote(name: string, id: string) {
  return opened(name, async (db) => {
    const s = await CatalogSession.open(db, profile);
    const c = s.command({
      kind: 'structure',
      intent: { kind: 'promoteItem', id },
    });
    await s.commit(c);
    return c;
  });
}
export function replay(
  name: string,
  command: import('../../src/lib/catalog/database').Command,
) {
  return opened(name, async (db) => {
    const s = await CatalogSession.open(db, profile);
    await s.commit(command);
  });
}
