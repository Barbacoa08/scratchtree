// Imported only by catalog-window-recovery.pw.ts in the disposable build.
import { CatalogSession } from '../../../src/lib/catalog/session';
import { stageLibrary } from './transfer';
import { CaptureReservations } from '../../../src/lib/catalog/window-writes';
import { db } from './workspace-opener';
import { profile, uuid } from './workload';

function request(revision: number) {
  return {
    id: uuid(revision),
    location: { scope: 'live' as const, itemId: null },
    markdown: 'hold ' + revision + ' 雪\r\n',
    draft: { key: 'compose', revision },
  };
}

const current = () => CatalogSession.open(db, profile);
let delayedCommit: () => Promise<unknown>;
const probe = {
  async prepare(mode: 'held' | 'committed' | 'conflict' | 'queue' = 'held') {
    await stageLibrary(
      db,
      profile,
      { items: [], drafts: [], purgedIds: [], undoDeleteIds: [] },
      null,
    );
    const session = await current();
    const queue = new CaptureReservations(session, { reserved: 0 });
    await queue.protect(request(1));
    const first = await queue.command(request(1));
    delayedCommit = () => session.commit(first);
    if (mode === 'held') return;
    if (mode === 'queue') {
      await queue.protect(request(2));
      await queue.protect(request(3));
    }
    const saved = await session.commit(first);
    if (mode === 'committed') return; // No caller acknowledgment.
    if (mode === 'conflict') {
      // An impossible split outcome must remain available for inspection.
      await db.holds.add({ epoch: saved.epoch, id: saved.id, command: first });
      return;
    }
    queue.acknowledge(saved);
    // The second capture was rebound for its turn. The third still has the
    // original generation. Neither should be submitted by a new editor.
    await queue.command(request(2));
    const edit = {
      kind: 'edit' as const,
      id: uuid(1),
      draft: { key: uuid(1), revision: 1 },
      version: saved.result.revision,
      markdown: 'competing **edit**',
    };
    await session.reserve(session.command(edit));
    const peer = await current();
    await peer.commit(peer.command({ ...edit, markdown: 'peer won' }));
    await peer.checkpoint({
      key: 'compose',
      revision: 5,
      markdown: 'newer draft',
      updatedAt: Date.now(),
    });
  },
  async damageHold() {
    const [held] = await db.holds.toArray();
    // Unknown input must not be discarded by conversion to a source record.
    Object.assign(held.command.change, { extraSource: 'unrecognized text 雪' });
    await db.holds.put(held);
  },
  delayedCommit: () => delayedCommit(),
  async reserveAnother() {
    const session = await current();
    await session.reserve(
      session.command({ kind: 'capture', request: request(2) }),
    );
  },
  async failSecondArchive() {
    const review = await window.full.recovery();
    let count = 0;
    function fail() {
      if (++count === 2) throw Error('Simulated recovery quota');
    }
    db.recovery.hook('creating', fail);
    try {
      await window.full.archiveInterrupted(review);
    } finally {
      db.recovery.hook('creating').unsubscribe(fail);
    }
  },
  receipts: () => db.receipts.toArray(),
  isOpen: () => db.isOpen(),
};

declare global {
  interface Window {
    recoveryProbe: typeof probe;
  }
}
window.recoveryProbe = probe;
