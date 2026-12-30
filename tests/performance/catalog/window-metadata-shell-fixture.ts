import { CatalogSession } from '../../../src/lib/catalog/session';
import { db } from './workspace-opener';
import { profile, uuid } from './workload';

const rows = Array.from({ length: 300 }, (_, n) => uuid(n * 2 + 2));

const probe = {
  async completeExcept(note: number) {
    const session = await CatalogSession.open(db, profile);
    const headers = await session.metadata(
      rows.filter((id) => id !== uuid(note)),
    );
    await session.commit(
      session.command({
        kind: 'metadata',
        targets: headers.map(({ id, version }) => ({ id, version })),
        update: { kind: 'done', done: true },
      }),
    );
  },
  async saved(notes: number[]) {
    const session = await CatalogSession.open(db, profile);
    const headers = await session.metadata(notes.map(uuid));
    return {
      done: headers.map(({ done }) => done),
      sequence: session.bound.sequence,
    };
  },
  loseCompletionResponse() {
    const original = CatalogSession.prototype.commit;
    CatalogSession.prototype.commit = async function (command) {
      const result = await original.call(this, command);
      if (
        command.change.kind === 'metadata' &&
        command.change.update.kind === 'done'
      ) {
        CatalogSession.prototype.commit = original;
        throw Error('Dropped the completion response.');
      }
      return result;
    };
  },
};

declare global {
  interface Window {
    metadataProbe: typeof probe;
  }
}
window.metadataProbe = probe;
