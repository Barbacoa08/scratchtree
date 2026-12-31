// Loaded only by the synthetic workspace browser tests.
import { controller, db, index } from './workspace-opener';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { profile, uuid } from './workload';

const probe = {
  async saved(n: number) {
    const session = await CatalogSession.open(db, profile);
    const [item] = await session.lookup([uuid(n)]);
    const draft = await db.drafts.get([session.bound.epoch, item.id]);
    return {
      item,
      draft: draft ?? null,
      sequence: session.bound.sequence,
      held: await db.holds.count(),
    };
  },
  async submittedEdits() {
    return (await db.receipts.toArray())
      .sort((a, b) => a.sequence - b.sequence)
      .map(({ command: { change } }) =>
        change.kind === 'edit' ? change.markdown : change.kind,
      );
  },
  async resumeFromAnotherSession() {
    const other = await CatalogSession.open(db, profile);
    const [held] = await db.holds.toArray();
    return other.checkpointAfterEdit(held.command, {
      key: uuid(598),
      revision: 20,
      markdown: 'Foreign edit',
      updatedAt: Date.now(),
    });
  },
  failWrite(repeat = false) {
    function fail() {
      if (!repeat) db.receipts.hook('creating').unsubscribe(fail);
      throw Error('Interrupted synthetic save');
    }
    db.receipts.hook('creating', fail);
  },
  query(text: string) {
    controller.setQuery(text);
  },
  select(n: number) {
    return controller.selectNote(uuid(n));
  },
  waiting: false,
  release() {},
  delayResult() {
    const held = Promise.withResolvers<void>();
    this.waiting = false;
    this.release = () => held.resolve();
    const search = index.search.bind(index);
    index.search = async (...args) => {
      index.search = search;
      const result = await search(...args);
      this.waiting = true;
      await held.promise;
      return result;
    };
  },
};

declare global {
  interface Window {
    editProbe: typeof probe;
  }
}
window.editProbe = probe;
