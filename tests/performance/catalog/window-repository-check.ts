import {
  archiveWindowRecovery,
  exportWindowRecovery,
} from '../../../src/lib/catalog/window-recovery';
import {
  bindSessionRepository,
  sessionWriteQueue,
} from '../../../src/lib/sync/repository-facade';
import type { Item, Location } from '../../../src/lib/domain/notes';
import { composeKey } from '../../../src/lib/domain/hierarchy';
import { readSavedUsage } from '../../../src/lib/domain/saved-usage';
import { WorkspaceController } from '../../../src/lib/workspace/controller';
import { CatalogDatabase } from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { stageLibrary } from './transfer';
import { uuid } from './workload';
import { windowRepository } from '../../../src/lib/catalog/window-repository';
import { WorkspaceWindows } from '../../../src/lib/catalog/workspace-windows';
import { CatalogWorkspaceIndex } from '../../../src/lib/catalog/workspace-index';

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}

async function reject(action: () => Promise<unknown>) {
  try {
    await action();
  } catch {
    return;
  }
  throw Error('Unexpected catalog admission.');
}

export async function auditSavedUsage() {
  const db = new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
  const profile = { kind: 'local' } as const;
  const root = { scope: 'live', itemId: null } as const;
  const tree = uuid(0),
    child = uuid(1),
    nested = uuid(2),
    descendant = uuid(3),
    live = uuid(4);
  const items = [
    { id: tree, kind: 'tree', parentId: null, markdown: '🌳', deletedAt: 2 },
    {
      id: child,
      kind: 'note',
      parentId: tree,
      markdown: 'é\r\n',
      deletedAt: null,
    },
    { id: nested, kind: 'tree', parentId: tree, markdown: '中', deletedAt: 3 },
    {
      id: descendant,
      kind: 'note',
      parentId: nested,
      markdown: 'child',
      deletedAt: null,
    },
    {
      id: live,
      kind: 'note',
      parentId: null,
      markdown: 'live',
      deletedAt: null,
    },
  ].map((row, position): Item => ({
    ...row,
    kind: row.kind as Item['kind'],
    done: false,
    color: null,
    position,
    createdAt: 1,
    updatedAt: 1,
    restoreParentId: null,
    restoreIndex: row.deletedAt === null ? null : position,
  }));
  try {
    await stageLibrary(
      db,
      profile,
      {
        items,
        drafts: [
          { key: 'compose', markdown: 'Unsaved', updatedAt: 1, revision: 1 },
        ],
        purgedIds: [],
        undoDeleteIds: [tree, nested],
      },
      null,
    );
    const session = await CatalogSession.open(db, profile);
    const views = new WorkspaceWindows(session);
    const page = await views.load(root);
    check(
      page.items.length === 1 && page.items[0].id === live,
      'Expected only the live note to be loaded.',
    );
    const headers: string[] = [];
    db.headers.hook('reading', (row) => {
      if (row) headers.push(row.id);
      return row;
    });
    const forbidSource = () => {
      throw Error('Usage must not read note bodies.');
    };
    db.sources.hook('reading', forbidSource);
    const total = await readSavedUsage(page, false);
    check(
      total?.localBytes === 20 && total.trashBytes === 0 && !headers.at(0),
      'The saved total must use only the manifest.',
    );
    const pending = readSavedUsage(page);
    await session.checkpoint({
      key: 'compose',
      markdown: 'New draft',
      updatedAt: 2,
      revision: 2,
    });
    const usage = await pending;
    check(
      (await readSavedUsage(page))?.trashBytes === 16,
      'A concurrent draft-only checkpoint must preserve the exact saved total.',
    );
    check(
      usage?.localBytes === 20 && usage.trashBytes === 16,
      'The Trash total must count inherited and independently deleted descendants once.',
    );
    check(
      headers.length === 4 && !headers.includes(live),
      'Only Trash headers should be read.',
    );
    db.sources.hook('reading').unsubscribe(forbidSource);
    await session.commit(
      session.command({ kind: 'trash', id: live, location: root, position: 0 }),
    );
    check(
      (await readSavedUsage(page)) === undefined,
      'An old page must not report usage for a newer saved revision.',
    );
    const after = await views.load(root);
    const moved = await readSavedUsage(after);
    check(
      moved?.localBytes === 20 && moved.trashBytes === 20,
      'Moving to Trash must preserve the total and update the Trash share.',
    );
    return 'passed';
  } finally {
    await db.delete();
  }
}

export async function auditHydration(kind: 'scroll' | 'edit') {
  const db = new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
  const profile = { kind: 'local' } as const;
  const tree = uuid(0),
    loaded = uuid(1),
    offPage = uuid(50),
    offLocation = uuid(51);
  const items = Array.from({ length: 52 }, (_, n): Item => ({
    id: uuid(n),
    kind: n === 0 ? 'tree' : 'note',
    parentId: n === 51 ? tree : null,
    position: n,
    markdown: n === 51 ? 'Distinct edit target' : 'Source ' + n,
    done: false,
    color: null,
    deletedAt: null,
    createdAt: 1,
    updatedAt: 1,
    restoreParentId: null,
    restoreIndex: null,
  }));
  try {
    await stageLibrary(
      db,
      profile,
      { items, drafts: [], purgedIds: [], undoDeleteIds: [] },
      null,
    );
    const session = await CatalogSession.open(db, profile);
    const views = new WorkspaceWindows(session);
    const index = new CatalogWorkspaceIndex(session);
    index.search = async () => {
      const [item] = await session.lookup([offLocation]);
      return { total: 1, matches: [{ item, lineIndex: 0 }] };
    };
    const raw = windowRepository(session, views, index, {
      reserved: 0,
      committed: 0,
    });
    const c = new WorkspaceController(
      bindSessionRepository({
        current: () => raw,
        writes: sessionWriteQueue(),
        closed: () => false,
        recoveryOnly: () => false,
        preservingInput: () => false,
        plainLocal: () => true,
        load: () => raw.loadWorkspace(),
      }),
    );
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      check(await c.start(), c.state.error);
      const before = c.state.snapshot;
      const shown = () => c.state.snapshot.items.map(({ id }) => id);
      const target = kind === 'scroll' ? offPage : offLocation;
      check(
        shown().includes(loaded) && !shown().includes(target),
        'The cancelled target must start outside the loaded page.',
      );
      async function findEditTarget() {
        const found = Promise.withResolvers<void>();
        const unsubscribe = c.subscribe((state) => {
          if (
            state.searchResults?.matches.some(({ item }) => item.id === target)
          )
            found.resolve();
          else if (state.searchError) found.reject(Error(state.searchError));
        });
        try {
          c.setQuery('Distinct edit target');
          await found.promise;
        } finally {
          unsubscribe();
        }
      }
      if (kind === 'edit') await findEditTarget();
      const hydrate = raw.hydrateWindow!;
      raw.hydrateWindow = async (...args) => {
        raw.hydrateWindow = hydrate;
        try {
          const result = await hydrate(...args);
          ready.resolve();
          await release.promise;
          return result;
        } catch (error) {
          ready.reject(error);
          throw error;
        }
      };
      const signal = new AbortController();
      const request =
        kind === 'scroll'
          ? c.loadVisibleRows([target], signal.signal)
          : c.selectNote(target);
      await ready.promise;
      if (kind === 'scroll') signal.abort();
      else c.setQuery('');
      release.resolve();
      check(!(await request), 'The stale hydration was published.');
      check(c.state.snapshot === before, 'The cancelled view changed.');
      c.editSource('Composer checkpoint after cancellation');
      check(await c.flush(), c.state.error);
      check(shown().includes(loaded), 'Checkpoint evicted the loaded page.');
      check(
        !shown().includes(target),
        'Checkpoint published a cancelled target.',
      );
      check(
        c.state.snapshot.drafts.some(
          ({ key, markdown }) =>
            key === 'compose' &&
            markdown === 'Composer checkpoint after cancellation',
        ),
        'The composer checkpoint was not acknowledged.',
      );

      if (kind === 'scroll') {
        check(await c.loadVisibleRows([target]), c.state.error);
        c.editSource('Composer checkpoint after acceptance');
      } else {
        await findEditTarget();
        check(await c.selectNote(target), c.state.error);
        c.editSource('Accepted off-location edit');
      }
      check(await c.flush(), c.state.error);
      check(shown().includes(target), 'Checkpoint lost the accepted target.');
      if (kind === 'edit')
        check(
          (await session.lookup([target]))[0].markdown ===
            'Accepted off-location edit',
          'The accepted off-location edit did not save.',
        );

      // Leaving and returning selects a fresh presentation at the same
      // generation. A read prepared before that load is no longer usable.
      const prepared = await raw.hydrateWindow!(c.state.snapshot, [offPage]);
      const root = c.state.location;
      const child: Location = { scope: 'live', itemId: tree };
      await raw.transitionLocation({
        from: root,
        to: child,
        promoteDestination: false,
      });
      await raw.transitionLocation({
        from: child,
        to: root,
        promoteDestination: false,
      });
      await reject(async () => prepared.accept());
      const fresh = await raw.loadWorkspace();
      check(
        fresh.items.some(({ id }) => id === loaded) &&
          !fresh.items.some(({ id }) => id === target),
        'Late acceptance changed the newly loaded workspace.',
      );
      return 'passed';
    } finally {
      release.resolve();
      c.dispose();
    }
  } finally {
    await db.delete();
  }
}

export async function audit() {
  const db = new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
  const profile = {
    kind: 'offline',
    account: 'synthetic-not-connected',
  } as const;
  const root: Location = { scope: 'live', itemId: null };
  const tree: Location = { scope: 'live', itemId: uuid(0) };
  const trash: Location = { scope: 'trash', itemId: null };
  // A sparse source rank differs from the sibling ordinal used for restore.
  const items = Array.from({ length: 304 }, (_, n): Item => ({
    id: uuid(n),
    kind: n <= 1 ? 'tree' : 'note',
    parentId: n <= 2 ? null : tree.itemId,
    position: n * 3,
    markdown: 'Source ' + n,
    done: false,
    color: null,
    deletedAt: n === 2 ? 3 : null,
    createdAt: 1,
    updatedAt: 3,
    restoreParentId: null,
    restoreIndex: null,
  }));
  try {
    await stageLibrary(
      db,
      profile,
      { items, drafts: [], purgedIds: [], undoDeleteIds: [uuid(2)] },
      null,
    );
    const session = await CatalogSession.open(db, profile);
    const index = new CatalogWorkspaceIndex(session);
    const updates: number[] = [];
    index.update = async (receipt) => {
      updates.push(receipt.sequence);
    };
    const views = new WorkspaceWindows(session);
    const timings = { reserved: 0, committed: 0 };
    const repo = windowRepository(session, views, index, timings);
    const initial = await repo.loadWorkspace();
    check(initial.items.length < items.length, 'Expected a bounded read.');
    const to = { from: root, to: tree, promoteDestination: true };
    await reject(() =>
      repo.transitionLocation({ ...to, expectedChildId: uuid(2) }),
    );
    const opened = await repo.transitionLocation({
      ...to,
      expectedChildId: uuid(290),
    });
    check(
      opened.items.some((i) => i.id === uuid(290)),
      'Missing search target.',
    );
    const page = await session.read(tree, 0, 1);
    const before = [...page.order];
    const attempt = {
      id: crypto.randomUUID(),
      before,
      from: tree,
      trash: [uuid(2)],
      deletedAt: 100,
      descendants: [],
    };
    const victim = uuid(290);
    await reject(() =>
      repo.deleteItem(victim, undefined, {
        ...attempt,
        before: before.slice(1),
      }),
    );
    await reject(() =>
      repo.deleteItem(victim, undefined, { ...attempt, trash: [] }),
    );
    check(session.info.sequence === 0, 'Changed order after rejection.');
    await repo.deleteItem(victim, undefined, attempt);
    await repo.deleteItem(victim, undefined, attempt);
    const removed = await session.read(trash, 0, 2);
    check(
      removed.items[1]?.id === victim &&
        removed.items[1].restoreIndex === 287 &&
        removed.items[1].deletedAt === 100,
      'Lost delete facts.',
    );

    await reject(() =>
      repo.deleteItem(victim, undefined, { ...attempt, deletedAt: 101 }),
    );
    const key = composeKey(tree);
    const capture = (n: number) => ({
      id: uuid(400 + n),
      location: tree,
      markdown: 'Captured ' + n + ' 🌲',
      draft: { key, revision: n },
    });
    const first = capture(1),
      second = capture(3);
    await Promise.all([
      repo.reserveCapture!(first),
      repo.protectCapture!(first),
      repo.protectCapture!(second),
    ]);
    check((await db.holds.count()) === 2, 'Duplicated protection.');
    await reject(() => repo.protectCapture!({ ...first, markdown: 'wrong' }));
    const refresh = views.refresh.bind(views);
    views.refresh = async () => {
      views.refresh = refresh;
      throw Error('Lost capture reply');
    };
    await reject(() => repo.captureItem(first));
    check(
      timings.reserved > 0 && timings.committed >= timings.reserved,
      'Missing storage timestamps.',
    );
    const other = await repo.loadWorkspace();
    check(
      !other.items.some((i) => i.id === first.id),
      'Capture was already visible.',
    );
    const bound = await repo.readBoundWorkspace!(session.info.epoch, first.id);
    check(
      bound.items.some((i) => i.id === first.id),
      'Unseen capture treated as absent.',
    );
    check(
      !(await repo.loadWorkspace()).items.some((i) => i.id === first.id),
      'An evidence read changed the visible page.',
    );
    await reject(() => repo.readBoundWorkspace!(uuid(701), first.id));
    await repo.captureItem(first);
    await repo.captureItem(second);
    // A replay cannot claim the deletion still has its original outcome
    // after two new siblings have been appended.
    await reject(() => repo.deleteItem(victim, undefined, attempt));
    check(
      (await db.holds.count()) === 0 && updates.join() === '1,2,3',
      'Lost queue proof or duplicate index updates.',
    );
    await reject(() => repo.checkpointDraft(key, 'old', 1));
    const draft = await repo.checkpointDraft(key, 'next', 5);
    check(
      draft.drafts.some((d) => d.key === key && d.markdown === 'next'),
      'Missing next draft.',
    );
    await reject(() => repo.checkpointDraft(key, 'conflict', 5));
    await reject(() => repo.hydrateWindow!(bound, [first.id]));
    const ack = { key: second.id, revision: 1 };
    await repo.saveItemSource(second.id, 'Updated', ack);
    await repo.saveItemSource(second.id, 'Updated', ack);
    await reject(() => repo.saveItemSource(second.id, 'Conflicting', ack));
    check(
      updates.join() === '1,2,3,4' && (await db.receipts.count()) === 4,
      'Duplicate edit.',
    );
    // A failed view read must not leave a committed edit blocking future work.
    views.refresh = async () => {
      views.refresh = refresh;
      throw Error('Lost edit reply');
    };
    const editAck = { key: first.id, revision: 1 };
    await reject(() =>
      repo.saveItemSource(first.id, 'Initial update', editAck),
    );
    await repo.saveItemSource(first.id, 'Initial update', editAck);
    await repo.saveItemSource(first.id, 'Second update', {
      ...editAck,
      revision: 2,
    });
    check(
      (await db.receipts.count()) === 6,
      'A lost edit reply caused duplicate writes.',
    );
    const promoted = { ...tree, itemId: second.id };
    const emptyTree = { ...tree, itemId: uuid(1) };
    await reject(() =>
      repo.transitionLocation({
        from: tree,
        to: promoted,
        promoteDestination: false,
      }),
    );
    await repo.transitionLocation({
      from: tree,
      to: promoted,
      promoteDestination: true,
    });
    check(
      (await session.header(second.id)).kind === 'tree',
      'Failed to promote selected note.',
    );
    await repo.transitionLocation({
      from: promoted,
      to: emptyTree,
      promoteDestination: false,
    });
    check(
      (await session.header(second.id)).kind === 'note',
      'Failed to demote an empty tree on exit.',
    );
    await reject(() =>
      repo.transitionLocation({
        from: emptyTree,
        to: root,
        promoteDestination: false,
        expectedChildId: victim,
      }),
    );
    check(
      (await session.header(uuid(1))).kind === 'tree',
      'Failed reveal demoted the current tree.',
    );
    const draft2 = { key: second.id, revision: 2 };
    await reject(() =>
      repo.saveItemSource(second.id, 'Wrong location', draft2),
    );
    check(
      (await session.lookup([second.id]))[0].markdown === 'Updated',
      'Edited an unseen owner.',
    );
    // Populate and remove the final child. The open tree remains a tree,
    // and its empty window must have no stale row IDs.
    const empty = views.current();
    const only = {
      ...capture(7),
      location: empty,
      draft: { key: composeKey(empty), revision: 1 },
    };
    await repo.captureItem(only);
    const last = await repo.deleteItem(only.id, undefined, {
      id: crypto.randomUUID(),
      from: empty,
      before: [only.id],
      trash: [uuid(2), victim],
      descendants: [],
      deletedAt: (await session.header(only.id)).updatedAt + 1,
    });
    check(
      last.window?.order.length === 0 &&
        !last.items.some((i) => i.id === only.id),
      'Deleted row was retained.',
    );
    const peer = await CatalogSession.open(db, profile);
    await peer.checkpoint({
      key,
      revision: 6,
      markdown: 'Peer',
      updatedAt: 101,
    });
    await reject(() => repo.checkpointDraft(key, 'local', 7));
    await reject(() => repo.readBoundWorkspace!(session.info.epoch, uuid(602)));
    const durable = await peer.read(tree, 300, 2);
    check(
      durable.items[0].id === first.id &&
        durable.items[1].markdown === 'Updated' &&
        durable.drafts.some((d) => d.key === key && d.markdown === 'Peer'),
      'Lost durable work.',
    );
    index.dispose();
    await exerciseController(peer, tree);
    return 'passed';
  } finally {
    await db.delete();
  }
}

async function exerciseController(session: CatalogSession, tree: Location) {
  const index = new CatalogWorkspaceIndex(session);
  const updated: number[] = [];
  index.update = async (r) => {
    updated.push(r.sequence);
  };
  const views = new WorkspaceWindows(session);
  const repo = windowRepository(session, views, index, {
    reserved: 0,
    committed: 0,
  });
  const c = new WorkspaceController(
    bindSessionRepository({
      current: () => repo,
      writes: sessionWriteQueue(),
      closed: () => false,
      recoveryOnly: () => false,
      preservingInput: () => false,
      plainLocal: () => session.bound.profile.kind === 'local',
      load: () => repo.loadWorkspace(),
    }),
  );
  const { db } = session;
  try {
    check(await c.start(), c.state.error);
    check(await c.enterItem(tree.itemId!), c.state.error);
    const key = composeKey(tree);
    check(
      c.state.source === 'Peer',
      'The newly opened composer lost its checkpoint.',
    );
    const initial = c.state.snapshot.window!.order.length;
    const capture = repo.captureItem.bind(repo);
    repo.captureItem = async (request) => {
      repo.captureItem = capture;
      await capture(request);
      throw Error('Lost controller reply');
    };
    c.editSource('one');
    const first = c.submit(key);
    c.editSource('two');
    const second = c.submit(key);
    c.editSource('newer draft');
    check(
      first.capture &&
        second.capture &&
        !(await first.saved) &&
        !(await second.saved) &&
        c.state.captureFailure?.absent === false,
      'Lost the exact queued submissions.',
    );
    check(await c.retryCaptures(), c.state.error);
    check(await c.flush(), c.state.error);
    check(await c.selectNote(second.capture.id), c.state.error);
    c.editSource('corrected');
    const commit = session.commit.bind(session);
    session.commit = async () => {
      session.commit = commit;
      throw Error('Transient failure before edit commit');
    };
    check(
      !(await c.finishEdit()) && (await db.holds.count()) === 1,
      'Expected one protected edit.',
    );
    check(await c.finishEdit(), c.state.error);
    check(await c.remove(second.capture.id), c.state.error);
    check(await c.openTree(null), c.state.error);
    const [one, two] = await session.lookup([
      first.capture.id,
      second.capture.id,
    ]);
    const page = await session.read(tree, 0, 1);
    check(
      one.markdown === 'one' &&
        two.markdown === 'corrected' &&
        two.restoreIndex === initial + 1 &&
        page.drafts.some(
          (d) => d.key === key && d.markdown === 'newer draft',
        ) &&
        updated.length === 4 &&
        (await db.holds.count()) === 0,
      'Controller retries changed saved work.',
    );

    // A changed draft breaks the proof. Do not manufacture a new command
    // against the newer revision or allow a reopened writer to claim it.
    const request = {
      id: uuid(900),
      location: views.current(),
      markdown: 'waiting',
      draft: { key: 'compose', revision: 1 },
    };
    await repo.reserveCapture!(request);
    await repo.checkpointDraft('compose', 'later', 3);
    await reject(() => repo.captureItem(request));
    const reopened = await CatalogSession.open(db, session.info.profile);
    check(
      reopened.interrupted === 1 && updated.length === 4,
      'Stale reservation escaped recovery.',
    );
    const protectedRepo = windowRepository(
      reopened,
      new WorkspaceWindows(reopened),
      index,
      { reserved: 0, committed: 0 },
    );
    await reject(() => protectedRepo.captureItem(request));
    const profile = reopened.bound.profile;
    const review = await exportWindowRecovery(db, profile);
    await archiveWindowRecovery(db, profile, review);
    const recovered = await CatalogSession.open(db, profile);
    const [archived] = await db.recovery.toArray();
    const freshViews = new WorkspaceWindows(recovered);
    const fresh = windowRepository(recovered, freshViews, index, {
      reserved: 0,
      committed: 0,
    });
    await fresh.loadWorkspace();
    await reject(() =>
      fresh.captureItem({
        ...request,
        id: uuid(901),
        markdown: 'different text at the same revision',
        draft: { key: 'compose', revision: 3 },
      }),
    );
    check(
      (await recovered.read(views.current(), 0, 1)).drafts.some(
        (d) => d.key === 'compose' && d.markdown === 'later',
      ),
      'Same-revision submission replaced another draft.',
    );
    check(
      archived.record.kind === 'source' &&
        archived.record.itemId === request.id &&
        archived.record.markdown === request.markdown,
      'Lost interrupted source.',
    );
  } finally {
    c.dispose();
  }
}

export async function auditSingleDelete(
  mode:
    | 'visit'
    | 'draft'
    | 'draft-visit'
    | 'superseded'
    | 'ancestor'
    | 'ancestor-visit'
    | 'ancestor-edit'
    | 'ancestor-checkpoint'
    | 'queued-scroll',
) {
  const db = new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
  const profile = { kind: 'local' } as const;
  const root: Location = { scope: 'live', itemId: null };
  const tree: Location = { ...root, itemId: uuid(0) };
  const victim = uuid(1);
  const items = Array.from({ length: 4 }, (_, i): Item => ({
    id: uuid(i),
    parentId: i === 3 ? tree.itemId : null,
    position: i,
    kind: i === 0 ? 'tree' : 'note',
    markdown: 'Source ' + i,
    createdAt: 1,
    updatedAt: 2,
    deletedAt: null,
    restoreParentId: null,
    restoreIndex: null,
    color: null,
    done: false,
  }));
  const ancestorRetry =
    mode === 'ancestor-visit' ||
    mode === 'ancestor-edit' ||
    mode === 'ancestor-checkpoint';
  const descendant = { ...root, itemId: uuid(2) };
  const parentDraft = {
    key: composeKey(tree),
    markdown: 'Unvisited parent 🌳\r\n',
    revision: 7,
    updatedAt: 3,
  };
  if (mode === 'ancestor' || ancestorRetry) {
    items[1].kind = 'tree';
    items[1].parentId = tree.itemId;
    items[2].kind = 'tree';
    items[2].parentId = victim;
    if (ancestorRetry)
      items.push({ ...items[3], id: uuid(4), parentId: descendant.itemId });
  }
  const draft = 'Newer unrelated 🌲\r\n';
  let c: WorkspaceController | undefined;
  let index: CatalogWorkspaceIndex | undefined;
  try {
    await stageLibrary(
      db,
      profile,
      {
        items,
        drafts: ancestorRetry ? [parentDraft] : [],
        purgedIds: [],
        undoDeleteIds: [],
      },
      null,
    );
    const session = await CatalogSession.open(db, profile);
    const { epoch } = session.bound;
    const views = new WorkspaceWindows(session);
    index = new CatalogWorkspaceIndex(session);
    const updates: number[] = [];
    index.update = async (r) => {
      updates.push(r.sequence);
    };
    const repo = windowRepository(session, views, index, {
      reserved: 0,
      committed: 0,
    });
    const remove = repo.deleteItem.bind(repo);
    const attempts: import('../../../src/lib/platform/workspace').DeleteAttempt[] =
      [];
    repo.deleteItem = async (id, leave, attempt) => {
      check(attempt, 'Missing controller attempt.');
      attempts.push(structuredClone(attempt));
      return remove(id, leave, attempt);
    };
    c = new WorkspaceController(
      bindSessionRepository({
        current: () => repo,
        writes: sessionWriteQueue(),
        closed: () => false,
        recoveryOnly: () => false,
        preservingInput: () => false,
        plainLocal: () => true,
        load: () => repo.loadWorkspace(),
      }),
    );
    check(await c.start(), c.state.error);
    if (mode === 'ancestor') {
      const empty = { ...root, itemId: uuid(2) };
      check(await c.openLocation(empty), c.state.error);
      check(!c.state.snapshot.items.length, 'Expected an unmounted ancestor.');
      c.editSource(draft);
      check(await c.remove(victim), c.state.error);
      const saved = c.state.snapshot;
      check(
        saved.window?.location.scope === 'live' &&
          saved.window.location.itemId === tree.itemId &&
          c.state.location.itemId === tree.itemId &&
          c.state.activeKey === composeKey(tree) &&
          saved.window.order.join() === uuid(3),
        'Deleting an ancestor lost the surviving owner.',
      );
      const stored = await db.drafts.get([epoch, composeKey(empty)]);
      check(
        stored?.markdown === draft &&
          (await session.header(empty.itemId)).kind === 'note',
        'The empty exit did not demote or lost the draft.',
      );
      check(
        c.state.undoAction === 'Delete' &&
          attempts.length === 1 &&
          attempts[0].descendants[0]?.id === empty.itemId,
        'Missing captured subtree or Undo.',
      );
      check(await c.undoRemove(), c.state.error);
      check(
        (await session.header(victim)).parentId === tree.itemId &&
          (await session.header(empty.itemId)).kind === 'note' &&
          (await session.displayOrder(tree)).order.join() ===
            [victim, uuid(3)].join(),
        'Undo failed to restore the ancestor or promoted the exited note.',
      );
      check(await c.openLocation({ ...root, itemId: victim }), c.state.error);
      check(await c.enterItem(empty.itemId), c.state.error);
      check(
        c.state.source === draft &&
          JSON.stringify(await db.drafts.get([epoch, composeKey(empty)])) ===
            JSON.stringify(stored),
        'Reopening the empty descendant lost its exact composer draft.',
      );
      return 'passed';
    }
    if (mode === 'queued-scroll') {
      const page = c.loadVisibleRows([uuid(2)]);
      const deletion = c.remove(victim);
      check(await page, 'The queued scroll did not load.');
      check(
        !c.state.snapshot.items.some(({ id }) => id === victim),
        'The scroll did not evict the body.',
      );
      check(await deletion, c.state.error);
      check(
        attempts.length === 1 &&
          (await session.header(victim)).deletedAt === attempts[0].deletedAt &&
          c.state.undoAction === 'Delete',
        'The scrolled note did not enter Trash once.',
      );
      check(await c.undoRemove(), c.state.error);
      check(
        (await session.displayOrder(root)).order.join() ===
          attempts[0].before.join(),
        'Undo lost the original sibling order.',
      );
      return 'passed';
    }
    if (ancestorRetry) {
      check(await c.openLocation(descendant), c.state.error);
      check(
        !c.state.buffers[parentDraft.key],
        'The parent composer was already open.',
      );
    }
    const committed = mode === 'visit' || mode === 'ancestor-checkpoint';
    const fail = () => {
      throw Error('Injected Trash failure.');
    };
    if (committed) {
      const load = views.load.bind(views);
      views.load = async () => {
        views.load = load;
        return fail();
      };
    } else db.receipts.hook('creating', fail);
    try {
      check(
        !(await c.remove(victim)) &&
          c.state.mutationRetry &&
          !c.state.undoAction,
        'Expected the first attempt to fail before acknowledgment.',
      );
    } finally {
      if (!committed) db.receipts.hook('creating').unsubscribe(fail);
    }
    check(
      (await db.receipts.count()) === Number(committed),
      'Unexpected initial write count.',
    );
    const attempt = attempts[0];
    if (ancestorRetry) {
      const checkParent = (state: WorkspaceController['state']) => {
        const buffer = state.buffers[parentDraft.key];
        check(
          state.location.scope === 'live' &&
            state.location.itemId === tree.itemId &&
            state.ownerId === tree.itemId &&
            views.current().itemId === tree.itemId &&
            state.snapshot.window?.location.itemId === tree.itemId &&
            state.snapshot.window.order.join() === uuid(3),
          'Ancestor removal did not publish the surviving parent.',
        );
        check(
          buffer?.source === parentDraft.markdown &&
            buffer.revision === parentDraft.revision,
          'The surviving parent composer did not show its persisted draft.',
        );
        if (mode === 'ancestor-edit')
          check(
            state.activeKey === uuid(3) && state.source === items[3].markdown,
            'Retry took over the newer inline editor.',
          );
        else
          check(
            state.activeKey === parentDraft.key &&
              state.source === parentDraft.markdown &&
              state.revision === parentDraft.revision,
            'The active composer was left behind in the deleted tree.',
          );
      };
      if (mode === 'ancestor-visit') {
        check(await c.openLocation(root), c.state.error);
        check(await c.openLocation(descendant), c.state.error);
      } else if (mode === 'ancestor-edit') {
        index.search = async () => ({
          total: 1,
          matches: [{ item: items[3], lineIndex: 0 }],
        });
        c.setQuery(items[3].markdown);
        check(await c.waitForCurrentSearch(), c.state.searchError);
        check(await c.selectNote(uuid(3)), c.state.error);
      } else {
        c.editSource(draft);
        check(await c.flush(), c.state.error);
        checkParent(c.state);
        check(
          (await db.drafts.get([epoch, composeKey(descendant)]))?.markdown ===
            draft,
          'Lost the checkpointed descendant draft.',
        );
      }
      check(await c.retryMutation(), c.state.error);
      checkParent(c.state);
      const receipts = await db.receipts.toArray();
      check(
        receipts.length === 1 &&
          receipts[0].id === attempt.id &&
          JSON.stringify(attempts[1]) === JSON.stringify(attempt) &&
          c.state.undoAction === 'Delete' &&
          !c.state.mutationRetry,
        'Ancestor Retry did not acknowledge the original deletion exactly once.',
      );
      check(await c.undoRemove(), c.state.error);
      check(
        !c.state.undoAction &&
          c.state.redoAction === 'Delete' &&
          (await session.header(victim)).parentId === tree.itemId &&
          (await db.drafts.get([epoch, parentDraft.key]))?.markdown ===
            parentDraft.markdown,
        'Undo lost the parent draft or left an extra deletion in history.',
      );
      return 'passed';
    }
    if (mode === 'superseded') {
      await repo.setItemDone(victim, true);
      check(
        !(await c.retryMutation()),
        'Retried a stale delete after a saved change.',
      );
      check(
        (await session.header(victim)).deletedAt === null &&
          !c.state.undoAction &&
          (await db.receipts.count()) === 1,
        'A stale retry changed the library or history.',
      );
      return 'passed';
    }
    if (!committed) {
      c.editSource(draft);
      check(await c.flush(), c.state.error);
    }
    const at = mode === 'draft' ? root : tree;
    if (at === tree) check(await c.openLocation(tree), c.state.error);
    const stored = await db.drafts.get([epoch, composeKey(root)]);
    if (!committed)
      check(
        stored?.markdown === draft,
        'Checkpoint did not preserve the newer draft.',
      );
    await reject(() =>
      remove(victim, undefined, {
        ...attempt,
        deletedAt: attempt.deletedAt + 1,
      }),
    );
    check(await c.retryMutation(), c.state.error);
    check(
      c.state.undoAction === 'Delete' && !c.state.mutationRetry,
      'Acknowledged deletion was absent from history.',
    );
    check(
      JSON.stringify(attempts[1]) === JSON.stringify(attempt),
      'Retry changed the captured attempt.',
    );
    const snapshot = c.state.snapshot;
    check(
      c.state.location.itemId === at.itemId &&
        views.current().itemId === at.itemId &&
        c.state.activeKey === composeKey(at) &&
        snapshot.window?.location.itemId === at.itemId &&
        snapshot.window.order.join() ===
          (at === tree ? [uuid(3)] : [uuid(0), uuid(2)]).join(),
      'Retry took the user away from the current location.',
    );
    const [receipt] = await db.receipts.toArray();
    const change = receipt?.command.change;
    check(
      (await db.receipts.count()) === 1 &&
        updates.join() === '1' &&
        receipt.id === attempt.id &&
        receipt.command.at === attempt.deletedAt &&
        change.kind === 'trash' &&
        change.id === victim &&
        change.position === 1 &&
        change.location.itemId === null &&
        receipt.command.bound.revision === Number(!committed),
      'Retry lost the original identity, duplicated the action, or reused a stale binding.',
    );
    check(
      (await session.header(victim)).deletedAt === attempt.deletedAt,
      'Wrong deletion time.',
    );
    check(await c.undoRemove(), c.state.error);
    check(
      !c.state.undoAction &&
        c.state.redoAction === 'Delete' &&
        (await session.displayOrder(root)).order.join() ===
          attempt.before.join(),
      'Undo did not restore the exact order once.',
    );
    check(await c.redo(), c.state.error);
    check(
      c.state.location.itemId === at.itemId &&
        (await session.header(victim)).deletedAt === attempt.deletedAt &&
        updates.join() === '1,2,3',
      'Redo moved the view or changed the captured deletion.',
    );
    check(
      JSON.stringify(await db.drafts.get([epoch, composeKey(root)])) ===
        JSON.stringify(stored),
      'Retry or history traversal lost the unrelated draft.',
    );
    return 'passed';
  } finally {
    c?.dispose();
    index?.dispose();
    await db.delete();
  }
}
