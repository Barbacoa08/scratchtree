// These scenarios run against real IndexedDB in a disposable browser.
import {
  CatalogDatabase,
  type Manifest,
} from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { MAX_SOURCE } from '../../../src/lib/domain/notes';
import { composeKey } from '../../../src/lib/domain/hierarchy';
const root = { scope: 'live', itemId: null } as const;
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
async function fails(work: () => Promise<unknown>, message: string) {
  try {
    await work();
  } catch {
    return;
  }
  throw Error(message);
}
export async function audit() {
  const db = new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
  const profile = { kind: 'offline', account: 'synthetic-A' } as const;
  const epoch = crypto.randomUUID();
  const manifest: Manifest = {
    key: 'active',
    epoch,
    revision: 0,
    profile,
    items: 0,
    bytes: 0,
    drafts: 0,
    draftBytes: 0,
    purges: 0,
    pending: 0,
    sequence: 0,
    undoDeleteIds: [],
  };
  await db.manifest.add(manifest);
  const peerDb = new CatalogDatabase(db.name);
  try {
    const session = await CatalogSession.open(db, profile);
    const peer = await CatalogSession.open(peerDb, profile);
    await fails(
      () => CatalogSession.open(peerDb, { ...profile, account: 'synthetic-B' }),
      'wrong account opened',
    );
    const id = crypto.randomUUID(),
      child = crypto.randomUUID();
    const request = {
      id,
      markdown: 'A\r\n雪🌿',
      location: root,
      draft: { key: composeKey(root), revision: 1 },
    };
    const first = session.command({ kind: 'capture', request });
    await session.reserve(first);
    check(
      (await session.read(root, 0, 10)).total === 0 &&
        (await db.holds.count()) === 1,
      'reserve changed note count',
    );
    const viaPeer = peer.command({
      kind: 'capture',
      request: { ...request, id: crypto.randomUUID() },
    });
    const failOrder = () => {
      throw Error('disk full');
    };
    db.orders.hook('creating', failOrder);
    await fails(
      () => session.commit(first),
      'partial write after missing order',
    );
    db.orders.hook('creating').unsubscribe(failOrder);
    check(
      !(await db.headers.count()) &&
        !(await db.sources.count()) &&
        (await db.holds.count()) === 1,
      'rollback',
    );
    const receipt = await session.commit(first);
    await fails(() => peer.commit(viaPeer), 'stale peer');
    await fails(() => peer.read(root, 0, 1), 'stale page');
    await session.commit(first);
    check(
      receipt.sequence === 1 &&
        (await db.receipts.count()) === 1 &&
        !(await db.holds.count()),
      'replay duplicated save',
    );
    await fails(
      () => session.commit({ ...first, at: first.at + 1 }),
      'changed replay',
    );
    const at = { ...root, itemId: id };
    const second = session.command({
      kind: 'capture',
      request: {
        ...request,
        id: child,
        location: at,
        draft: { key: composeKey(at), revision: 2 },
      },
    });
    await session.commit(second);
    check(
      (await session.read(root, 0, 1)).items[0].kind === 'tree',
      'missing promotion',
    );
    await fails(
      () =>
        session.commit(
          session.command({
            kind: 'move',
            id,
            location: root,
            position: 0,
            destination: { ...root, itemId: child },
          }),
        ),
      'cycle',
    );
    await fails(
      () =>
        session.commit(
          session.command({
            kind: 'capture',
            request: { ...request, id: id.toUpperCase() },
          }),
        ),
      'case collision',
    );
    await fails(
      () =>
        session.commit(
          session.command({
            kind: 'capture',
            request: {
              ...request,
              id: crypto.randomUUID(),
              markdown: '雪'.repeat(MAX_SOURCE / 3 + 1),
            },
          }),
        ),
      'oversize',
    );
    await session.checkpoint({
      key: child,
      markdown: 'newer',
      revision: 8,
      updatedAt: Date.now(),
    });
    const item = (await session.read(at, 0, 1)).items[0];
    check(
      item.id === child && item.markdown === request.markdown,
      'child lookup',
    );
    const version = (await session.header(child)).version;
    const edit = {
      kind: 'edit' as const,
      id: child,
      markdown: 'edited',
      version,
      draft: { key: child, revision: 7 },
    };
    await session.commit(session.command(edit));
    check(
      (await session.read(at, 0, 1)).drafts[0].markdown === 'newer',
      'newer draft lost',
    );
    await fails(() => session.commit(session.command(edit)), 'stale edit');
    await session.commit(
      session.command({ kind: 'trash', id, location: root, position: 0 }),
    );
    await fails(
      () => session.read(at, 0, 1),
      'inherited Trash displayed as live',
    );
    const after = await CatalogSession.open(peerDb, profile);
    const branch = await after.read({ scope: 'trash', itemId: id }, 0, 1);
    check(branch.items[0].markdown === 'edited', 'reopened source');
    check(
      (await after.read({ scope: 'trash', itemId: null }, 0, 1)).items[0]
        .restoreIndex === 0,
      'restore placement',
    );
    check(
      (await db.receipts.count()) === 4 && after.info.pending === 4,
      'pending operation count',
    );
    const retired = after.command({
      kind: 'done',
      id,
      done: true,
      version: (await after.header(id)).version,
    });
    await db.manifest.put({ ...manifest, epoch: crypto.randomUUID() });
    await fails(() => after.commit(retired), 'replaced epoch');
    return 'passed';
  } finally {
    peerDb.close();
    await db.delete();
  }
}
