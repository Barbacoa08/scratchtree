import { mount, tick } from 'svelte';
import '../../../src/lib/app.css';
import CatalogScreen from './CatalogScreen.svelte';
import { CatalogModel } from './model';
import { CatalogDatabase } from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { profile, params, uuid } from './workload';
import { seed } from './trial';

const db = new CatalogDatabase(
  'scratchtree-synthetic-catalog-' + location.search.slice(1),
);
let model: CatalogModel;
export const pilot = {
  structure: async (scale: number) =>
    (await import('./structure-check')).structureCheck(db, scale),
  reference: async (scale: number) =>
    (await import('./reference')).expected(scale),
  roundtrip: async (scale: number) =>
    (await import('./roundtrip')).roundtrip(db, scale),
  reconnect: async (scale: number) =>
    (await import('./reconnect')).trialReconnect(db, scale),
  async tiny() {
    const { workload } = await import('./workload');
    const { stageLibrary } = await import('./transfer');
    const items = workload(100).items as Iterable<
      import('../../../src/lib/domain/notes').Item
    >;
    const sample = items[Symbol.iterator]();
    await stageLibrary(
      db,
      profile,
      {
        items: [sample.next().value, sample.next().value],
        drafts: [],
        purgedIds: [],
        undoDeleteIds: [],
      },
      null,
    );
  },
  seed: (scale: number) => seed(db, scale),
  async open() {
    model = await CatalogModel.open(await CatalogSession.open(db, profile));
    mount(CatalogScreen, {
      target: document.getElementById('app')!,
      props: { model },
    });
    await tick();
    return model.session.info;
  },
  get model() {
    return model;
  },
  async verify(scale: number, ids: string[]) {
    const { Q, W, N } = params(scale);
    const session = await CatalogSession.open(db, profile);
    const info = session.info;
    const widest = await session.read(
      { scope: 'live', itemId: uuid(0) },
      0,
      16,
    );
    if (
      info.pending !== Q + ids.length * 2 ||
      info.items !== N + ids.length ||
      widest.total !== W ||
      (await db.receipts.count()) !== info.pending ||
      (await db.holds.count())
    )
      throw Error('Lost operations');
    const items = await session.lookup(ids);
    if (
      items.some(
        (v, i) =>
          v.deletedAt === null ||
          v.markdown !== 'Scale check ' + i + ' 雪' ||
          v.restoreParentId !== uuid(0),
      )
    )
      throw Error('Wrong capture');
    const original = await db.receipts
      .where('[epoch+sequence]')
      .between([info.epoch, 1], [info.epoch, Q], true, true)
      .count();
    if (original !== Q) throw Error('Lost original receipts');
    return {
      items: info.items,
      pending: info.pending,
      width: widest.total,
      original,
      recovered: items.length,
    };
  },
};
Object.assign(window, { pilot });
