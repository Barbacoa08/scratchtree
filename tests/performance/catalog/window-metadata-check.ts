import {
  CatalogDatabase,
  type Receipt,
} from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { windowRepository } from '../../../src/lib/catalog/window-repository';
import { CatalogWorkspaceIndex } from '../../../src/lib/catalog/workspace-index';
import {
  maxPinned,
  WorkspaceWindows,
} from '../../../src/lib/catalog/workspace-windows';
import {
  GroupChangedError,
  workspaceGroups,
} from '../../../src/lib/domain/groups';
import { FAVORITES_GROUP_ID, type Item } from '../../../src/lib/domain/notes';
import type { Repository } from '../../../src/lib/platform/workspace';
import { stageLibrary } from './transfer';
import { uuid } from './workload';

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message);
}

async function reject(action: () => Promise<unknown>, message: string) {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw Error(message);
}

const profile = { kind: 'local' } as const;
const first = uuid(0);
const distant = uuid(50);
const trashChild = uuid(51);
const trashParent = uuid(52);
const absent = uuid(80);
const groupId = uuid(90);
const wideRange = Array.from({ length: 600 }, (_, n) => uuid(2000 + n));
const initial = Array.from({ length: 54 }, (_, n): Item => ({
  id: uuid(n),
  kind: n === 52 ? 'tree' : 'note',
  parentId: n === 51 ? trashParent : null,
  position: n,
  markdown: 'Synthetic source ' + n + '\r\n',
  done: n === 1,
  color: null,
  deletedAt: n === 52 ? 2 : null,
  createdAt: 1,
  updatedAt: n === 52 ? 2 : 1,
  restoreParentId: null,
  restoreIndex: null,
}));

async function drafts(repo: Repository, session: CatalogSession) {
  const { db } = session;
  await repo.checkpointDraft('compose', 'Scoped draft 📝', 0);
  await repo.checkpointDraft(distant, 'Off-window draft', 1);
  await reject(
    () => repo.discardDraft(distant, 0),
    'An outdated revision discarded a newer draft.',
  );
  const request = {
    id: absent,
    location: { scope: 'live' as const, itemId: null },
    markdown: 'Scoped draft 📝',
    draft: { key: 'compose', revision: 0 },
  };
  // Discard cannot invalidate a protected capture in the same binding.
  await repo.reserveCapture!(request);
  await reject(
    () => repo.discardDraft('compose', 0),
    'Discard invalidated a protected submission.',
  );
  check(
    (await session.displayDrafts(['compose']))[0]?.markdown ===
      request.markdown,
    'Discard lost the protected draft.',
  );
  repo.markCaptureReturned!(request, 1);
  await repo.checkpointDraft('compose', request.markdown, 1);
  const before = session.bound;
  const next = await repo.discardDraft('compose', 1);
  check(
    !next.drafts.some(({ key }) => key === 'compose'),
    'Discard left the current composer draft.',
  );
  check(
    session.info.drafts === 1 &&
      session.info.draftBytes === 'Off-window draft'.length,
    'Discard damaged checkpoint accounting.',
  );
  check(
    session.bound.sequence === before.sequence &&
      session.bound.revision === before.revision + 1,
    'Discard changed the shared sequence.',
  );
  check((await db.receipts.count()) === 0, 'Discard created a shared receipt.');
  await repo.discardDraft('compose');
  check(
    session.bound.revision === before.revision + 1,
    'Repeated discard changed the generation.',
  );
  check(
    (await session.displayDrafts([distant]))[0]?.markdown ===
      'Off-window draft',
    'Discard damaged another scoped draft.',
  );

  // A second session's new checkpoint invalidates this generation. The
  // original discard cannot target the newer checkpoint.
  const peer = await CatalogSession.open(db, profile);
  await peer.checkpoint({
    key: distant,
    markdown: 'New draft',
    revision: 2,
    updatedAt: 2,
  });
  await reject(
    () => repo.discardDraft(distant),
    'A stale discard cleared newer input.',
  );
  check(
    (await peer.displayDrafts([distant]))[0]?.markdown === 'New draft',
    'New input was not preserved.',
  );
}

async function completion(repo: Repository, session: CatalogSession) {
  const existing = uuid(1);
  const ids = [first, distant, existing];
  await reject(
    () => repo.setItemsDone([first, absent], true),
    'Completion accepted a missing member.',
  );
  await reject(
    () => repo.setItemsDone([first, first], true),
    'Completion accepted duplicate identities.',
  );
  check(
    !(await session.lookup([first]))[0].done,
    'Rejected completion changed a member.',
  );
  check(session.info.sequence === 0, 'Rejected completion wrote a receipt.');

  const operation = uuid(100);
  const fail = (_mods: unknown, [, key]: [string, string]) => {
    if (key === distant) throw Error('Injected completion write failure.');
  };
  session.db.headers.hook('updating', fail);
  try {
    const aborted = await reject(
      () => repo.setItemsDone(ids, true, operation),
      'Completion skipped the injected write failure.',
    );
    check(
      String(aborted).includes('Injected completion write failure'),
      'Completion failed outside the intended write point.',
    );
  } finally {
    session.db.headers.hook('updating').unsubscribe(fail);
  }
  check(
    (await session.lookup([first, distant])).every(({ done }) => !done) &&
      (await session.db.receipts.count()) === 0,
    'A failed batch left saved completion or a receipt.',
  );
  await repo.setItemsDone(ids, true, operation);
  const saved = await session.lookup(ids);
  check(
    saved.every(({ done }) => done),
    'Completion omitted an off-window note.',
  );
  check(
    saved[0].updatedAt > 1 &&
      saved[1].updatedAt > 1 &&
      saved[2].updatedAt === 1,
    'Completion touched the wrong timestamps.',
  );
  check(
    saved.every(
      (item) =>
        item.markdown === initial.find(({ id }) => id === item.id)?.markdown,
    ),
    'Completion changed Markdown.',
  );
  const replay = await repo.setItemsDone(ids, true, operation);
  check(
    replay.items.find(({ id }) => id === first)?.done &&
      session.bound.sequence === 1,
    'Completion replay wrote twice or kept stale display data.',
  );
  await repo.setItemDone(distant, false, uuid(101));
  await reject(
    () => repo.setItemsDone(ids, true, operation),
    'Old completion replay overwrote newer completion.',
  );
  check(
    !(await session.lookup([distant]))[0].done,
    'Newer completion was lost.',
  );
}

async function wideCompletion(repo: Repository, session: CatalogSession) {
  const operation = uuid(100);
  const tail = wideRange.at(-1);
  const fail = (_mods: unknown, [, key]: [string, string]) => {
    if (key === tail) throw Error('Injected failure in the final batch.');
  };
  session.db.headers.hook('updating', fail);
  try {
    const aborted = await reject(
      () => repo.setItemsDone(wideRange, true, operation),
      'Completion skipped the injected final batch failure.',
    );
    check(
      String(aborted).includes('failure in the final batch'),
      'Wrong batch failure.',
    );
  } finally {
    session.db.headers.hook('updating').unsubscribe(fail);
  }
  check(
    (await session.metadata(wideRange)).every(({ done }) => !done) &&
      (await session.db.receipts.count()) === 0,
    'A failed final batch left earlier batches committed.',
  );
  await repo.setItemsDone(wideRange, true, operation);
  const completed = await session.metadata(wideRange);
  check(
    completed.length === wideRange.length &&
      completed.every(({ done }) => done),
    'Completion omitted some of the exact wide-range targets.',
  );
  const receipt = await session.db.receipts.get([
    session.bound.epoch,
    operation,
  ]);
  check(
    receipt?.touched?.join(',') === wideRange.join(',') &&
      (await session.db.receipts.count()) === 1,
    'The wide completion did not produce one exact receipt.',
  );
}

async function color(
  repo: Repository,
  session: CatalogSession,
  views: WorkspaceWindows,
) {
  const key: [string, string] = [session.bound.epoch, first];
  const source = await session.db.sources.get(key);
  check(source, 'The color target source was missing from the fixture.');
  await session.db.sources.put({ ...source, markdown: 'Damaged source' });
  await reject(
    () => repo.setItemColor(first, 'red'),
    'A color change accepted a mismatched source pair.',
  );
  check(
    (await session.header(first)).color === null &&
      (await session.db.receipts.count()) === 0,
    'A damaged source caused a partial color write.',
  );
  await session.db.sources.put(source);
  await reject(
    () => repo.setItemColor(first, 'bogus' as never),
    'Invalid color was accepted.',
  );
  const original = views.refresh.bind(views);
  const operation = uuid(100);
  views.refresh = async () => {
    views.refresh = original;
    throw Error('Dropped presentation acknowledgment.');
  };
  await reject(
    () => repo.setItemColor(first, 'blue', operation),
    'Dropped response was not reproduced.',
  );
  const saved = await repo.setItemColor(first, 'blue', operation);
  check(
    saved.items.find(({ id }) => id === first)?.color === 'blue',
    'Color replay did not refresh the card.',
  );
  check(session.bound.sequence === 1, 'Color replay touched the note twice.');
  await repo.setItemColor(first, null, uuid(101));
  await reject(
    () => repo.setItemColor(first, 'blue', operation),
    'Old color replay overwrote newer color.',
  );
  const reopened = await CatalogSession.open(session.db, profile);
  const [note] = await reopened.lookup([first]);
  check(
    note.color === null && note.markdown === initial[0].markdown,
    'Color removal or exact source did not survive reopen.',
  );
}

async function groups(repo: Repository, session: CatalogSession) {
  const favorite = {
    type: 'setGroupMembership',
    groupId: FAVORITES_GROUP_ID,
    itemIds: [distant],
    present: true,
  } as const;
  const capture = await repo.captureGroupHistory?.(favorite);
  const attempt = {
    id: uuid(100),
    membership:
      capture?.redo.type === 'editGroupMemberships'
        ? capture.redo.edits[0]
        : undefined,
  };
  const added = await repo.changeGroups(favorite, attempt);
  check(
    capture && workspaceGroups(added)[0].itemIds[0] === distant,
    'Off-window membership or its history is missing.',
  );
  check(
    workspaceGroups(await repo.changeGroups(favorite, attempt))[0]
      .itemIds[0] === distant,
    'Exact membership replay failed.',
  );
  check(
    (await reject(
      () => repo.changeGroups({ ...favorite, itemIds: [first] }, attempt),
      'A different membership reused the original identity.',
    )) instanceof GroupChangedError,
    'An invalid group replay did not surface the group error.',
  );
  const invalid = await reject(
    () => repo.changeGroups({ ...favorite, itemIds: [trashChild] }),
    'Inherited Trash was accepted into Favorites.',
  );
  check(
    invalid instanceof GroupChangedError,
    'Invalid membership did not surface the group error.',
  );
  const group = { id: groupId, name: 'Synthetic group', itemIds: [distant] };
  const create = { type: 'createGroup', group } as const;
  const history = await repo.captureGroupHistory?.(create);
  check(history, 'Group creation lacks history.');
  await repo.changeGroups(create, { id: uuid(101), inverse: history.undo });
  await repo.changeGroups(capture.undo, { id: uuid(102) });
  check(
    (await reject(
      () => repo.changeGroups(favorite, attempt),
      'Old group replay reapplied a change after Undo.',
    )) instanceof GroupChangedError,
    'An undone group replay did not surface the group error.',
  );
  await repo.changeGroups(capture.redo, { id: uuid(103) });
  await repo.changeGroups(history.undo, {
    id: uuid(104),
    inverse: history.redo,
  });
  const restored = await repo.changeGroups(history.redo, {
    id: uuid(105),
    inverse: history.undo,
  });
  check(
    workspaceGroups(restored)
      .map(({ id }) => id)
      .join(',') === `favorites,${groupId}`,
    'Group undo and redo lost exact order.',
  );
  const reopened = await CatalogSession.open(session.db, profile);
  check(
    reopened.info.groups?.every(({ itemIds }) => itemIds.join(',') === distant),
    'Group memberships did not survive reopen.',
  );
  check(
    reopened.bound.sequence === 6,
    'Group replay or validation wrote an extra sequence.',
  );
}

async function pinLimit(repo: Repository, session: CatalogSession) {
  const error = await reject(
    () =>
      repo.changeGroups({
        type: 'setGroupMembership',
        groupId: FAVORITES_GROUP_ID,
        itemIds: [first],
        present: true,
      }),
    'A group change exceeded the sidebar pin limit.',
  );
  check(
    String(error).includes('sidebar exceeds'),
    'The pin limit was not enforced.',
  );
  check(
    session.bound.sequence === 0 &&
      !session.info.groups &&
      (await session.db.receipts.count()) === 0,
    'An over-limit group change was committed.',
  );
  const loaded = await repo.loadWorkspace();
  check(
    loaded.window?.navigation?.length === maxPinned,
    'The original sidebar no longer opens after rejecting the group.',
  );
}

async function checkpointRetry(repo: Repository, session: CatalogSession) {
  const { db } = session;
  const { epoch } = session.bound;
  async function rollBack(write: () => Promise<unknown>) {
    const submitted: Receipt[] = [];
    const fail = (_key: unknown, receipt: Receipt) => {
      submitted.push(structuredClone(receipt));
      throw Error('Injected failure writing metadata receipt.');
    };
    db.receipts.hook('creating', fail);
    try {
      await reject(write, 'The injected transaction failure was skipped.');
    } finally {
      db.receipts.hook('creating').unsubscribe(fail);
    }
    check(
      submitted.length === 1 &&
        !(await db.receipts.get([epoch, submitted[0].id])),
      'The metadata transaction did not roll back.',
    );
    return submitted[0];
  }
  async function afterCheckpoint(
    write: () => Promise<unknown>,
    changed: () => Promise<unknown>,
  ) {
    const failed = await rollBack(write);
    const text = 'Unrelated input 🌲 ' + failed.sequence;
    await repo.checkpointDraft('compose', text, failed.sequence);
    const bound = session.bound;
    check(
      bound.sequence === failed.command.bound.sequence &&
        bound.revision === failed.command.bound.revision + 1,
      'Expected a draft-only revision.',
    );
    const draft = await db.drafts.get([epoch, 'compose']);
    await reject(changed, 'Changed request reused the pending identity.');
    await write();
    await write();
    const stored = await db.receipts.get([epoch, failed.id]);
    check(
      stored &&
        stored.sequence === failed.sequence &&
        session.bound.sequence === failed.sequence &&
        JSON.stringify(stored.command) ===
          JSON.stringify({ ...failed.command, bound }),
      'Retry changed the original metadata intent or committed more than once.',
    );
    check(
      draft?.markdown === text &&
        JSON.stringify(await db.drafts.get([epoch, 'compose'])) ===
          JSON.stringify(draft),
      'The unrelated checkpoint changed during Retry.',
    );
  }
  await afterCheckpoint(
    () => repo.setItemsDone([first, distant], true, uuid(100)),
    () => repo.setItemsDone([first], true, uuid(100)),
  );
  await afterCheckpoint(
    () => repo.setItemColor(distant, 'blue', uuid(101)),
    () => repo.setItemColor(distant, 'red', uuid(101)),
  );
  const favorite = {
    type: 'setGroupMembership',
    groupId: FAVORITES_GROUP_ID,
    itemIds: [distant],
    present: true,
  } as const;
  const history = await repo.captureGroupHistory?.(favorite);
  check(
    history?.redo.type === 'editGroupMemberships',
    'Missing membership precondition.',
  );
  const attempt = { id: uuid(102), membership: history.redo.edits[0] };
  await afterCheckpoint(
    () => repo.changeGroups(favorite, attempt),
    () => repo.changeGroups({ ...favorite, itemIds: [first] }, attempt),
  );
  const saved = await session.header(distant);
  check(
    saved.done &&
      saved.color === 'blue' &&
      session.info.groups?.[0].itemIds[0] === distant,
    'Metadata Retry lost a completion, color, or group.',
  );
  const stale = () => repo.setItemColor(distant, 'red', uuid(103));
  await rollBack(stale);
  await repo.setItemDone(distant, false, uuid(104));
  await reject(stale, 'A saved change was mistaken for a draft-only revision.');
  check(
    (await session.header(distant)).color === 'blue' &&
      (await db.receipts.count()) === 4,
    'A stale metadata retry changed saved work.',
  );
  const abandoned = () => repo.setItemColor(first, 'red', uuid(105));
  const latest = () => repo.setItemColor(first, 'blue', uuid(106));
  await rollBack(abandoned);
  await rollBack(latest);
  await reject(
    abandoned,
    'An abandoned attempt was admitted as a fresh write.',
  );
  await latest();
  check(
    (await session.header(first)).color === 'blue' &&
      (await db.receipts.count()) === 5,
    'A superseded attempt displaced the most recent retry.',
  );
}

export async function audit(
  action:
    | 'drafts'
    | 'completion'
    | 'wide completion'
    | 'color'
    | 'groups'
    | 'checkpoint retry'
    | 'pin limit',
) {
  const db = new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
  let index: CatalogWorkspaceIndex | undefined;
  try {
    const trees =
      action === 'pin limit'
        ? Array.from({ length: maxPinned - 1 }, (_, n): Item => ({
            ...initial[0],
            id: uuid(1000 + n),
            kind: 'tree',
            position: initial.length + n,
          }))
        : [];
    const wide =
      action === 'wide completion'
        ? wideRange.map((id, n) => ({
            ...initial[0],
            id,
            position: initial.length + n,
          }))
        : [];
    await stageLibrary(
      db,
      profile,
      {
        items: [...initial, ...trees, ...wide],
        drafts: [],
        purgedIds: [],
        undoDeleteIds: [],
      },
      null,
    );
    const session = await CatalogSession.open(db, profile);
    const views = new WorkspaceWindows(session);
    index = new CatalogWorkspaceIndex(session);
    const repo = windowRepository(session, views, index, {
      reserved: 0,
      committed: 0,
    });
    const opened = await repo.loadWorkspace();
    check(
      opened.items.some(({ id }) => id === first) &&
        !opened.items.some(({ id }) => id === distant),
      'The probe must have a partial window.',
    );
    await {
      drafts,
      completion,
      'wide completion': wideCompletion,
      color,
      groups,
      'checkpoint retry': checkpointRetry,
      'pin limit': pinLimit,
    }[action](repo, session, views);
    return 'passed';
  } finally {
    index?.dispose();
    await db.delete();
  }
}
