import { composeKey } from '../../src/lib/domain/hierarchy';
import { readLedger } from '../../src/lib/catalog/cloud-journal';
import { readLocal } from '../../src/lib/catalog/cloud-local';
import { item } from './items';
import { indexManifest, CatalogDatabase } from '../../src/lib/catalog/database';
import { stageLibrary, retiredLibraries } from '../../src/lib/catalog/transfer';
import { CatalogSession } from '../../src/lib/catalog/session';
import { catalogHttp } from '../../src/lib/catalog/cloud-http';
import { syncCatalog, type JoinReview } from '../../src/lib/catalog/cloud-sync';
import { stagedTransfers } from '../../src/lib/catalog/transfer-cleanup';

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
export function seedExpired(name: string) {
  return opened(name, async (db) => {
    const id = crypto.randomUUID();
    await stageLibrary(
      db,
      profile,
      {
        items: [
          item({
            id,
            kind: 'tree',
            markdown: 'Old tree',
            deletedAt: 1,
            restoreIndex: 0,
          }),
        ],
        drafts: [],
        undoDeleteIds: [id],
        purgedIds: [],
      },
      null,
    );
    return id;
  });
}
export function trashState(name: string) {
  return opened(name, async (db) => {
    const m = (await db.manifest.get('active'))!;
    const link = await readLedger(db, 'synthetic', m);
    const { shared } = await readLocal(db, m);
    return {
      shared,
      baseline: link?.baseline?.revision,
      maintenance: link?.maintenanceRevision !== undefined,
      pending: !!link?.pending,
    };
  });
}
export function run(
  name: string,
  account = 'synthetic',
  consent?: JoinReview,
  expectedEpoch?: string,
  sweepAt?: number,
  draftDuringUpload?: string,
) {
  return opened(name, async (db) => {
    const signal = new AbortController().signal;
    const port = catalogHttp({
      url: location.origin + '/catalog',
      account,
      token: async () => 'synthetic-token',
      signal,
    });
    if (draftDuringUpload) {
      const put = port.put.bind(port);
      port.put = async (...args) => {
        await put(...args);
        await checkpoint(name, draftDuringUpload);
      };
    }
    return syncCatalog(db, account, port, {
      signal,
      consent,
      expectedEpoch,
      sweepAt,
      adopt: async (commit) => {
        await commit();
      },
    });
  });
}

export function stagedCopy(name: string) {
  return opened(name, async (db) => {
    const active = await db.manifest.get('active');
    if (!active) throw Error('Missing active fixture catalog.');
    return {
      epoch: active.epoch,
      transfers: (await stagedTransfers(db)).length,
      inactiveSources: await db.sources
        .where('epoch')
        .notEqual(active.epoch)
        .count(),
    };
  });
}

export function runWorker(
  name: string,
  url: string,
  permit: 'allow' | 'deny' | 'throw' | 'abort',
) {
  return opened(name, async (db) => {
    // Load the real module worker through Vite's dev server. The otherwise
    // standalone browser probes are bundled without worker assets.
    const moduleUrl = '/src/lib/catalog/cloud-pass.ts';
    const { runCatalogPass } = (await import(
      /* @vite-ignore */ moduleUrl
    )) as typeof import('../../src/lib/catalog/cloud-pass');
    const active = await db.manifest.get('active');
    if (!active) throw Error('Missing active fixture catalog.');
    const cancel = new AbortController();
    return runCatalogPass(
      {
        name: db.name,
        account: 'synthetic',
        url,
        expectedEpoch: active.epoch,
      },
      cancel.signal,
      {
        async addSlot() {
          throw Error('A fixture join should not publish a catalog.');
        },
        token: async () => 'synthetic-token',
      },
      async (activate) => {
        if ((await stagedTransfers(db)).length !== 1)
          throw Error('Expected exactly one prepared transfer.');
        if (permit === 'abort') cancel.abort(Error('Stopped fixture worker.'));
        if (permit === 'throw')
          throw Error('Editor refused the fixture permit.');
        if (permit !== 'allow') return false;
        await activate();
        return true;
      },
    );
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
export function childInTrash(name: string, itemId: string) {
  return opened(name, async (db) => {
    const s = await CatalogSession.open(db, profile);
    const location = { scope: 'trash', itemId } as const;
    const c = s.command({
      kind: 'capture',
      request: {
        id: crypto.randomUUID(),
        location,
        markdown: 'Unpublished child 雪',
        draft: { key: composeKey(location), revision: 1 },
      },
    });
    await s.reserve(c);
    await s.commit(c);
  });
}
export function restoreTree(name: string, id: string) {
  return opened(name, async (db) => {
    const s = await CatalogSession.open(db, profile);
    await s.commit(
      s.command({ kind: 'structure', intent: { kind: 'restoreItem', id } }),
    );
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
        r.record.kind === 'draft' || r.record.kind === 'source'
          ? r.record.markdown
          : '',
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

export async function retryUnknownOutcome(name: string, committed: boolean) {
  const { openCatalogProfile } =
    await import('../../src/lib/catalog/workspace');
  const { catalogFiles } = await import('../../src/lib/catalog/browser-files');
  const { WorkspaceController } =
    await import('../../src/lib/workspace/controller');
  return opened(name, async (db) => {
    const owner = await openCatalogProfile(
      db,
      profile,
      catalogFiles(db, profile),
      new AbortController().signal,
    );
    const controller = new WorkspaceController(owner.workspace.repository);
    let closed = false;
    owner.workspace.onRestoreReadFailure?.(() => {
      closed = true;
    });
    try {
      await controller.start();
      const key = controller.state.activeKey;
      const handoff = owner.adoptionOptions();
      let reads = 0;
      const accepted = await controller.adoptCatalog(async () => {
        const before = owner.session.info;
        controller.editSource('Late text 雪');
        if (committed)
          await stageLibrary(
            db,
            profile,
            {
              items: [item({ id: crypto.randomUUID(), markdown: 'From peer' })],
              purgedIds: [],
              drafts: [],
              undoDeleteIds: [],
            },
            before,
          );
        return handoff.interrupted(async () => {
          if (++reads === 1) throw Error('Temporarily unreadable');
          const latest = await db.manifest.get('active');
          if (!latest) throw Error('Missing manifest');
          return before.epoch === latest.epoch ? null : latest;
        });
      }, handoff);
      const held = controller.state.catalogRecovery;
      const retried = await controller.flush();
      const epoch = owner.session.bound.epoch;
      return {
        accepted,
        held,
        closed,
        retried,
        reads,
        draft: (await db.drafts.get([epoch, key]))?.markdown ?? null,
        recovery: (
          await db.recovery.where('epoch').equals(epoch).toArray()
        ).map((r) =>
          r.record.kind === 'draft' || r.record.kind === 'source'
            ? r.record.markdown
            : 'other',
        ),
        source: controller.state.snapshot.items[0]?.markdown ?? null,
      };
    } finally {
      controller.dispose();
      owner.workspace.close();
    }
  });
}
