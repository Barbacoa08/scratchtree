import {
  archiveWindowRecovery,
  exportWindowRecovery,
} from '../../../src/lib/catalog/window-recovery';
// Exercise parent-edge changes at the two pilot sizes. Two connections to
// one local database simulate a stale editor, not separate synced devices.
import { canonicalJson } from '../../../src/lib/sync/intents';
import {
  CatalogDatabase,
  type Command,
} from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { params, profile, uuid, workload } from './workload';

function check(ok: unknown, context: string): asserts ok {
  if (!ok) throw Error(context);
}
function equal(a: unknown, b: unknown, context: string) {
  check(canonicalJson(a) === canonicalJson(b), context);
}
async function refused(action: () => Promise<unknown>, context: string) {
  try {
    await action();
  } catch (error) {
    return String(error);
  }
  throw Error(context);
}

export async function structureCheck(db: CatalogDatabase, scale: number) {
  const { N, Q, F, T, W } = params(scale);
  const root = { scope: 'live', itemId: null } as const;
  const trash = { scope: 'trash', itemId: null } as const;
  const id = uuid(0),
    parent = uuid(1);
  const destination = { scope: 'live', itemId: parent } as const;
  let session = await CatalogSession.open(db, profile);
  const { epoch } = session.info;
  const reopen = async () => {
    db.close();
    await db.open();
    session = await CatalogSession.open(db, profile);
    check(session.info.epoch === epoch, 'epoch changed');
  };
  const orderRow = async (owner: string) => {
    const row = await db.orders.get([epoch, owner]);
    check(row, 'Missing order ' + owner);
    return row;
  };
  const order = async (owner: string) => (await orderRow(owner)).ids;
  const snapshot = async () => ({
    manifest: session.info,
    root: await orderRow('root:live'),
    destination: await orderRow(parent),
    trash: await orderRow('root:trash'),
    children: await orderRow(id),
    header: await db.headers.get([epoch, id]),
    body: await db.sources.get([epoch, id]),
    receipts: await db.receipts.count(),
  });
  const baseline = await snapshot();
  check(
    baseline.children.ids.length === W &&
      baseline.receipts === Q &&
      baseline.header &&
      baseline.body,
    'fixture mismatch',
  );
  const receiptRange = (first: number, last: number) =>
    db.receipts
      .where('[epoch+sequence]')
      .between([epoch, first], [epoch, last], true, true)
      .toArray();
  const initialReceipts = await receiptRange(1, Q);
  check(initialReceipts.length === Q, 'pending operations missing before move');
  const now = baseline.header.createdAt + N + 10;
  const retry = async (command: Command) => {
    const before = await snapshot();
    const inject = () => {
      throw Error('injected failure after order and item writes');
    };
    db.receipts.hook('creating', inject);
    try {
      const reason = await refused(
        () => session.commit(command),
        'uninterrupted write',
      );
      check(reason.includes('injected failure'), reason);
    } finally {
      db.receipts.hook('creating').unsubscribe(inject);
    }
    await reopen();
    equal(await snapshot(), before, 'incomplete rollback');
    check(
      !(await db.receipts.get([epoch, command.id])),
      'receipt survived abort',
    );
    const receipt = await session.commit(command);
    await reopen();
    const after = await snapshot();
    equal(
      await db.receipts.get([epoch, command.id]),
      receipt,
      'lost retry receipt',
    );
    equal(await session.commit(command), receipt, 'different retry receipt');
    await reopen();
    equal(await snapshot(), after, 'duplicated action');
    check(
      after.receipts === before.receipts + 1 &&
        after.manifest.pending === before.manifest.pending + 1,
      'lost receipts',
    );
  };
  const move = session.command({
    kind: 'move',
    id,
    location: root,
    position: 0,
    destination,
  });
  await retry(move);
  equal(
    await order('root:live'),
    baseline.root.ids.slice(1),
    'move changed neighbors',
  );
  equal(
    await order(parent),
    [...baseline.destination.ids, id],
    'move changed destination',
  );
  const moved = await session.header(id);
  check(moved.parentId === parent && moved.deletedAt === null, 'move header');
  const position = baseline.destination.ids.length;
  const remove = session.command({
    kind: 'trash',
    id,
    location: destination,
    position,
  });
  await retry(remove);
  equal(
    await order(parent),
    baseline.destination.ids,
    'delete changed destination',
  );
  equal(
    await order('root:trash'),
    [...baseline.trash.ids, id],
    'delete changed Trash',
  );
  const deleted = await session.header(id);
  check(
    deleted.parentId === null &&
      deleted.deletedAt !== null &&
      deleted.restoreIndex === position &&
      deleted.restoreParentId === parent,
    'restore fields',
  );
  const inTrash = { ...trash, itemId: id };
  await refused(
    () => session.read({ ...root, itemId: id }, 0, 1),
    'live read of trashed branch',
  );
  equal(
    (await session.read(inTrash, 0, 1)).order,
    baseline.children.ids,
    'wrong inherited Trash order',
  );
  const beforeReplay = await snapshot();
  await session.commit(move);
  await reopen();
  equal(await snapshot(), beforeReplay, 'old move revived a trashed tree');
  equal(
    (await session.lookup([id]))[0].markdown,
    baseline.body.markdown,
    'tree source',
  );
  equal(
    session.info.groups,
    baseline.manifest.groups,
    'lost hidden group membership',
  );

  // Compare every child with its original source, metadata, and the queued
  // completion edits, independently of the stored sibling ordering.
  const fixture = workload(scale, now).items as Iterable<
    import('../../../src/lib/domain/notes').Item
  >;
  const items = fixture[Symbol.iterator]();
  for (let i = 0; i < T; i++) items.next();
  let verifiedChildren = 0;
  for (let start = 0; start < W; start += 128) {
    const ids = Array.from({ length: Math.min(128, W - start) }, (_, i) =>
      uuid(T + start + i),
    );
    const actual = await session.lookup(ids);
    check(actual.length === ids.length, 'incomplete child batch');
    for (const [offset, item] of actual.entries()) {
      const i = T + start + offset;
      const next = items.next();
      check(!next.done, 'Incomplete generated library');
      const expected = next.value;
      if (i >= 500 && i < 500 + Q) {
        expected.done = i % 19 === 0;
        expected.updatedAt = now - N + i;
      }
      equal(item, expected, 'incorrect child at ' + i);
      verifiedChildren++;
    }
  }
  check(
    (await db.drafts.count()) === F && (await db.tombstones.count()) === N,
    'draft or purge count',
  );
  check(verifiedChildren === W, 'wrong verified count');
  // Prepare two edits from the same baseline on an unrelated live note. A
  // competing save must leave the losing source exactly once in recovery.
  const target = uuid(2);
  const edit = (markdown: string) =>
    session.command({
      kind: 'edit',
      id: target,
      version: 0,
      markdown,
      draft: { key: target, revision: 1 },
    });
  const losing = 'Unsynced branch\r\n雪 🌿';
  const winning = 'Other editor\n**later**';
  const waiting = edit(losing),
    concurrent = edit(winning);
  await session.reserve(waiting);
  const other = new CatalogDatabase(db.name);
  try {
    await (await CatalogSession.open(other, profile)).commit(concurrent);
  } finally {
    other.close();
  }
  await refused(() => session.commit(waiting), 'stale edit accepted');
  await reopen();
  check(session.interrupted === 1, 'lost reservation');
  const review = await exportWindowRecovery(db, profile);
  await archiveWindowRecovery(db, profile, review);
  await reopen();
  await refused(
    () => archiveWindowRecovery(db, profile, review),
    'old archival review accepted',
  );
  await refused(() => session.commit(waiting), 'late edit revived');
  await reopen();
  const recovery = await db.recovery.where('epoch').equals(epoch).toArray();
  check(
    recovery.length === 1 &&
      recovery[0].record.kind === 'source' &&
      recovery[0].record.id === waiting.id &&
      recovery[0].record.itemId === target &&
      recovery[0].record.markdown === losing,
    'incorrect recovery',
  );
  check(
    (await session.lookup([target]))[0].markdown === winning &&
      session.info.pending === Q + 3 &&
      (await db.receipts.count()) === Q + 3 &&
      !session.interrupted,
    'edit or receipt mismatch',
  );
  for (let index = 0; index < Q; index += 256) {
    const through = Math.min(index + 256, Q);
    equal(
      await receiptRange(index + 1, through),
      initialReceipts.slice(index, through),
      'prior pending command changed',
    );
  }
  return {
    verifiedChildren,
    verifiedPriorReceipts: Q,
    rolledBack: ['move', 'trash'],
    idempotentRetries: 2,
    staleMoveRetainedTrash: true,
    conflictingSourceRecovered: true,
    pending: session.info.pending,
  };
}
