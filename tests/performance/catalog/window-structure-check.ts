import { CatalogDatabase } from '../../../src/lib/catalog/database';
import { CatalogMove } from '../../../src/lib/catalog/catalog-move';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { windowRepository } from '../../../src/lib/catalog/window-repository';
import { CatalogWorkspaceIndex } from '../../../src/lib/catalog/workspace-index';
import {
  WorkspaceWindows,
  maxPinned,
} from '../../../src/lib/catalog/workspace-windows';
import {
  captureMoveProof,
  captureUndoDelete,
  deletionDescendants,
} from '../../../src/lib/domain/items';
import { directEntries, composeKey } from '../../../src/lib/domain/hierarchy';
import { captureHistoryEdit } from '../../../src/lib/domain/workspace-history';
import type {
  Item,
  Location,
  WorkspaceSnapshot,
} from '../../../src/lib/domain/notes';
import { canonicalJson, digest } from '../../../src/lib/sync/intents';
import { uuid } from './workload';
import { stageLibrary } from './transfer';

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
function equal(a: unknown, b: unknown, message: string) {
  check(canonicalJson(a) === canonicalJson(b), message);
}
async function reject(action: () => Promise<unknown>, message: string) {
  try {
    await action();
  } catch {
    return;
  }
  throw Error(message);
}

const root: Location = { scope: 'live', itemId: null };
const trash: Location = { scope: 'trash', itemId: null };
const parent = uuid(0);
const child = uuid(1);
const leaf = uuid(2);
const distant = uuid(175);
const detached = uuid(177);
const tree = { ...root, itemId: parent };
function fixture() {
  const items = Array.from({ length: 178 }, (_, n): Item => ({
    id: uuid(n),
    parentId: n === 1 ? parent : n === 2 ? child : null,
    kind: n < 2 ? 'tree' : 'note',
    position: n * 3,
    createdAt: 1,
    updatedAt: 2,
    done: false,
    color: null,
    deletedAt: n === 177 ? 2 : null,
    restoreParentId: n === 177 ? child : null,
    restoreIndex: n === 177 ? 5 : null,
    markdown: 'Source ' + n + ' 🌲\r\n',
  }));
  const drafts = [child, composeKey(parent), composeKey(leaf), distant].map(
    (key) => ({
      key,
      markdown: 'Keep ' + key,
      updatedAt: 3,
      revision: 1,
    }),
  );
  const groups = [
    { id: 'favorites', name: 'Favorites', itemIds: [leaf, distant, parent] },
  ];
  return { items, drafts, groups, undoDeleteIds: [detached], purgedIds: [] };
}

const order = (s: WorkspaceSnapshot, at: Location) =>
  directEntries(s, at).map((i) => i.id);

export async function audit(
  mode:
    | 'history'
    | 'purge'
    | 'navigation'
    | 'stale'
    | 'lost'
    | 'nested'
    | 'index'
    | 'capacity'
    | 'offline'
    | 'successor',
) {
  const db = new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
  const profile =
    mode === 'offline'
      ? ({ kind: 'offline', account: 'synthetic' } as const)
      : ({ kind: 'local' } as const);
  let index: CatalogWorkspaceIndex | undefined;
  try {
    const initial = fixture();
    if (mode === 'capacity') {
      initial.items = Array.from({ length: maxPinned + 1 }, (_, n): Item => ({
        ...initial.items[0],
        id: uuid(n),
        kind: n === maxPinned ? 'note' : 'tree',
        position: n,
      }));
      initial.drafts = [];
      initial.groups[0].itemIds = [uuid(0)];
      initial.undoDeleteIds = [];
    }
    if (mode === 'index') {
      for (let i = initial.items.length; i < 1200; i++)
        initial.items.push({
          ...initial.items[3],
          id: uuid(i),
          position: i * 3,
        });
    }
    if (mode === 'successor') {
      initial.items = initial.items.map((item, i) =>
        i >= 3
          ? { ...item, deletedAt: 2, restoreParentId: null, restoreIndex: i }
          : item,
      );
    }
    await stageLibrary(db, profile, initial, null);
    const session = await CatalogSession.open(db, profile);
    const { epoch } = session.bound;
    index = new CatalogWorkspaceIndex(session);
    const updates: number[] = [];
    index.update = async ({ sequence }) => {
      updates.push(sequence);
    };
    const views = new WorkspaceWindows(session);
    const repository = windowRepository(session, views, index, {
      reserved: 0,
      committed: 0,
    });
    const start = await repository.loadWorkspace();
    check(
      !start.items.some((i) => i.id === distant),
      'Expected a partial window.',
    );
    const structure = () => repository.readStructure!(session.bound.revision);
    if (mode === 'stale') {
      const target = await session.header(distant);
      const duplicate = {
        ...target,
        key: '00000000-0000-4000-8000-000000000001',
      };
      await db.headers.add(duplicate);
      await reject(
        structure,
        'Duplicate metadata was hidden by a key collision.',
      );
      await db.headers.delete([epoch, duplicate.key]);
    }
    if (mode === 'capacity') {
      const target = { ...root, itemId: uuid(maxPinned) };
      const newTree = uuid(maxPinned + 1);
      await reject(
        () =>
          repository.transitionLocation({
            from: root,
            to: target,
            promoteDestination: true,
          }),
        'Overflow promotion committed.',
      );
      await reject(
        () => repository.createChildTree({ id: newTree, parent: root }),
        'Overflow tree committed.',
      );
      await reject(
        () =>
          session.commit(
            session.command({
              kind: 'capture',
              request: {
                id: newTree,
                location: target,
                markdown: 'Would promote',
                draft: { key: composeKey(target), revision: 1 },
              },
            }),
          ),
        'Capture stranded an unreadable sidebar.',
      );
      equal(
        session.bound.sequence,
        0,
        'Rejected promotion advanced the journal.',
      );
      check(
        (await session.header(target.itemId)).kind === 'note',
        'Rejected promotion changed a header.',
      );
      const origin = { ...root, itemId: uuid(1) };
      await repository.transitionLocation({
        from: root,
        to: origin,
        promoteDestination: false,
      });
      const next = await repository.transitionLocation({
        from: origin,
        to: target,
        promoteDestination: true,
      });
      check(
        next.window?.navigation?.length === maxPinned,
        'The pin cap rejected a neutral swap.',
      );
      return 'passed';
    }
    if (mode === 'index') {
      const initialBinding = session.bound;
      const catalog = new CatalogMove(db);
      await catalog.build(session.bound);
      session.useStructureIndex(catalog);
      const scan = db.headers.where.bind(db.headers);
      db.headers.where = ((index: string) => {
        if (index === 'epoch')
          throw Error('Headers were scanned twice at the same generation.');
        return scan(index);
      }) as typeof db.headers.where;
      try {
        const first = await structure();
        check(
          first.items.find((item) => item.id === detached)?.restoreParentId ===
            child,
          'Lost restore metadata from warmed headers.',
        );
      } finally {
        db.headers.where = scan;
      }
      // Receipt keys are folded for IndexedDB, while command IDs retain their exact spelling.
      const operationId = 'AB000000-0000-4000-8000-000000000001';
      await repository.setItemDone(distant, true, operationId);
      const current = await structure();
      check(
        current.items.find((item) => item.id === distant)?.done,
        'Stale index supplied an old completion.',
      );
      const last = await db.receipts
        .where('[epoch+sequence]')
        .equals([epoch, 1])
        .first();
      check(last, 'Missing completion receipt.');
      check(
        last.command.id === operationId &&
          last.id === operationId.toLowerCase(),
        'Receipt lost the original operation identity.',
      );
      await catalog.update(last);
      check(
        !catalog.structureHeaders(db, initialBinding),
        'Mismatched sequence was accepted.',
      );
      check(
        catalog.structureHeaders(db, session.bound)?.get(distant)?.done,
        'Fresh header update was unavailable.',
      );
      const ids = initial.items.slice(178).map((i) => i.id);
      await repository.setItemsDone(ids, true);
      const bulk = await db.receipts
        .where('[epoch+sequence]')
        .equals([epoch, 2])
        .first();
      check(bulk, 'Missing range completion receipt.');
      const read = db.headers.bulkGet.bind(db.headers);
      db.headers.bulkGet = ((keys: [string, string][]) => {
        check(
          keys.length <= 512,
          'A bulk index update loaded the entire selection in one call.',
        );
        return read(keys);
      }) as typeof db.headers.bulkGet;
      try {
        await catalog.update(bulk);
      } finally {
        db.headers.bulkGet = read;
      }
      const refreshed = catalog.structureHeaders(db, session.bound);
      check(
        ids.every((id) => refreshed?.get(id)?.done),
        'Paged index omitted a completed note.',
      );
      const healthy = session.info;
      await db.manifest.put({ ...healthy, pending: 1 });
      await reject(
        () => CatalogSession.open(db, profile),
        'Local profile accepted a pending remote operation.',
      );
      await db.manifest.put({
        ...healthy,
        confirmed: { through: 1, peerEpoch: uuid(501) },
      });
      await reject(
        () => CatalogSession.open(db, profile),
        'Local profile accepted an external confirmation.',
      );
      await db.manifest.put(healthy);
      return 'passed';
    }
    if (mode === 'successor') {
      await repository.transitionLocation({
        from: root,
        to: trash,
        promoteDestination: false,
        expectedChildId: distant,
      });
      const saved = await repository.purgeItem({
        id: distant,
        location: trash,
        expectedSubtreeIds: [distant],
      });
      const next = uuid(176);
      check(
        saved.workspace.items.some((i) => i.id === next),
        'Purging an unmounted tail reset the window to its first page.',
      );
      const restored = await repository.restoreItem(next);
      check(
        restored.items.some((i) => i.id === detached),
        'Restore lost the next Trash neighbor.',
      );
      return 'passed';
    }
    const original = await structure();
    check(
      !original.window &&
        original.items.length === initial.items.length &&
        original.items.every((i) => i.markdown === '') &&
        !original.drafts.length,
      'Exposed saved source or partial structure.',
    );
    const before = order(original, root);
    const move = captureMoveProof(original, {
      operationId: crypto.randomUUID(),
      from: root,
      to: { ...root, itemId: distant },
      ids: [parent],
      beforeFrom: before,
      beforeTo: [],
      afterFrom: before.slice(1),
      afterTo: [parent],
    });
    const attempt = {
      id: crypto.randomUUID(),
      from: root,
      before,
      trash: [detached],
      deletedAt: 10,
      descendants: deletionDescendants(original, parent),
    };
    if (mode === 'offline') {
      await repository.moveItems(move);
      await repository.moveItems(move);
      const reopened = await CatalogSession.open(db, profile);
      check(
        reopened.info.pending === 1 &&
          reopened.bound.sequence === 1 &&
          !reopened.info.confirmed,
        'Offline move lost pending journal state.',
      );
      const receipt = await db.receipts.get([epoch, move.operationId!]);
      check(
        receipt?.command.change.kind === 'structure' && !receipt.confirmation,
        'Offline proof replaced by a local receipt.',
      );
      equal(
        receipt.command.change.intent,
        { kind: 'moveItems', request: move },
        'Offline move lost its proof.',
      );
      return 'passed';
    }
    if (mode === 'lost') {
      const commit = session.commit.bind(session);
      session.commit = async (command) => {
        session.commit = commit;
        await commit(command);
        throw Error('Injected loss after commit, before repository reply.');
      };
      await reject(
        () => repository.moveItems(move),
        'Lost storage reply was not simulated.',
      );
      const evidence = await repository.checkpointDraft(
        'compose',
        'Newer input',
        1,
      );
      check(
        evidence.drafts.some(
          (d) => d.key === 'compose' && d.markdown === 'Newer input',
        ),
        'Lost the newer checkpoint.',
      );
      equal(
        evidence.window?.order,
        move.afterFrom,
        'Stale view after lost storage reply.',
      );
      await repository.moveItems(move);
      equal(updates, [1], 'Lost reply duplicated the move.');
      const empty = { ...root, itemId: uuid(5) };
      await repository.transitionLocation({
        from: root,
        to: empty,
        promoteDestination: true,
      });
      const load = views.load.bind(views);
      views.load = async () => {
        views.load = load;
        throw Error('Lost exit reply.');
      };
      const exit = { from: empty, to: root, promoteDestination: false };
      await reject(
        () => repository.transitionLocation(exit),
        'Expected a lost exit reply.',
      );
      const afterExit = await repository.checkpointDraft(
        composeKey(empty),
        'After exit',
        2,
      );
      equal(
        afterExit.window?.location,
        root,
        'Checkpoint did not publish the successful exit.',
      );
      await reject(
        () => repository.transitionLocation({ ...exit, windowFocus: 'tail' }),
        'Changed transition matched a lost reply.',
      );
      await repository.transitionLocation(exit);
      equal(updates, [1, 2, 3], 'Lost exit repeated the demotion.');
      const hold = session.command({
        kind: 'capture',
        request: {
          id: uuid(300),
          location: root,
          draft: { key: 'compose', revision: 1 },
          markdown: 'Protected',
        },
      });
      await session.reserve(hold);
      await reject(
        () =>
          repository.deleteItem(uuid(4), undefined, {
            id: crypto.randomUUID(),
            from: root,
            before: move.afterFrom,
            trash: [detached],
            deletedAt: 15,
            descendants: [],
          }),
        'Protected capture was stranded by a leaf deletion.',
      );
      check((await db.holds.count()) === 1, 'Lost the outstanding protection.');
    } else if (mode === 'nested') {
      equal(
        await session.resolveLocation({ ...trash, itemId: detached }),
        trash,
        'A deleted leaf resolved to the live Root.',
      );
      await repository.deleteItem(parent, undefined, attempt);
      const underParent = { ...trash, itemId: parent };
      const independent = captureMoveProof(await structure(), {
        operationId: crypto.randomUUID(),
        ids: [detached],
        from: trash,
        to: underParent,
        beforeFrom: [detached, parent],
        afterFrom: [parent],
        beforeTo: [child],
        afterTo: [child, detached],
      });
      await repository.moveItems(independent);
      await repository.restoreItem(parent);
      const verified = await structure();
      equal(
        order(verified, trash),
        [detached],
        'Restoring a parent also restored an independent deletion.',
      );
      equal(
        order(verified, tree),
        [child],
        'A detached root remained in the live subtree.',
      );
      const survivor = await session.header(detached);
      check(
        survivor.deletedAt === 2 &&
          survivor.restoreParentId === child &&
          survivor.restoreIndex === 5,
        'Lost detached deletion metadata.',
      );
      const revoked = await structure();
      revoked.items.find((i) => i.id === child)!.parentId = null;
      revoked.groups![0].itemIds.length = 0;
      equal(
        await structure(),
        verified,
        'Caller mutation reached the metadata cache.',
      );
      await reject(
        () => repository.readStructure!(start.window!.generation),
        'Stale generation accepted.',
      );
    } else if (mode === 'history') {
      const edit = captureHistoryEdit(
        move.proof!.before,
        move.proof!.after,
        [parent],
        distant,
      )!;
      const request = {
        id: crypto.randomUUID(),
        actionId: move.operationId!,
        edit,
        direction: 'undo' as const,
        deletion: false,
      };
      const load = views.load.bind(views);
      views.load = async () => {
        views.load = load;
        throw Error('Simulate lost view acknowledgment.');
      };
      await reject(
        () => repository.moveItems(move),
        'Expected a lost view reply.',
      );
      check(
        (await session.header(parent)).parentId === distant,
        'Missing committed move.',
      );
      const receipt = await db.receipts.get([epoch, move.operationId!]);
      const record = receipt?.command.change;
      check(
        record?.kind === 'structure-proof' &&
          record.digest === (await digest(move.proof)) &&
          JSON.stringify(receipt).length <
            JSON.stringify(move.proof).length / 2,
        'Local receipt copied or lost complete proof evidence.',
      );
      const altered = structuredClone(move);
      altered.proof!.before.find((i) => i.id === leaf)!.position++;
      await reject(
        () => repository.moveItems(altered),
        'Changed proof matched a committed action.',
      );
      await repository.moveItems(move);
      check(
        (await session.header(distant)).kind === 'tree',
        'Destination remained a leaf.',
      );
      const invalidHistory = structuredClone(request);
      Object.assign(invalidHistory.edit.placements.before[0].placement, {
        markdown: 'Injected',
      });
      await reject(
        () => repository.applyHistory(invalidHistory),
        'Accepted history containing note content.',
      );
      await repository.applyHistory(request);
      await repository.applyHistory(request);
      check(
        (await session.header(distant)).kind === 'note',
        'Undo retained promotion.',
      );
      equal(
        order(await structure(), root),
        before,
        'Undo changed sparse sibling order.',
      );
      await repository.applyHistory({
        ...request,
        id: crypto.randomUUID(),
        direction: 'redo',
      });
      await reject(
        () => repository.applyHistory(request),
        'A stale replay acknowledged newer work.',
      );
      await reject(
        () => repository.moveItems(move),
        'Stale move receipt accepted.',
      );
      equal(
        updates,
        [1, 2, 3],
        'Repeated history or move changed the journal.',
      );
      const invalid = captureMoveProof(await structure(), {
        operationId: crypto.randomUUID(),
        ids: [child],
        from: tree,
        to: trash,
        beforeFrom: [child],
        afterFrom: [],
        beforeTo: [detached],
        afterTo: [detached, child],
      });
      const changed = structuredClone(invalid);
      changed.proof!.after.find((i) => i.id === child)!.restoreIndex = 42;
      await reject(
        () => repository.moveItems(changed),
        'Forged deletion outcome.',
      );
      await repository.moveItems(invalid);
      check(
        (await session.header(child)).deletedAt === invalid.deletedAt,
        'Missing deletion time.',
      );
      await repository.undoDelete(captureUndoDelete(await structure()));
      check(
        (await session.header(child)).parentId === parent,
        'Lost restore parent.',
      );
    } else if (mode === 'purge') {
      await reject(
        () =>
          repository.deleteItem(parent, undefined, {
            ...attempt,
            descendants: [],
          }),
        'Stale descendant membership.',
      );
      await repository.deleteItem(parent, undefined, attempt);
      await repository.deleteItem(parent, undefined, attempt);
      await repository.transitionLocation({
        from: root,
        to: trash,
        promoteDestination: false,
      });
      const purge = {
        id: parent,
        location: trash,
        expectedSubtreeIds: [parent, child, leaf],
      };
      await reject(
        () =>
          repository.purgeItem({
            ...purge,
            expectedSubtreeIds: [parent, child],
          }),
        'Partial purge succeeded.',
      );
      const state = async () => Promise.all(db.tables.map((t) => t.toArray()));
      const prior = await state();
      const source = await db.sources.get([epoch, leaf]);
      check(source, 'Missing synthetic child source.');
      await db.sources.put({ ...source, version: source.version + 1 });
      const corrupt = await state();
      await reject(
        () => repository.purgeItem(purge),
        'Purged a mismatched saved source.',
      );
      equal(
        await state(),
        corrupt,
        'A failed source check changed stored rows.',
      );
      await db.sources.put(source);
      const fail = () => {
        throw Error('Injected after writes.');
      };
      db.receipts.hook('creating', fail);
      try {
        await reject(
          () => repository.purgeItem(purge),
          'Expected a transaction abort.',
        );
      } finally {
        db.receipts.hook('creating').unsubscribe(fail);
      }
      equal(await state(), prior, 'Rollback changed stored rows.');
      const result = await repository.purgeItem(purge);
      equal(
        result.removedIds,
        [parent, child, leaf],
        'Missing purge acknowledgment.',
      );
      await repository.purgeItem(purge);
      equal(updates, [1, 2], 'Purge duplicated its receipt.');
      equal(
        (await db.tombstones.toArray()).map((t) => t.id),
        [parent, child, leaf],
        'Lost tombstones.',
      );
      equal(
        (await db.drafts.toArray()).map((d) => d.key),
        [distant],
        'Deleted unrelated draft.',
      );
      equal(session.info.groups?.[0].itemIds, [distant], 'Stale membership.');
      equal(session.info.undoDeleteIds, [], 'Stale Undo group.');
      const survivor = await session.header(detached);
      check(
        survivor.restoreParentId === null && survivor.restoreIndex === 5,
        'Detached root lost its ordinal.',
      );
      await reject(
        () => repository.createChildTree({ id: parent, parent: root }),
        'Resurrected a purged identity.',
      );
    } else if (mode === 'navigation') {
      const to = { ...root, itemId: distant };
      await repository.transitionLocation({
        from: root,
        to,
        promoteDestination: true,
      });
      const input = { id: uuid(200), parent: tree, leave: to };
      const saved = await repository.createChildTree(input);
      check(
        saved.window?.location.itemId === input.id,
        'Child creation did not navigate.',
      );
      check(
        (await session.header(distant)).kind === 'note',
        'Failed to demote empty origin.',
      );
      await repository.transitionLocation({
        from: { ...root, itemId: input.id },
        to: tree,
        promoteDestination: false,
      });
      check(
        (await session.header(input.id)).kind === 'note',
        'Empty child remained a tree.',
      );
      await repository.promoteItem(input.id);
      const reorder = {
        id: input.id,
        group: tree,
        toIndex: 0,
        attempt: { id: crypto.randomUUID(), before: [child, input.id] },
      };
      await repository.reorderItem(reorder);
      await repository.reorderItem(reorder);
      equal(
        order(await structure(), tree),
        [input.id, child],
        'Wrong child order.',
      );
      check(
        (await session.header(child)).updatedAt === 2,
        'Reorder touched neighbor content.',
      );
      await repository.restoreItem(detached);
      check(
        (await session.header(detached)).parentId === child,
        'Failed to restore under its owner.',
      );
    } else {
      const partial = captureMoveProof(
        {
          items: original.items.filter((i) => i.id !== leaf),
          drafts: [],
          undoDeleteIds: [detached],
        },
        { ...move, proof: undefined },
      );
      await reject(
        () => repository.moveItems(partial),
        'Accepted a partial proof.',
      );
      await reject(
        () => repository.moveItems({ ...move, operationId: 'wrong' }),
        'Accepted invalid operation ID.',
      );
      await reject(
        () =>
          repository.transitionLocation({
            from: root,
            to: { ...root, itemId: distant },
            expectedChildId: leaf,
            promoteDestination: true,
          }),
        'Promoted before checking expected result.',
      );
      check(
        (await session.header(distant)).kind === 'note',
        'Failed navigation wrote a promotion.',
      );
      const peer = await CatalogSession.open(db, profile);
      await peer.checkpoint({
        key: 'compose',
        markdown: 'peer',
        revision: 1,
        updatedAt: 4,
      });
      await reject(
        () => repository.moveItems(move),
        'Retargeted after competing write.',
      );
      await reject(structure, 'Returned stale metadata after competing write.');
      equal(updates, [], 'Rejected commands produced a receipt.');
    }
    const reopened = await CatalogSession.open(db, profile);
    check(
      reopened.info.pending === 0 && reopened.info.sequence === updates.length,
      'Journal accounting changed.',
    );
    const [saved] = await reopened.lookup([distant]);
    check(
      saved.markdown === initial.items[175].markdown && saved.id === distant,
      'Lost offscreen Markdown.',
    );
    const kept = await db.drafts.get([epoch, distant]);
    check(
      kept?.markdown === initial.drafts.at(-1)?.markdown,
      'Lost remote draft.',
    );
    return 'passed';
  } finally {
    index?.dispose();
    await db.delete();
  }
}
