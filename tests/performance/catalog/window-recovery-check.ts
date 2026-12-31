// Imported only by catalog-window-recovery.pw.ts in the disposable build.
import { CatalogSession } from '../../../src/lib/catalog/session';
import { stageLibrary, exportLibrary, previewLibrary } from './transfer';
import {
  exportInterruptedArchive,
  hasInterruptedArchive,
} from '../../../src/lib/catalog/interrupted-archive';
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
const megabyte = 1024 * 1024;
const original = () =>
  Array.from({ length: 31 }, (_, i) => ({
    id: uuid(100 + i),
    kind: 'source' as const,
    originEpoch: uuid(90),
    itemId: uuid(200 + i),
    reason: 'unknown' as const,
    recordedAt: i,
    markdown: String.fromCharCode(65 + (i % 26)).repeat(megabyte),
  }));
const probe = {
  async nearCapacity(
    fault?: 'duplicate' | 'receipt' | 'malformed' | 'invalid archive',
  ) {
    await stageLibrary(
      db,
      profile,
      {
        items: [
          {
            id: uuid(1),
            kind: 'note',
            parentId: null,
            position: 0,
            markdown: 'saved',
            done: false,
            color: null,
            createdAt: 1,
            updatedAt: 1,
            deletedAt: null,
            restoreParentId: null,
            restoreIndex: null,
          },
        ],
        drafts: [
          {
            key: 'compose',
            revision: 5,
            markdown: 'newer draft',
            updatedAt: 5,
          },
        ],
        purgedIds: [],
        undoDeleteIds: [],
        recovery: original(),
      },
      null,
    );
    const session = await current();
    const capture = session.command({
      kind: 'capture',
      request: { ...request(2), markdown: 'z'.repeat(megabyte - 5) + '雪\r\n' },
    });
    capture.id = uuid(10);
    await session.reserve(capture);
    const edit = session.command({
      kind: 'edit',
      id: uuid(1),
      version: 0,
      markdown: 'competing **edit**',
      draft: { key: uuid(1), revision: 1 },
    });
    edit.id = fault === 'duplicate' ? uuid(100).toUpperCase() : uuid(11);
    await session.reserve(edit);
    const { epoch } = session.bound;
    // Model a queued submission rebound before interruption.
    await db.holds.update([epoch, capture.id], { queuedAt: capture.at - 1 });
    if (fault === 'receipt') {
      await db.receipts.add({
        epoch,
        id: edit.id,
        command: edit,
        sequence: 1,
        result: { epoch, revision: 1 },
      });
    } else if (fault === 'malformed') {
      // The first command alone already takes the batch over capacity.
      Object.assign(edit.change, { extraSource: 'do not lose this' });
      await db.holds.update([epoch, edit.id], { command: edit });
    } else if (fault === 'invalid archive') {
      const key: [string, string] = [epoch, uuid(100)];
      const row = (await db.recovery.get(key))!;
      Object.assign(row.record, { extraSource: 'do not lose this' });
      await db.recovery.put(row);
    }
  },
  async appendDuringExport() {
    const stream = exportInterruptedArchive(db, profile);
    await stream.next();
    await stream.next();
    const session = await current();
    const command = session.command({
      kind: 'capture',
      request: { ...request(7), markdown: 'p'.repeat(megabyte) },
    });
    await session.reserve(command);
    await window.full.archiveInterrupted(await window.full.recovery());
    while (!(await stream.next()).done) {
      /* drain to the validated trailer */
    }
  },
  async reserveReusedId() {
    const session = await current();
    const command = session.command({ kind: 'capture', request: request(6) });
    command.id = uuid(10);
    await session.reserve(command);
  },
  async afterArchive() {
    const { bound, holds, recovery } = await window.full.recovery();
    const expected = original();
    return {
      bound,
      holds,
      count: recovery.length,
      preserved: recovery.every(
        ({ epoch, index, id, record }, i) =>
          epoch === bound.epoch &&
          index === i &&
          id === expected[i].id &&
          JSON.stringify(record) === JSON.stringify(expected[i]),
      ),
      available: await hasInterruptedArchive(db, profile),
    };
  },
  async interruptedFile(otherProfile = false) {
    let json = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const requested = otherProfile ? { kind: 'local' as const } : profile;
    for await (const chunk of exportInterruptedArchive(db, requested))
      json += decoder.decode(chunk, { stream: true });
    return JSON.parse(json + decoder.decode());
  },
  async replace() {
    const { bound } = await current();
    const summary = await previewLibrary(
      exportLibrary(db, profile, bound),
      profile,
    );
    await stageLibrary(
      db,
      profile,
      { items: [], drafts: [], purgedIds: [], undoDeleteIds: [] },
      bound,
    );
    return summary.recovery;
  },
  async rejectedBatch(fault?: 'quota' | 'stale') {
    const before = await window.full.recovery();
    const review = { ...before };
    if (fault === 'stale')
      review.bound = { ...before.bound, revision: before.bound.revision + 1 };
    let writes = 0;
    function fail() {
      if (++writes === 2 && fault === 'quota')
        throw Error('Simulated recovery quota');
    }
    let error = '';
    db.manifest.hook('creating', fail);
    try {
      await window.full.archiveInterrupted(review);
    } catch (e) {
      error = String(e);
    } finally {
      db.manifest.hook('creating').unsubscribe(fail);
    }
    const after = await window.full.recovery();
    return {
      error,
      writes,
      available: await hasInterruptedArchive(db, profile),
      preserved: JSON.stringify(before) === JSON.stringify(after),
    };
  },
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
