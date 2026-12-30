import {
  archiveWindowRecovery,
  exportWindowRecovery,
} from '../../../src/lib/catalog/window-recovery';
import {
  CatalogDatabase,
  type Receipt,
} from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { rebindQueuedCapture } from '../../../src/lib/catalog/queued-capture';
import { stageLibrary } from './transfer';
import { canonicalJson } from '../../../src/lib/sync/intents';

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Unexpected queued capture outcome.');
}
async function reject(action: () => Promise<unknown>) {
  try {
    await action();
  } catch {
    return;
  }
  throw Error('Unexpected queue admission.');
}

export async function audit() {
  const db = new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
  const profile = { kind: 'local' } as const;
  try {
    await stageLibrary(
      db,
      profile,
      { items: [], purgedIds: [], drafts: [], undoDeleteIds: [] },
      null,
    );
    const session = await CatalogSession.open(db, profile);
    const capture = (revision: number, trash = false) =>
      session.command({
        kind: 'capture',
        request: {
          id: crypto.randomUUID(),
          location: { scope: trash ? 'trash' : 'live', itemId: null },
          markdown: 'identical 🌲\r\n',
          draft: { key: trash ? 'compose:trash' : 'compose', revision },
        },
      });
    const a = capture(1),
      b = capture(3),
      c = capture(5),
      d = capture(7, true),
      e = capture(3),
      f = capture(10);
    for (const command of [a, b, c, d, e, f]) await session.reserve(command);
    const other = await CatalogSession.open(db, profile);
    const active = canonicalJson(await db.manifest.get('active'));
    const reserved = canonicalJson(await db.holds.toArray());
    await reject(() => other.commit(a));
    check(
      active === canonicalJson(await db.manifest.get('active')) &&
        reserved === canonicalJson(await db.holds.toArray()) &&
        !(await db.receipts.count()),
    );
    const first = await session.commit(a);
    // The same receipt chain cannot transfer an interrupted queue to a
    // newly opened session, even with the original bytes and revision.
    const competing = await CatalogSession.open(db, profile);
    await reject(() => rebindQueuedCapture(competing, b, [first]));
    const second = await session.commit(
      await rebindQueuedCapture(session, b, [first]),
    );
    const chain = [first, second];
    const before = canonicalJson(await db.holds.toArray());
    for (const wrong of [
      [],
      [first],
      [second],
      [second, first],
      [first, first],
      [first, { ...second, sequence: 99 }],
      [first, { ...second, command: { ...second.command, at: 1 } }],
    ] as Receipt[][]) {
      await reject(() => rebindQueuedCapture(session, c, wrong));
    }
    await reject(() => rebindQueuedCapture(session, { ...c, at: 1 }, chain));
    await reject(() => rebindQueuedCapture(session, d, chain));
    await reject(() => rebindQueuedCapture(session, e, chain));
    check(before === canonicalJson(await db.holds.toArray()));
    const updated = await rebindQueuedCapture(session, c, chain);
    check(
      canonicalJson(updated) ===
        canonicalJson(await rebindQueuedCapture(session, c, chain)),
    );
    const third = await session.commit(updated);
    check(
      canonicalJson(await session.commit(updated)) === canonicalJson(third),
    );
    check(
      (await db.receipts.count()) === 3 && (await db.headers.count()) === 3,
    );
    const peer = await CatalogSession.open(db, profile);
    await peer.checkpoint({
      key: 'compose',
      revision: 12,
      markdown: 'later',
      updatedAt: Date.now(),
    });
    await reject(() => rebindQueuedCapture(session, f, [first, second, third]));
    db.close();
    await db.open();
    const reopened = await CatalogSession.open(db, profile);
    await reject(() =>
      rebindQueuedCapture(reopened, f, [first, second, third]),
    );
    const review = await exportWindowRecovery(db, profile);
    await archiveWindowRecovery(db, profile, review);
    check((await db.holds.count()) === 0 && (await db.recovery.count()) === 3);
    check(
      (await db.receipts.count()) === 3 && (await db.headers.count()) === 3,
    );
    return 'passed';
  } finally {
    await db.delete();
  }
}
