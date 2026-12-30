import {
  archiveWindowRecovery,
  exportWindowRecovery,
} from '../../../src/lib/catalog/window-recovery';
import type {
  Item,
  Location,
  WorkspaceSnapshot,
} from '../../../src/lib/domain/notes';
import type { Repository } from '../../../src/lib/platform/workspace';
import { ScratchtreeDatabase } from '../../../src/lib/sync/database-core';
import { DexieRepository } from '../../../src/lib/sync/repository';
import { digest } from '../../../src/lib/sync/intents';
import { WorkspaceController } from '../../../src/lib/workspace/controller';
import { CatalogDatabase } from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { stageLibrary } from './transfer';
import { backup, repository } from './controller-repository';

const profile = { kind: 'local' } as const;
const id = (n: number) =>
  'aaaa0000-0000-4000-8000-' + String(n).padStart(12, '0');
const tree = id(0);
const treeKey = 'compose:' + tree;
const first = '# First 🌲\r\n\r\n```ts\r\n  const x = 1;\r\n```';
const waiting = 'waiting 雪';
const last = 'third 🌾';
const finalSource = 'late **edit**\n\n- kept 🧭';
function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
function seed(): WorkspaceSnapshot {
  // Cross a catalog page boundary. Include drafts that belong to neither
  // mounted composer, and keep one nested source outside the live scope.
  const items = Array.from({ length: 131 }, (_, n): Item => ({
    id: id(n),
    kind: n === 0 || n === 129 ? 'tree' : 'note',
    parentId: n === 0 || n === 129 ? null : n === 130 ? id(129) : tree,
    position: n > 0 && n < 129 ? n - 1 : 0,
    markdown: 'Synthetic ' + n + '\r\n> **雪** 🧭',
    color: 'green',
    done: n === 1,
    createdAt: 1,
    updatedAt: 2,
    deletedAt: n === 129 ? Date.now() : null,
    restoreParentId: null,
    restoreIndex: null,
  }));
  return {
    items,
    drafts: [treeKey, 'compose:trash', id(130)].map((key, i) => ({
      key,
      markdown: 'retained ' + i,
      revision: 7,
      updatedAt: 3,
    })),
    groups: [{ id: 'favorites', name: 'Favorites', itemIds: [tree, id(130)] }],
    undoDeleteIds: [id(129)],
  };
}

type Store = { kind: 'catalog' | 'local'; name: string; captures: string[] };
function store(kind: Store['kind']): Store {
  return {
    kind,
    name: 'scratchtree-synthetic-catalog-' + kind + '-' + crypto.randomUUID(),
    captures: [],
  };
}

async function open(
  { kind, name }: Store,
  initial?: WorkspaceSnapshot,
): Promise<{ db: CatalogDatabase | ScratchtreeDatabase; repo: Repository }> {
  check(
    name.startsWith('scratchtree-synthetic-catalog-' + kind + '-'),
    'Disposable database required.',
  );
  if (kind === 'catalog') {
    const db = new CatalogDatabase(name);
    if (initial)
      await stageLibrary(db, profile, { ...initial, purgedIds: [] }, null);
    return { db, repo: repository(await CatalogSession.open(db, profile)) };
  }
  const db = new ScratchtreeDatabase({ name });
  const repo = new DexieRepository(
    db,
    {
      chooseRead: async () => (initial ? backup(initial) : null),
      chooseWrite: async () => null,
      writeSafety: async () => {},
    },
    undefined,
    true,
  );
  if (initial) {
    await repo.loadWorkspace();
    const preview = await repo.previewRestore();
    check(
      preview && (await repo.confirmRestore(preview.token, true)),
      'Failed to seed local Dexie',
    );
  }
  return { db, repo };
}

// Normalize only the controller-generated IDs and backing-store iteration
// order. Compare every field, including exact source, ordinal, and timestamp.
function fingerprint(snapshot: WorkspaceSnapshot, captures: string[]) {
  const key = (id: string) =>
    captures.includes(id) ? 'capture-' + captures.indexOf(id) : id;
  return digest({
    ...snapshot,
    items: snapshot.items
      .map((item) => ({ ...item, id: key(item.id) }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    drafts: [...snapshot.drafts].sort((a, b) => a.key.localeCompare(b.key)),
    undoDeleteIds: snapshot.undoDeleteIds.map(key),
  });
}

async function run(store: Store) {
  const clock = Date.now;
  const { db, repo } = await open(store, seed());
  const c = new WorkspaceController(repo);
  const captures: string[] = [];
  const trace: {
    step: string;
    location: Location;
    activeKey: string;
    source: string;
    revision: number;
    snapshot: string;
  }[] = [];
  const record = async (step: string) => {
    const { snapshot, location, activeKey, source, revision } = c.state;
    trace.push({
      step,
      location,
      activeKey,
      source,
      revision,
      snapshot: await fingerprint(snapshot, store.captures),
    });
  };
  try {
    check(await c.start(), c.state.error);
    check(c.state.snapshot.items.length === 131, 'Partial initial snapshot');
    await record('initial');
    const capture = repo.captureItem.bind(repo);
    repo.captureItem = async (request) => {
      const result = await capture(request);
      captures.push(await fingerprint(result, store.captures));
      if (captures.length === 1) throw Error('Lost capture reply');
      if (request.markdown === last) c.editSource('late Root draft 🌲');
      return result;
    };
    c.editSource(first);
    const a = c.submit('compose');
    c.editSource(waiting);
    const b = c.submit('compose');
    c.editSource(last);
    const third = c.submit('compose');
    check(a.capture && b.capture && third.capture, 'Expected three captures');
    const firstId = a.capture.id,
      secondId = b.capture.id,
      thirdId = third.capture.id;
    store.captures.push(firstId, secondId, thirdId);
    check(new Set(store.captures).size === 3, 'Expected distinct captures');
    check(
      !(await a.saved) &&
        !(await b.saved) &&
        !(await third.saved) &&
        c.state.pendingCaptures.length === 3 &&
        c.state.captureFailure?.absent === false,
      'Failure must preserve the queue',
    );
    if (db instanceof CatalogDatabase) {
      const held = await db.holds.toArray();
      check(
        held.length === 2 &&
          [secondId, thirdId].every((id) =>
            held.some(
              ({ command }) =>
                command.change.kind === 'capture' &&
                command.change.request.id === id &&
                command.bound.sequence === 0,
            ),
          ),
        'The burst must protect both waiting notes before the first reply',
      );
    }
    // The second and third captures wait for a failed first reply. Their
    // creation time must follow the real repository through this delay.
    const retryAt = clock() + 5000;
    Date.now = () => retryAt;
    check(await c.retryCaptures(), c.state.error);
    check(
      captures.length === 4 && captures[0] === captures[1],
      'Replay changed the first capture',
    );
    if (db instanceof CatalogDatabase) {
      check(
        !(await db.holds.count()) && (await db.receipts.count()) === 3,
        'Each queued note needs exactly one receipt and no remaining hold',
      );
    }
    check(await c.flush(), c.state.error);
    const saved = c.state.snapshot.items.filter((i) =>
      store.captures.includes(i.id),
    );
    check(
      saved.length === 3 &&
        saved
          .filter((i) => i.id !== firstId)
          .every((i) => i.createdAt === retryAt) &&
        saved.some(
          (i) => i.id === thirdId && i.markdown === last && i.position === 3,
        ) &&
        saved.some(
          (i) => i.id === firstId && i.markdown === first && i.position === 1,
        ) &&
        saved.some(
          (i) =>
            i.id === secondId && i.markdown === waiting && i.position === 2,
        ),
      'Misordered or duplicated replay',
    );
    await record('replay and draft');
    check(await c.selectNote(firstId), c.state.error);
    // Inject input between a genuine commit and the controller receiving it.
    const edit = repo.saveItemSource.bind(repo);
    repo.saveItemSource = async (...args) => {
      repo.saveItemSource = edit;
      const result = await edit(...args);
      c.editSource(finalSource);
      return result;
    };
    c.editSource('first edit');
    check(await c.finishEdit(), c.state.error);
    check(
      c.state.snapshot.items.find((i) => i.id === firstId)?.markdown ===
        finalSource,
      'Lost late edit',
    );
    await record('late edit');
    check(await c.openTree(tree), c.state.error);
    check(c.state.source === 'retained 0', 'Missing tree draft');
    const checkpoint = repo.checkpointDraft.bind(repo);
    repo.checkpointDraft = async (...args) => {
      repo.checkpointDraft = checkpoint;
      const result = await checkpoint(...args);
      c.editContext(treeKey, 'late tree draft 雪');
      return result;
    };
    c.editSource('leaving tree');
    check(await c.openTree(null), c.state.error);
    await record('departure checkpoint');
    check(await c.remove(secondId), c.state.error);
    check(
      await c.openLocation({ scope: 'trash', itemId: null }),
      c.state.error,
    );
    const trashed = c.state.snapshot.items.find((i) => i.id === secondId);
    check(
      trashed?.deletedAt &&
        trashed.restoreIndex === 2 &&
        trashed.markdown === waiting &&
        c.state.snapshot.undoDeleteIds[0] === secondId,
      'Lost deletion facts',
    );
    await record('Trash');
    return { store, trace, captures };
  } finally {
    Date.now = clock;
    c.dispose();
    db.close();
  }
}

export async function reopen(store: Store) {
  const { db, repo } = await open(store);
  const c = new WorkspaceController(repo);
  try {
    check(await c.start(), c.state.error);
    check(
      store.captures.every((id) =>
        c.state.snapshot.items.some((item) => item.id === id),
      ),
      'The original submission identities did not survive reload',
    );
    const root = c.state.source;
    check(await c.openTree(tree), c.state.error);
    return {
      root,
      tree: c.state.source,
      snapshot: await fingerprint(c.state.snapshot, store.captures),
    };
  } finally {
    c.dispose();
    await db.delete();
  }
}

// Both eager reservations bind to the same revision. The second must not be
// silently rebound after the first commits. Keep this limit visible separately.
export async function earlyReservations() {
  const db = new CatalogDatabase(store('catalog').name);
  await stageLibrary(
    db,
    profile,
    { items: [], drafts: [], purgedIds: [], undoDeleteIds: [] },
    null,
  );
  const session = await CatalogSession.open(db, profile);
  const repo = repository(session, 'original-binding');
  const c = new WorkspaceController(repo);
  try {
    check(await c.start(), c.state.error);
    c.editSource(first);
    const a = c.submit('compose');
    c.editSource(waiting);
    const b = c.submit('compose');
    check(
      (await a.saved) && !(await b.saved) && c.state.captureFailure?.absent,
      'Expected stale waiting reservation',
    );
    c.dispose();
    db.close();
    await db.open();
    const reopened = await CatalogSession.open(db, profile);
    const interrupted = reopened.interrupted;
    const [held] = await db.holds.toArray();
    check(
      held.command.bound.revision < reopened.bound.revision,
      'Expected stale revision',
    );
    const review = await exportWindowRecovery(db, profile);
    await archiveWindowRecovery(db, profile, review);
    const archived = await CatalogSession.open(db, profile);
    const [entry] = await db.recovery.toArray();
    const page = await archived.read({ scope: 'live', itemId: null }, 0, 10);
    check(
      page.items[0].id === a.capture?.id &&
        entry.record.kind === 'source' &&
        entry.record.itemId === b.capture?.id &&
        !(await db.holds.count()),
      'Incorrect recovery identity',
    );
    return { saved: page.total, interrupted, recovered: entry.record.markdown };
  } finally {
    c.dispose();
    await db.delete();
  }
}

export async function exercise() {
  return {
    local: await run(store('local')),
    catalog: await run(store('catalog')),
  };
}
