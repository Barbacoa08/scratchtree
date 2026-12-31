import {
  archiveWindowRecovery,
  exportWindowRecovery,
} from '../../../src/lib/catalog/window-recovery';
import { CatalogDatabase } from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { stageLibrary, exportLibrary, restoreLibrary } from './transfer';
import { workload } from './workload';
import type { Item } from '../../../src/lib/domain/notes';
function check(value: unknown, why: string): asserts value {
  if (!value) throw Error(why);
}
async function reject(work: () => Promise<unknown>, expected?: RegExp) {
  try {
    await work();
  } catch (error) {
    if (expected && !expected.test(String(error))) throw error;
    return;
  }
  throw Error('Unexpected success.');
}
export async function audit() {
  const db = new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
  const other = new CatalogDatabase(db.name + '-other');
  const profile = { kind: 'local' } as const;
  const root = { itemId: null, scope: 'live' } as const;
  const seed = (workload(100).items as Iterable<Item>)[Symbol.iterator]();
  const first: Item = seed.next().value;
  const last: Item = seed.next().value;
  last.updatedAt = Number.MAX_SAFE_INTEGER;
  try {
    await stageLibrary(
      db,
      profile,
      { items: [first, last], purgedIds: [], drafts: [], undoDeleteIds: [] },
      null,
    );
    const before = await CatalogSession.open(db, profile);
    const peer = await CatalogSession.open(db, profile);
    const request = {
      location: root,
      id: crypto.randomUUID(),
      markdown: 'unsaved 雪\r\n',
      draft: { key: 'compose', revision: 1 },
    };
    const interrupted = before.command({ kind: 'capture', request });
    const edit = before.command({
      kind: 'edit',
      id: first.id,
      markdown: 'competing 🌲',
      draft: { key: first.id, revision: 1 },
      version: 0,
    });
    await before.reserve(interrupted);
    await before.reserve(edit);
    await peer.commit(
      peer.command({
        kind: 'edit',
        id: first.id,
        markdown: 'peer',
        version: 0,
        draft: { key: first.id, revision: 0 },
      }),
    );
    db.close();
    await db.open();
    const reopened = await CatalogSession.open(db, profile);
    check(reopened.interrupted === 2, 'Pending saves hidden');
    await reject(() => reopened.commit(interrupted));
    await reject(() => reopened.commit(edit));
    const [held] = await db.holds.toArray();
    const malformed = structuredClone(held);
    Object.assign(malformed.command.change, { extraSource: 'unrecognized 雪' });
    await db.holds.put(malformed);
    const malformedReview = await exportWindowRecovery(db, profile);
    await reject(
      () => archiveWindowRecovery(db, profile, malformedReview),
      /Inconsistent interrupted command/,
    );
    check(
      (await db.holds.count()) === 2 && !(await db.recovery.count()),
      'Malformed hold was discarded',
    );
    await db.holds.put(held);
    const fail = () => {
      throw Error('Simulated recovery quota');
    };
    const review = await exportWindowRecovery(db, profile);
    db.recovery.hook('creating', fail);
    try {
      await reject(
        () => archiveWindowRecovery(db, profile, review),
        /Simulated recovery quota/,
      );
    } finally {
      db.recovery.hook('creating').unsubscribe(fail);
    }
    check(
      (await db.holds.count()) === 2 && !(await db.recovery.count()),
      'partial recovery',
    );
    await archiveWindowRecovery(db, profile, review);
    await reject(
      () => archiveWindowRecovery(db, profile, review),
      /interrupted work changed/,
    );
    const archived = await CatalogSession.open(db, profile);
    check(
      !(await db.holds.count()) && (await db.recovery.count()) === 2,
      'duplicate recovery',
    );
    await reject(() =>
      archived.commit(
        archived.command({
          kind: 'edit',
          id: last.id,
          markdown: 'overflow',
          version: 0,
          draft: { key: last.id, revision: 0 },
        }),
      ),
    );
    await restoreLibrary(
      other,
      profile,
      exportLibrary(db, profile, archived.bound),
      null,
    );
    const restored = await CatalogSession.open(other, profile);
    const page = await restored.read(root, 0, 10);
    const texts = (await other.recovery.toArray()).map((r) =>
      'markdown' in r.record ? r.record.markdown : null,
    );
    check(
      page.total === 2 &&
        page.items[0].markdown === 'peer' &&
        page.items[1].markdown === last.markdown,
      'saved contents changed',
    );
    check(
      texts.length === 2 &&
        texts.includes(request.markdown) &&
        texts.includes('competing 🌲'),
      'recovery lost',
    );
    return 'passed';
  } finally {
    await db.delete();
    await other.delete();
  }
}
