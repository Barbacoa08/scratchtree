import { CatalogDatabase } from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { stageLibrary, exportLibrary, restoreLibrary } from './transfer';
import { workload, uuid, params } from './workload';

// Compare every output byte by reading the two independently validated streams
// in lockstep. The original generation is still active in its own database.
export async function roundtrip(db: CatalogDatabase, scale: number) {
  const profile = { kind: 'local' } as const;
  const dest = new CatalogDatabase(db.name + '-restore');
  const start = performance.now();
  const sourceItem = workload(100).items as Iterable<
    import('../../../src/lib/domain/notes').Item
  >;
  const retained = sourceItem[Symbol.iterator]().next().value!;
  retained.markdown = 'Previous library sentinel 🌲';

  const before = await stageLibrary(
    dest,
    profile,
    { items: [retained], drafts: [], purgedIds: [], undoDeleteIds: [] },
    null,
  );
  async function verifyPrior(error: unknown): Promise<never> {
    dest.close();
    await dest.open();
    const previous = await CatalogSession.open(dest, profile);
    const view = await previous.read({ scope: 'live', itemId: null }, 0, 1);
    if (
      previous.info.epoch !== before.epoch ||
      view.total !== 1 ||
      view.items[0].markdown !== retained.markdown
    )
      throw Error('Partial replacement!');
    throw Error(
      String(error) +
        '; previous library intact after reopen; ' +
        JSON.stringify(await navigator.storage?.estimate()),
    );
  }
  const initial = await stageLibrary(db, profile, workload(scale), null).catch(
    verifyPrior,
  );
  const staged = performance.now();
  const replacement = await restoreLibrary(
    dest,
    profile,
    exportLibrary(db, profile, initial),
    before,
  ).catch(verifyPrior);
  const restored = performance.now();
  dest.close();
  await dest.open();
  const target = await CatalogSession.open(dest, profile);
  const source = exportLibrary(db, profile, initial);
  const replay = exportLibrary(dest, profile, target.bound);
  let bytes = 0,
    chunks = 0;
  for (;;) {
    const [a, b] = await Promise.all([source.next(), replay.next()]);
    if (a.done || b.done) {
      if (a.done !== b.done) throw Error('Truncated replay');
      break;
    }
    if (a.value.length !== b.value.length) throw Error('Changed length');
    for (let i = 0; i < a.value.length; i++)
      if (a.value[i] !== b.value[i]) throw Error('Changed byte ' + (bytes + i));
    bytes += a.value.length;
    chunks++;
  }
  const spec = params(scale);
  const wide = await target.read(
    { scope: 'live', itemId: uuid(0) },
    spec.W - 1,
    1,
  );
  if (
    wide.total !== spec.W ||
    replacement.epoch === before.epoch ||
    replacement.epoch !== target.bound.epoch ||
    target.info.bytes !== spec.B ||
    target.info.drafts !== spec.F ||
    target.info.purges !== spec.N
  )
    throw Error('Replacement mismatch');
  return {
    stageMs: staged - start,
    restoreMs: restored - staged,
    compareMs: performance.now() - restored,
    bytes,
    chunks,
    notes: target.info.items,
    drafts: target.info.drafts,
    purges: target.info.purges,
  };
}
