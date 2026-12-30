import { setActivation } from '../../src/lib/sync/detached';
import {
  ordinaryRecovery,
  retainRawBuffers,
  readRawBuffers,
} from '../../src/lib/sync/recovery';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import { groupRowId } from '../../src/lib/sync/group-metadata';
import { digest } from '../../src/lib/sync/intents';
import { ScratchtreeDatabase } from '../../src/lib/sync/database';
import { DexieRepository } from '../../src/lib/sync/repository';
import {
  captureMoveProof,
  captureUndoDelete,
  subtreeIds,
} from '../../src/lib/domain/items';
import {
  encodeCloudBackup,
  validateCloudBackup,
} from '../../src/lib/sync/backup';
import type { Location } from '../../src/lib/domain/notes';
import { MAX_SOURCE } from '../../src/lib/domain/notes';
const root = { scope: 'live', itemId: null } as const;
const trash = { scope: 'trash', itemId: null } as const;
const id = (n: number) =>
  `ABCDEF00-0000-4000-8000-${String(n).padStart(12, '0')}`;
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
async function rejects(fn: () => Promise<unknown>, expectedMessage?: string) {
  try {
    await fn();
  } catch (error) {
    if (
      expectedMessage !== undefined &&
      (!(error instanceof Error) || error.message !== expectedMessage)
    )
      throw error;
    return;
  }
  throw new Error('expected rejection');
}
export async function run(scenario: string) {
  const name = `scratchtree-test-${crypto.randomUUID()}`;
  let db = new ScratchtreeDatabase({ name });
  let read: string | null = null,
    written: string | null = null,
    safetyFails = false;
  const files = {
    chooseRead: async () => read,
    chooseWrite: async (text: string) => {
      written = text;
      return 'synthetic.json';
    },
    writeSafety: async () => {
      if (safetyFails) throw new Error('safety failed');
    },
  };
  const attach = async () => {
    await db.device.put({
      key: 'session-activation',
      value: {
        mode: 'attached',
        version: 1,
        account: 'a'.repeat(64),
        baseline: null,
        cleanupNeeded: false,
      },
    });
  };
  let repo = new DexieRepository(db, files);
  const capture = (
    n: number,
    markdown = `note${n}`,
    location: Location = root,
  ) =>
    repo.captureItem({
      id: id(n),
      location,
      markdown,
      draft: {
        key: location.itemId
          ? `compose:${location.itemId}`
          : location.scope === 'trash'
            ? 'compose:trash'
            : 'compose',
        revision: 0,
      },
    });
  try {
    assert((await repo.loadWorkspace()).items.length === 0, 'new empty');
    if (scenario === 'durability') {
      const source = '# 雪😀\r\n- list\r\n```ts\r\nλ\r\n```';
      await capture(1, source);
      const epoch = await repo.getEpoch();
      await db.device.put({ key: 'unknown-setting', value: { keep: true } });
      repo.close();
      db = new ScratchtreeDatabase({ name });
      repo = new DexieRepository(db, files);
      assert(
        (await repo.loadWorkspace()).items[0].markdown === source,
        'source bytes preserved',
      );
      assert((await repo.getEpoch()) === epoch, 'epoch durable');
      assert(
        (await db.device.get('unknown-setting'))?.value != null,
        'unknown settings retained',
      );
      assert(
        (await db.pending.count()) === 1 && (await db.witnesses.count()) === 1,
        'durable pending and witness',
      );
    } else if (scenario === 'queued-capture-purge') {
      const c = new WorkspaceController(repo);
      await c.start();
      const original = repo.captureItem.bind(repo);
      repo.captureItem = async (request) => {
        await original(request);
        throw Error('Lost capture reply');
      };
      c.editSource('purged');
      const first = c.save();
      c.editSource('waiting');
      const second = c.save();
      await Promise.all([first, second]);
      repo.captureItem = original;
      const peer = new DexieRepository(
        new ScratchtreeDatabase({ name }),
        files,
      );
      const [removed] = (await peer.loadWorkspace()).items;
      await peer.deleteItem(removed.id);
      await peer.purgeItem({
        id: removed.id,
        location: trash,
        expectedSubtreeIds: [removed.id],
      });
      peer.close();
      assert(await c.refreshFromRepository(), 'adopt peer purge');
      assert(await c.flush(), 'waiting note resumes after peer purge');
      assert(
        c.state.snapshot.items.length === 1 &&
          c.state.snapshot.items[0].markdown === 'waiting',
        'only the waiting note survives',
      );
      c.dispose();
    } else if (scenario === 'queued-capture-reopen') {
      const c = new WorkspaceController(repo);
      await c.start();
      const original = repo.captureItem.bind(repo);
      repo.captureItem = async () => {
        throw Error('write rejected before journal');
      };
      c.editSource('failed');
      const first = c.save();
      c.editSource('waiting');
      const second = c.save();
      c.editSource('fresh');
      await Promise.all([first, second]);
      assert(!(await c.flush()), 'failed queue refuses close');
      const peer = new DexieRepository(
        new ScratchtreeDatabase({ name }),
        files,
      );
      const reopened = await peer.loadWorkspace();
      assert(
        !reopened.items.length && reopened.drafts[0].markdown === 'fresh',
        'new draft remains independent',
      );
      await peer.exportBackup();
      const backup = validateCloudBackup(written!);
      assert(!('code' in backup), 'valid recovery export');
      for (const capture of c.state.pendingCaptures)
        assert(
          backup.device.recovery.some(
            (r) =>
              r.kind === 'source' &&
              r.itemId === capture.id &&
              r.markdown === capture.markdown,
          ),
          'missing queued source ' + capture.markdown,
        );
      peer.close();
      repo.captureItem = original;
      assert(await c.retryCaptures(), 'retry both');
      assert(
        (await db.recovery.count()) === 2,
        'one source per capture through journal admission',
      );
      c.dispose();
    } else if (scenario === 'queued-capture-recovery') {
      const controller = new WorkspaceController(repo);
      await controller.start();
      const epoch = await repo.getEpoch();
      const other = new DexieRepository(
        new ScratchtreeDatabase({ name }),
        files,
      );
      await other.loadWorkspace();
      read = encodeCloudBackup({
        library: { items: [], purgedIds: [] },
        device: { drafts: [], undoDeleteIds: [], recovery: [] },
      });
      const preview = await other.previewRestore();
      assert(preview, 'new library preview');
      await other.confirmRestore(preview.token, true);
      other.close();
      controller.editSource('first');
      const first = controller.save();
      controller.editSource('second');
      const second = controller.save();
      controller.editSource('latest');
      assert(!(await first) && !(await second), 'old requests refused');
      assert(await controller.refreshFromRepository(), 'new library adopted');
      assert(
        !controller.state.pendingCaptures.length && !controller.state.source,
        'old input leaves the new composer',
      );
      assert(
        !(await controller.retryCaptures()),
        'cannot replay into replacement',
      );
      controller.dispose();
      const retiredSources = async () =>
        (await db.recovery.toArray()).flatMap((x) =>
          x.originEpoch === epoch && x.kind !== 'library' ? [x.markdown] : [],
        );
      const retained = await retiredSources();
      for (const value of ['first', 'second', 'latest'])
        assert(
          retained.filter((x) => x === value).length === 1,
          'expected one retired input ' + value,
        );
      await retainRawBuffers(
        db,
        [
          {
            key: 'compose',
            markdown: 'queued A',
            revision: 6,
            captureId: id(1),
          },
          {
            key: 'compose',
            markdown: 'queued B',
            revision: 8,
            captureId: id(2),
          },
          { key: 'compose', markdown: 'next draft', revision: 10 },
        ],
        epoch,
      );
      assert(
        (await readRawBuffers(db)).length === 3,
        'raw recovery preserves the whole queue',
      );
      const reopened = await repo.loadWorkspace();
      assert(
        !reopened.items.length && !reopened.drafts.length,
        'retired captures never become active',
      );
      const recovered = await retiredSources();
      for (const value of ['queued A', 'queued B', 'next draft'])
        assert(recovered.includes(value), 'missing raw input ' + value);
    } else if (scenario === 'local-capture-interruption') {
      repo = new DexieRepository(db, files, undefined, true);
      const c = new WorkspaceController(repo);
      await c.start();
      const epoch = await repo.getEpoch();
      const apply = repo.captureItem.bind(repo);
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>((resume) => (release = resume));
      const entering = new Promise<void>((start) => (entered = start));
      repo.captureItem = async (request) => {
        entered();
        await gate;
        return apply(request);
      };
      const source = '**original** 雪\r\n🌲';
      c.editSource(source);
      const first = c.submit('compose');
      await entering;
      const request = first.capture!;
      const peerDb = new ScratchtreeDatabase({ name });
      const peer = new DexieRepository(peerDb, files, undefined, true);
      try {
        const opened = await peer.loadWorkspace();
        assert(
          !opened.items.length,
          'a protected submission is not a saved note',
        );
        await peer.exportBackup();
        const backup = validateCloudBackup(written!);
        assert(!('code' in backup), 'valid interrupted backup');
        const alternatives = backup.device.recovery.filter(
          (r) =>
            r.kind === 'source' &&
            r.itemId === request.id &&
            r.originEpoch === epoch &&
            r.markdown === source,
        );
        assert(
          alternatives.length === 1,
          'first capture must already be recoverable before application',
        );
        await peer.checkpointDraft(
          'compose',
          'newer',
          request.draft.revision + 1,
        );
      } finally {
        release();
        peer.close();
      }
      assert(await first.saved, 'saved');
      assert(
        c.state.snapshot.items.length === 1 &&
          c.state.snapshot.items[0].markdown === source,
        'one exact note',
      );
      assert(
        c.state.snapshot.drafts[0]?.markdown === 'newer',
        'newer draft survives',
      );
      assert(!(await db.recovery.count()), 'exact receipt cleared');
      c.dispose();
    } else if (scenario === 'local-capture-transaction') {
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      const epoch = await repo.getEpoch();
      const source = 'a pending note';
      const request = {
        id: id(1),
        markdown: source,
        location: root,
        draft: { key: 'compose', revision: 3 },
      };
      let journals = 0;
      db.pending.hook('creating', () => {
        journals++;
      });
      const fail = () => {
        throw Error('injected order failure');
      };
      db.orders.hook('creating', fail);
      await rejects(() => repo.captureItem(request), 'injected order failure');
      db.orders.hook('creating').unsubscribe(fail);
      assert(
        !(await db.notes.count()) && !(await db.orders.count()),
        'no partial capture',
      );
      const recovered = await repo.loadWorkspace();
      assert(
        !recovered.items.length,
        'reopening does not accept a failed capture',
      );
      assert(
        (await ordinaryRecovery(db)).buffers.some(
          (r) => r.captureId === id(1) && r.markdown === source,
        ),
        'failed source retained',
      );
      await repo.captureItem(request);
      const result = await repo.captureItem(request);
      assert(
        !journals,
        'never-bound capture must not prepare a shared journal',
      );
      assert(
        result.items.length === 1 && result.items[0].markdown === source,
        'exact retry',
      );
      assert(
        !(await db.recovery.count()) &&
          !(await db.pending.count()) &&
          !(await db.witnesses.count()),
        'no duplicate residue',
      );
      await rejects(() =>
        repo.captureItem({ ...request, markdown: 'collision' }),
      );
      assert(
        (await db.notes.get([epoch, id(1)]))?.markdown === source,
        'conflict leaves the note intact',
      );
    } else if (scenario === 'local-transition-atomic') {
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      await capture(1, 'first');
      await capture(2, 'next');
      const epoch = await repo.getEpoch();
      const a = { scope: 'live' as const, itemId: id(1) },
        b = { scope: 'live' as const, itemId: id(2) };
      const transition = { from: a, to: b, promoteDestination: true };
      const inspect = async () =>
        (await db.notes.where('epoch').equals(epoch).toArray())
          .sort((x, y) => x.id.localeCompare(y.id))
          .map((x) => x.kind)
          .join(',');
      let admitted = 0;
      db.pending.hook('creating', () => {
        admitted++;
      });
      await repo.transitionLocation({
        from: root,
        to: a,
        promoteDestination: true,
      });
      assert((await inspect()) === 'tree,note', 'destination was not promoted');
      const fail = () => {
        throw Error('Interrupted transition');
      };
      db.device.hook('updating', fail);
      await rejects(() => repo.transitionLocation(transition));
      db.device.hook('updating').unsubscribe(fail);
      assert((await inspect()) === 'tree,note', 'partial transition');
      await repo.transitionLocation(transition);
      assert(
        (await inspect()) === 'note,tree',
        'missing atomic promotion and demotion',
      );
      const refreshed = await repo.transitionLocation(transition);
      assert(
        refreshed.items.find((x) => x.id === id(2))?.kind === 'tree',
        'repeat changed destination',
      );
      await rejects(() =>
        repo.transitionLocation({
          from: b,
          to: root,
          promoteDestination: false,
          expectedChildId: id(3),
        }),
      );
      assert(
        (await inspect()) === 'note,tree',
        'missing target demoted the origin',
      );
      assert(
        !admitted && !(await db.pending.count()),
        'unexpected full local admission',
      );
      await db.libraries.put({ id: 'local', epoch: crypto.randomUUID() });
      await rejects(() =>
        repo.transitionLocation({
          from: b,
          to: root,
          promoteDestination: false,
        }),
      );
      assert((await inspect()) === 'note,tree', 'retired epoch was changed');
    } else if (scenario === 'local-retention-rollback') {
      const epoch = await repo.getEpoch();
      const total = 600;
      const ids = Array.from({ length: total }, (_, i) => id(i + 1));
      await db.notes.bulkAdd(
        ids.map((id) => ({
          epoch,
          id,
          kind: 'note' as const,
          markdown: 'old ' + id,
          createdAt: 1,
          updatedAt: 1,
          done: false,
          color: null,
          placement: {
            parentId: null,
            deletedAt: 1,
            restoreIndex: null,
            restoreParentId: null,
          },
        })),
      );
      await db.orders.put({
        id: 'root:trash',
        scope: 'trash',
        parentId: null,
        epoch,
        ids,
      });
      const fail = () => {
        if (++created === 440) throw Error('Interrupted purge');
      };
      let created = 0;
      repo = new DexieRepository(db, files, undefined, true);
      db.purges.hook('creating', fail);
      const before = await repo.loadWorkspace();
      assert(
        created === 440 && repo.cleanupFailed && before.items.length === total,
        'failure not surfaced',
      );
      repo.close();
      db = new ScratchtreeDatabase({ name });
      assert(
        (await db.purges.count()) === 0 && (await db.notes.count()) === total,
        'partial purge',
      );
      assert(
        (await db.orders.get([epoch, 'root:trash']))?.ids.join() === ids.join(),
        'partial order',
      );
      repo = new DexieRepository(db, files, undefined, true);
      const after = await repo.loadWorkspace();
      const facts = new Set((await db.purges.toArray()).map((x) => x.id));
      assert(
        !repo.cleanupFailed &&
          !after.items.length &&
          !(await db.notes.count()) &&
          facts.size === total &&
          ids.every((x) => facts.has(x)),
        'incomplete retry',
      );
      assert(
        !(await db.orders.get([epoch, 'root:trash'])),
        'stale trash order',
      );
    } else if (scenario === 'local-capture-retention') {
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      const epoch = await repo.getEpoch();
      await capture(1, 'expired owner', trash);
      const old = (await db.notes.get([epoch, id(1)]))!;
      await db.notes.put({
        ...old,
        createdAt: 1,
        updatedAt: 1,
        placement: { ...old.placement, deletedAt: 1 },
      });
      const request = {
        location: { scope: 'trash' as const, itemId: id(1) },
        id: id(2),
        markdown: 'child',
        draft: { key: 'compose:' + id(1), revision: 1 },
      };
      await repo.reserveCapture(request);
      const peer = new DexieRepository(
        new ScratchtreeDatabase({ name }),
        files,
        undefined,
        true,
      );
      try {
        assert(
          (await peer.loadWorkspace()).items.length === 1,
          'reserved composer protects expired owner',
        );
        await repo.captureItem(request);
      } finally {
        peer.close();
      }
    } else if (
      scenario === 'local-capture-purge' ||
      scenario === 'local-capture-split-export'
    ) {
      const { createBrowserBackupFiles } =
        await import('../../src/lib/platform/browser-backup-files');
      const browser = createBrowserBackupFiles(db);
      repo = new DexieRepository(db, browser, undefined, true);
      await repo.loadWorkspace();
      const epoch = await repo.getEpoch();
      await capture(1, 'owner');
      const owner = (await db.notes.get([epoch, id(1)]))!;
      await db.notes.bulkAdd(
        Array.from({ length: 9 }, (_, n) => ({
          ...owner,
          id: id(10 + n),
          markdown: 'a'.repeat(MAX_SOURCE),
        })),
      );
      const request = {
        location: { scope: 'live' as const, itemId: id(1) },
        id: id(2),
        markdown: 'b'.repeat(MAX_SOURCE),
        draft: { key: 'compose:' + id(1), revision: 1 },
      };
      await repo.reserveCapture(request);
      if (scenario === 'local-capture-purge') {
        await db.notes.delete([epoch, id(1)]);
        await db.purges.add({ id: id(1), epoch, purgedAt: Date.now() });
        await repo.refreshFromRemote([
          {
            ...request.draft,
            markdown: request.markdown,
            captureId: request.id,
          },
        ]);
        assert(
          (await repo.loadWorkspace()).items.length === 9,
          'still usable after purge',
        );
        assert(
          (await ordinaryRecovery(db)).buffers.length === 1,
          'one retained input',
        );
      } else {
        const state: {
          download?: { url: string } | null;
          overflowRecovery?: { url: string };
        } = {};
        const stop = browser.subscribe((next) => Object.assign(state, next));
        try {
          await repo.exportBackup();
          assert(
            state.download && state.overflowRecovery,
            'normal backup and separate recovery offered',
          );
          const backup = validateCloudBackup(
            await (await fetch(state.download.url)).text(),
          );
          const recovery = await (
            await fetch(state.overflowRecovery.url)
          ).json();
          assert(
            !('code' in backup) && backup.library.items.length === 10,
            'saved data export remains restorable',
          );
          assert(
            recovery.format === 'scratchtree-recovery' &&
              recovery.buffers[0].markdown === request.markdown,
            'separate recovery contains checkpoint',
          );
        } finally {
          stop();
        }
      }
      browser.dispose();
    } else if (
      scenario === 'local-checkpoint-full' ||
      scenario === 'local-checkpoint-full-with-draft'
    ) {
      const draftBacked = scenario === 'local-checkpoint-full-with-draft';
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      await capture(20, 's'.repeat(MAX_SOURCE));
      const epoch = await repo.getEpoch();
      const savedNote = (await db.notes.get([epoch, id(20)]))!;
      await db.notes.bulkAdd(
        Array.from({ length: 8 }, (_, n) => ({ ...savedNote, id: id(21 + n) })),
      );
      const oldRecovery = {
        id: id(30),
        kind: 'source' as const,
        itemId: id(31),
        markdown: 'an unrelated earlier submission',
        originEpoch: epoch,
        recordedAt: Date.now(),
        reason: 'unknown' as const,
      };
      await db.recovery.add(oldRecovery);
      for (let n = 0; n < 10; n++)
        await repo.reserveCapture({
          location: root,
          id: id(n + 1),
          markdown: 'a'.repeat(MAX_SOURCE - (n === 9 ? 8192 : 0)),
          draft: { key: 'compose', revision: n + 1 },
        });
      const request = {
        location: root,
        id: id(15),
        markdown: 'b'.repeat(768 * 1024),
        draft: { key: 'compose', revision: 12 },
      };
      await rejects(
        () => repo.reserveCapture(request),
        'Local input recovery is full. Your visible input is retained.',
      );
      if (draftBacked) {
        await repo.checkpointDraft(
          request.draft.key,
          request.markdown,
          request.draft.revision,
        );
        await rejects(
          () =>
            repo.captureItem({
              ...request,
              markdown: 'c' + request.markdown.slice(1),
            }),
          'Backup exceeds the 10 MiB capacity.',
        );
        await rejects(
          () =>
            repo.captureItem({
              ...request,
              draft: { ...request.draft, revision: request.draft.revision - 1 },
            }),
          'Backup exceeds the 10 MiB capacity.',
        );
      }
      const fail = () => {
        throw new Error('injected capture failure');
      };
      db.notes.hook('creating', fail);
      try {
        await rejects(
          () => repo.captureItem(request),
          'injected capture failure',
        );
      } finally {
        db.notes.hook('creating').unsubscribe(fail);
      }
      const reopened = await repo.loadWorkspace();
      assert(
        reopened.items.length === 9,
        'failed save leaves the library usable',
      );
      if (draftBacked) {
        assert(
          reopened.drafts.length === 1 &&
            reopened.drafts[0].key === request.draft.key &&
            reopened.drafts[0].revision === request.draft.revision &&
            reopened.drafts[0].markdown === request.markdown,
          'interrupted fallback keeps the exact draft recoverable',
        );
      } else {
        const interrupted = await ordinaryRecovery(db);
        assert(
          interrupted.recovery.some(
            (row) =>
              row.kind === 'source' &&
              row.itemId === request.id &&
              row.markdown === request.markdown,
          ),
          'interrupted fallback keeps the exact source recoverable',
        );
      }
      const saved = await repo.captureItem(request);
      assert(
        saved.items.length === 10 &&
          !saved.drafts.length &&
          saved.items.find((item) => item.id === request.id)?.markdown ===
            request.markdown,
        'full reserve still allows a valid save',
      );
      const archive = await ordinaryRecovery(db);
      assert(
        archive.buffers.length === 10 &&
          archive.buffers.every(
            (row) =>
              row.captureId === id(row.revision) &&
              row.markdown ===
                'a'.repeat(MAX_SOURCE - (row.revision === 10 ? 8192 : 0)),
          ),
        'old protective rows never evicted',
      );
      assert(
        archive.recovery.length === 1 &&
          archive.recovery[0].id === oldRecovery.id &&
          'markdown' in archive.recovery[0] &&
          archive.recovery[0].markdown === oldRecovery.markdown &&
          !(await db.pending.count()),
        'only the acknowledged source checkpoint is retired',
      );
    } else if (scenario === 'local-capture-overflow') {
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      const epoch = await repo.getEpoch();
      const now = Date.now();
      await db.notes.bulkAdd(
        Array.from({ length: 9 }, (_, n) => ({
          id: id(10 + n),
          epoch,
          kind: 'note' as const,
          color: null,
          done: false,
          createdAt: now,
          updatedAt: now,
          markdown: 'a'.repeat(MAX_SOURCE),
          placement: {
            parentId: null,
            restoreParentId: null,
            deletedAt: null,
            restoreIndex: null,
          },
        })),
      );
      const request = {
        location: root,
        id: id(5),
        markdown: 'b'.repeat(MAX_SOURCE),
        draft: { key: 'compose', revision: 1 },
      };
      await rejects(
        () => repo.captureItem(request),
        'Backup exceeds the 10 MiB capacity.',
      );
      const reopened = await repo.loadWorkspace();
      assert(
        reopened.items.length === 9,
        'uncommitted overflow cannot lock out saved notes',
      );
      const archive = await ordinaryRecovery(db);
      assert(
        archive.buffers.some(
          (row) =>
            row.captureId === request.id && row.markdown === request.markdown,
        ),
        'overflow input in recovery export',
      );
      await rejects(() => repo.readTransfer());
      await db.notes.delete([epoch, id(10)]);
      await repo.captureItem(request);
      assert(
        !(await ordinaryRecovery(db)).buffers.length,
        'recovered after freeing space',
      );
    } else if (scenario === 'local-capture-restore') {
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      const request = {
        location: root,
        id: id(5),
        markdown: 'late text',
        draft: { key: 'compose', revision: 1 },
      };
      read = encodeCloudBackup({
        library: { items: [], purgedIds: [] },
        device: { drafts: [], undoDeleteIds: [], recovery: [] },
      });
      const preview = await repo.previewRestore();
      assert(preview, 'valid preview');
      files.writeSafety = () => repo.reserveCapture(request);
      await rejects(() => repo.confirmRestore(preview.token, true));
      assert(
        (await ordinaryRecovery(db)).buffers[0]?.markdown === request.markdown,
        'interrupted restore protects new text',
      );
      files.writeSafety = async () => {};
      await repo.confirmRestore(preview.token, true);
      const archive = await ordinaryRecovery(db);
      assert(
        !archive.buffers.length &&
          archive.recovery.some(
            (r) => r.kind === 'source' && r.markdown === request.markdown,
          ),
        'restore retains protected text',
      );
    } else if (scenario === 'local-capture-activation') {
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      const request = {
        location: root,
        id: id(5),
        markdown: 'late text',
        draft: { key: 'compose', revision: 1 },
      };
      const next = {
        version: 1 as const,
        mode: 'attached' as const,
        account: 'a'.repeat(64),
        cleanupNeeded: false,
        baseline: null,
      };
      const prior = await repo.readTransfer();
      const cache = new ScratchtreeDatabase({ name: name + '-handoff' });
      const destination = new DexieRepository(cache, files, next.account);
      try {
        await repo.reserveCapture(request);
        await rejects(() =>
          repo.finishTransfer(prior, next, cache, prior.epoch, async () => {
            throw Error('stale install');
          }),
        );
        const ready = await repo.readTransfer();
        await new Promise((resolve) => setTimeout(resolve, 10));
        await rejects(
          () =>
            repo.finishTransfer(ready, next, cache, ready.epoch, async () => {
              throw Error('install failed');
            }),
          'install failed',
        );
        assert(
          !(await db.device.get('session-activation')) &&
            (await ordinaryRecovery(db)).buffers.length === 1,
          'aborted cache activation rolls back checkpoint removal',
        );
        await repo.finishTransfer(ready, next, cache, ready.epoch, (h) =>
          destination.adoptTransfer(null, ready, [], h),
        );
        assert(
          !(await ordinaryRecovery(db)).buffers.length &&
            !!(await db.device.get('session-activation')),
          'fresh transfer retires the captured request',
        );
        await rejects(() => repo.captureItem(request));
      } finally {
        await cache.delete();
      }
    } else if (scenario === 'device-observer') {
      const { SyncEngine } = await import('../../src/lib/sync/engine');
      const peer = new ScratchtreeDatabase({ name });
      const epoch = await repo.getEpoch();
      await peer.drafts.put({
        key: 'compose',
        epoch,
        markdown: 'first',
        updatedAt: 1,
        revision: 1,
      });
      let materialized = 0,
        turns = 0;
      const read = <T>(row: T) => {
        materialized++;
        return row;
      };
      db.drafts.hook('reading', read);
      db.recovery.hook('reading', read);
      const engine = new SyncEngine({
        db,
        repository: repo,
        files,
        serialize: async () => {
          turns++;
          return undefined as never;
        },
        onInvalidation: () => {},
      });
      try {
        engine.start();
        await new Promise((resolve) => setTimeout(resolve, 150));
        const prior = turns;
        await peer.drafts.update([epoch, 'compose'], {
          markdown: 'edited',
          revision: 2,
        });
        for (let n = 0; n < 100 && turns === prior; n++)
          await new Promise((resolve) => setTimeout(resolve, 10));
        assert(turns > prior, 'same-key device update triggers assessment');
        assert(!materialized, 'observer must not read stored draft bodies');
      } finally {
        engine.close();
        peer.close();
      }
    } else if (scenario === 'local-capture-handoff') {
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      const request = {
        location: root,
        id: id(5),
        markdown: 'held',
        draft: { key: 'compose', revision: 1 },
      };
      await repo.reserveCapture(request);
      await rejects(() =>
        repo.reserveCapture({ ...request, markdown: 'replacement' }),
      );
      await rejects(() =>
        setActivation(db, {
          version: 1,
          mode: 'attached',
          account: 'a'.repeat(64),
          cleanupNeeded: false,
          baseline: null,
        }),
      );
      assert(
        !(await db.device.get('session-activation')),
        'new input blocks stale sign-in handoff',
      );
      const transfer = await repo.readTransfer();
      assert(
        transfer.backup.device.recovery.some(
          (r) => r.kind === 'source' && r.markdown === 'held',
        ),
        'captured in transfer',
      );
      await repo.captureItem(request);
      assert(
        !(await db.recovery.count()),
        'successful replay consumes provisional source',
      );
    } else if (scenario === 'local-capture-abandoned') {
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      const request = {
        location: root,
        id: id(7),
        markdown: 'protected',
        draft: { key: 'compose', revision: 1 },
      };
      await repo.reserveCapture(request);
      await repo.exportBackup();
      const backup = validateCloudBackup(written!);
      assert(
        !('code' in backup) &&
          backup.device.recovery.some(
            (r) =>
              r.kind === 'source' &&
              r.itemId === request.id &&
              r.markdown === 'protected',
          ),
        'unapplied input exported',
      );
      await repo.loadWorkspace();
      await rejects(() =>
        repo.captureItem({ ...request, markdown: 'silent replacement' }),
      );
      await repo.captureItem(request);
      await repo.captureItem(request);
      assert(
        (await db.notes.count()) === 1 && !(await db.recovery.count()),
        'exact retry accepted once',
      );
    } else if (scenario === 'local-capture-binding') {
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      await attach();
      await rejects(() => capture(1));
      assert(
        !(await db.notes.count()) &&
          !(await db.pending.count()) &&
          !(await db.recovery.count()),
        'no work entered an attached profile',
      );
      await db.device.delete('session-activation');
      const epoch = await repo.getEpoch();
      await db.libraries.put({ id: 'local', epoch: crypto.randomUUID() });
      await rejects(() => capture(2));
      assert(
        !(await db.notes.count()) &&
          !(await db.pending.count()) &&
          !(await db.recovery.count()),
        'no work entered a replacement',
      );
      await db.libraries.put({ id: 'local', epoch });
    } else if (scenario === 'local-history-guards') {
      // Simulate an unresolved write left behind on a never-bound device.
      await capture(1);
      const pending = (await db.pending.toArray())[0];
      await db.witnesses.delete(pending.id);
      repo = new DexieRepository(db, files, undefined, true);
      const controller = new WorkspaceController(repo);
      await controller.start();
      const move = controller.captureMove([id(1)], trash, 0);
      let journaled = 0;
      db.pending.hook('creating', () => {
        journaled++;
      });
      await repo.moveItems(move);
      assert(
        journaled === 1 && (await db.pending.get(pending.id)),
        'unresolved work keeps the journal path and its original record',
      );
      const changed = await repo.loadWorkspace();
      const restore = captureMoveProof(changed, {
        operationId: crypto.randomUUID(),
        ids: [id(1)],
        from: trash,
        to: root,
        beforeFrom: [id(1)],
        beforeTo: [],
        afterFrom: [],
        afterTo: [id(1)],
      });
      // Write an attached marker at the end of journal admission, before commit.
      const changeBinding = () => {
        void attach();
      };
      db.pending.hook('creating', changeBinding);
      await rejects(() => repo.moveItems(restore));
      db.pending.hook('creating').unsubscribe(changeBinding);
      assert(
        await db.device.get('session-activation'),
        'activation changed during admission',
      );
      await db.device.delete('session-activation');
      const oldEpoch = await repo.getEpoch();
      const active = crypto.randomUUID();
      const oldRow = await db.notes.get([oldEpoch, id(1)]);
      assert(
        oldRow?.placement.deletedAt != null,
        'journal commit did not restore the note',
      );
      const copy = { ...oldRow, epoch: active };
      await db.notes.add(copy);
      await db.orders.bulkAdd(
        (await db.orders.where('epoch').equals(oldEpoch).toArray()).map(
          (row) => ({ ...row, epoch: active }),
        ),
      );
      await db.libraries.put({ id: 'local', epoch: active });
      async function retired(request: typeof move) {
        const code = await repo.moveItems(request).then(
          () => null,
          (error) => error.code,
        );
        assert(
          code === 'library_replaced',
          'retired binding must reject with library_replaced',
        );
      }
      await retired(move);
      await retired(restore);
      assert(
        (await db.pending.count()) === 1 && (await db.pending.get(pending.id)),
        'only original input remains',
      );
      await db.pending.delete(pending.id);
      await retired(move);
      await retired(restore);
      assert(
        JSON.stringify(await db.notes.get([active, id(1)])) ===
          JSON.stringify(copy) && (await db.pending.count()) === 0,
        'a retired binding cannot commit or journal a replay',
      );
      await db.libraries.put({ id: 'local', epoch: oldEpoch });
      await attach();
      await rejects(() => repo.moveItems(move));
      controller.dispose();
    } else if (scenario === 'local-wide-reorder') {
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      const epoch = await repo.getEpoch();
      const rows = Array.from({ length: 20000 }, (_, n) => ({
        epoch,
        id: id(n + 1),
        kind: 'note' as const,
        markdown: String(n),
        color: null,
        done: false,
        createdAt: n,
        updatedAt: n,
        placement: {
          parentId: null,
          deletedAt: null,
          restoreParentId: null,
          restoreIndex: null,
        },
      }));
      await db.notes.bulkAdd(rows);
      const before = await repo.loadWorkspace();
      const order = rows.map((x) => x.id);
      const final = [...order.slice(1), order[0]];
      const request = captureMoveProof(before, {
        operationId: crypto.randomUUID(),
        from: root,
        to: root,
        ids: [order[0]],
        beforeFrom: order,
        beforeTo: order,
        afterFrom: final,
        afterTo: final,
      });
      const result = await repo.moveItems(request);
      assert(
        result.items.find((x) => x.id === order[0])?.position === 19999,
        'one reorder fits the validated local library',
      );
      const replay = await repo.moveItems(request);
      assert(
        replay.items[0].updatedAt === result.items[0].updatedAt,
        'exact retry is neutral',
      );
      repo.close();
      db = new ScratchtreeDatabase({ name });
      repo = new DexieRepository(db, files, undefined, true);
      const after = await repo.loadWorkspace();
      assert(
        after.items.length === rows.length &&
          after.items.every(
            (x, i) =>
              x.id === rows[i].id &&
              x.position === (i + 19999) % 20000 &&
              x.markdown === rows[i].markdown &&
              (i === 0 || x.updatedAt === i),
          ),
        'every original source, position, and neighbor timestamp survives reopening',
      );
    } else if (
      scenario === 'workspace-history' ||
      scenario === 'local-workspace-history'
    ) {
      const localOnly = scenario === 'local-workspace-history';
      if (localOnly) {
        repo = new DexieRepository(db, files, undefined, true);
        await repo.loadWorkspace();
      }
      for (const position of [1, 2, 3, 4]) await capture(position);
      await repo.promoteItem(id(4));
      const destination = { scope: 'live', itemId: id(4) } as const;
      const controller = new WorkspaceController(repo);
      await controller.start();
      if (localOnly) {
        db.pending.hook('creating', () => {
          throw Error('unexpected sync record');
        });
        const move = controller.captureMove([id(1), id(3)], destination, 0);
        const fail = () => {
          throw Error('interrupted move');
        };
        db.orders.hook('updating', fail);
        await rejects(() => repo.moveItems(move), 'interrupted move');
        db.orders.hook('updating').unsubscribe(fail);
        const current = await repo.loadWorkspace();
        assert(
          current.items.every((item) => item.parentId === null),
          'failed move is atomic',
        );
      }
      assert(
        await controller.moveItems(
          controller.captureMove([id(1), id(3)], destination, 0),
        ),
        'move the group',
      );
      assert(await controller.remove(id(2)), 'delete the remaining note');
      const historyWrite = repo.applyHistory.bind(repo);
      let lose = true;
      repo.applyHistory = async (request) => {
        const saved = await historyWrite(request);
        if (lose) {
          lose = false;
          throw Error('Lost history acknowledgment');
        }
        return saved;
      };
      assert(
        !(await controller.undoRemove()),
        'lost transaction acknowledgment is exposed',
      );
      assert(
        await controller.retryMutation(),
        'retry acknowledges the exact undo',
      );
      assert(await controller.undoRemove(), 'undo the group move');
      const originalOrder = (await repo.loadWorkspace()).items
        .filter((item) => item.parentId === null && item.deletedAt === null)
        .sort((a, b) => a.position - b.position)
        .map((item) => item.id);
      assert(
        JSON.stringify(originalOrder) ===
          JSON.stringify([id(1), id(2), id(3), id(4)]),
        'group returns to its original gaps',
      );
      assert(await controller.redo(), 'reapply the move');
      assert(await controller.redo(), 'reapply the deletion');
      controller.dispose();
      repo.close();
      db = new ScratchtreeDatabase({ name });
      repo = new DexieRepository(db, files);
      const reopened = new WorkspaceController(repo);
      await reopened.start();
      assert(
        !(await reopened.undoRemove()) && !(await reopened.redo()),
        'history resets on reopen',
      );
      assert(
        (await repo.loadWorkspace()).items.find((item) => item.id === id(2))
          ?.deletedAt != null,
        'redo is durable',
      );
      assert(
        await reopened.restoreItem(id(2)),
        'explicit restore remains available',
      );
      reopened.dispose();
    } else if (scenario === 'keyboard-reorder-reopen') {
      for (const position of [1, 2, 3, 4, 5])
        await capture(position, `# **Row ${position}**\r\n- source`);
      await repo.promoteItem(id(3));
      await capture(6, 'nested `exact`', { scope: 'live', itemId: id(3) });
      await repo.checkpointDraft(`compose:${id(3)}`, 'retained draft', 5);
      const original = await repo.loadWorkspace();
      const controller = new WorkspaceController(repo);
      await controller.start();
      try {
        assert(
          controller.stageKeyboardReorder([id(5)], -1),
          'first tap accepted',
        );
        assert(
          controller.stageKeyboardReorder([id(5)], -1),
          'second tap accepted',
        );
        assert(
          (await repo.loadWorkspace()).items.find((item) => item.id === id(5))
            ?.position === 4,
          'the projected order is independent of storage',
        );
        assert(
          await controller.flush(),
          'explicit flush acknowledges the net order',
        );
      } finally {
        controller.dispose();
      }
      const epoch = await repo.getEpoch();
      repo.close();
      db = new ScratchtreeDatabase({ name });
      repo = new DexieRepository(db, files);
      const saved = await repo.loadWorkspace();
      const positions = saved.items
        .filter((item) => item.parentId === null)
        .sort((a, b) => a.position - b.position)
        .map((item) => item.id);
      assert(
        JSON.stringify(positions) ===
          JSON.stringify([id(1), id(2), id(5), id(3), id(4)]),
        'reopened exact net order',
      );
      for (const item of original.items) {
        const reopened = saved.items.find((current) => current.id === item.id);
        assert(
          reopened?.markdown === item.markdown &&
            reopened.parentId === item.parentId,
          'exact Markdown and ownership survive reopen',
        );
        if (item.parentId !== null)
          assert(
            reopened.position === item.position &&
              reopened.updatedAt === item.updatedAt,
            'descendant rank and timestamp unchanged',
          );
      }
      assert(
        JSON.stringify(saved.drafts) === JSON.stringify(original.drafts),
        'scoped draft survived reopen',
      );
      assert((await repo.getEpoch()) === epoch, 'reopened original epoch');
      assert(
        (await db.pending.toArray()).filter(
          (entry) => entry.command.kind === 'moveItems',
        ).length === 1,
        'exactly one journaled move',
      );
    } else if (
      scenario === 'keyboard-reorder-epoch' ||
      scenario === 'keyboard-reorder-dirty-epoch'
    ) {
      const dirty = scenario === 'keyboard-reorder-dirty-epoch';
      await capture(1, 'first original');
      await capture(2, 'second original');
      const controller = new WorkspaceController(repo);
      const other = new DexieRepository(
        new ScratchtreeDatabase({ name }),
        files,
      );
      try {
        await controller.start();
        const generation = controller.state.cacheGeneration;
        const originalEpoch = await repo.getEpoch();
        assert(
          controller.stageKeyboardReorder([id(2)], -1),
          'original epoch tap',
        );
        const replacement = await other.loadWorkspace();
        replacement.items[1].markdown = 'same ID in the new library';
        read = encodeCloudBackup({
          library: { items: replacement.items, purgedIds: [] },
          device: { drafts: [], undoDeleteIds: [], recovery: [] },
        });
        const preview = await other.previewRestore();
        assert(preview, 'prepare replacement from another binding');
        await other.confirmRestore(preview.token, true);
        const replacementEpoch = await other.getEpoch();
        assert(
          replacementEpoch !== originalEpoch,
          'different epoch with same exact IDs',
        );
        if (dirty)
          controller.editSource('retain the original draft before replacing');
        assert(
          !(await controller.flush()),
          'the stale reorder blocks an explicit flush',
        );
        assert(
          await controller.refreshFromRepository(),
          'acknowledge the replacement through normal refresh',
        );
        assert(
          controller.state.cacheGeneration === generation + 1,
          'normal refresh must still replace the editor generation',
        );
        if (dirty)
          assert(
            (await db.recovery.toArray()).some(
              (entry) =>
                entry.kind === 'draft' &&
                entry.originEpoch === originalEpoch &&
                entry.markdown === 'retain the original draft before replacing',
            ),
            'the dirty checkpoint survives in recovery under the original epoch',
          );
        assert(
          controller.state.keyboardOrder === null &&
            controller.state.keyboardReorderError.includes('replaced'),
          'original keyboard order is unavailable with an explicit conflict',
        );
        assert(
          controller.state.snapshot.items.find((entry) => entry.id === id(2))
            ?.markdown === 'same ID in the new library' &&
            controller.state.snapshot.items.find((entry) => entry.id === id(2))
              ?.position === 1,
          'same-ID replacement preserved source and order',
        );
      } finally {
        controller.dispose();
        other.close();
      }
    } else if (scenario === 'group-mutations') {
      await capture(1);
      await capture(2);
      await capture(3);
      await rejects(() => repo.setItemsDone([id(1), id(4)], true));
      assert(
        !(await repo.loadWorkspace()).items.some((item) => item.done),
        'a missing completion target leaves all siblings unchanged',
      );
      const completed = await repo.setItemsDone([id(1), id(2)], true);
      assert(
        completed.items.filter((item) => item.done).length === 2,
        'exact completion group acknowledged',
      );
      await repo.createChildTree({
        id: id(4),
        parent: { scope: 'live', itemId: id(1) },
      });
      await repo.deleteItem(id(1));
      await repo.deleteItem(id(2));
      const request = {
        ids: [id(1), id(2)],
        location: trash,
        expectedSubtreeIds: [id(1), id(2), id(4)],
      };
      await rejects(() =>
        repo.purgeItem({ ...request, expectedSubtreeIds: request.ids }),
      );
      assert(
        (await repo.loadWorkspace()).items.length === 4,
        'stale purge changes nothing',
      );
      await repo.restoreItem(id(2));
      await rejects(() => repo.purgeItem(request));
      assert(
        (await repo.loadWorkspace()).items.length === 4,
        'live member blocks the whole purge',
      );
      await repo.deleteItem(id(2));
      const result = await repo.purgeItem(request);
      assert(
        result.removedIds.join() === request.expectedSubtreeIds.join() &&
          result.workspace.items[0]?.id === id(3) &&
          result.workspace.items.length === 1,
        'purge removes exactly the selected roots and their descendants',
      );
      const replay = await repo.purgeItem(request);
      assert(
        replay.removedIds.join() === result.removedIds.join(),
        'exact replay acknowledges the group',
      );
    } else if (scenario === 'commands') {
      await capture(1);
      await capture(2);
      await repo.promoteItem(id(1));
      await repo.setItemDone(id(1), true);
      await repo.setItemColor(id(1), 'blue');
      const prior = (await repo.loadWorkspace()).items.find(
        (x) => x.id === id(1),
      )!;
      await repo.setItemDone(id(1), true);
      await repo.reorderItem({ id: id(2), group: root, toIndex: 0 });
      let s = await repo.loadWorkspace();
      assert(
        s.items.find((x) => x.id === id(1))!.updatedAt === prior.updatedAt,
        'neighbor timestamp',
      );
      await repo.transitionLocation({
        from: { scope: 'live', itemId: id(1) },
        to: root,
        promoteDestination: false,
      });
      s = await repo.loadWorkspace();
      assert(s.items.find((x) => x.id === id(1))!.kind === 'note', 'demote');
      await repo.createChildTree({
        id: id(3),
        parent: { scope: 'live', itemId: id(1) },
      });
      s = await repo.loadWorkspace();
      assert(
        s.items.find((x) => x.id === id(1))!.kind === 'tree' &&
          s.items.find((x) => x.id === id(3))!.markdown === 'Untitled',
        'atomic child promotion',
      );
      await rejects(() =>
        repo.createChildTree({
          id: id(2),
          parent: { scope: 'live', itemId: id(3) },
        }),
      );
      assert(
        (await repo.loadWorkspace()).items.find((x) => x.id === id(3))!.kind ===
          'tree',
        'failure rollback',
      );
    } else if (
      scenario === 'stale-search-reveal' ||
      scenario === 'stale-search-destination'
    ) {
      const moveDestination = scenario === 'stale-search-destination';
      const departure = { scope: 'live', itemId: id(1) } as const;
      const destination = { scope: 'live', itemId: id(2) } as const;
      await capture(1);
      await repo.promoteItem(id(1));
      await capture(2);
      await capture(3, 'Search target', destination);
      await capture(4, 'Surviving sibling', destination);
      const epoch = await repo.getEpoch();
      const witnessCount = await db.witnesses.count();
      const pendingCount = await db.pending.count();
      let concurrentChange: Promise<unknown> | undefined;
      const trashedAt = Date.now();
      const changeDuringBarrier = () => {
        concurrentChange = ScratchtreeDatabase.ignoreTransaction(() =>
          moveDestination
            ? db.notes.update([epoch, id(2)], {
                'placement.deletedAt': trashedAt,
                'placement.restoreIndex': 1,
              })
            : db.notes.delete([epoch, id(3)]),
        );
      };
      db.pending.hook('creating', changeDuringBarrier);
      try {
        await rejects(() =>
          repo.transitionLocation({
            from: departure,
            to: destination,
            promoteDestination: false,
            expectedChildId: id(3),
          }),
        );
      } finally {
        db.pending.hook('creating').unsubscribe(changeDuringBarrier);
      }
      assert(concurrentChange, 'the result location changed after staging');
      await concurrentChange;
      const snapshot = await repo.loadWorkspace();
      assert(
        snapshot.items.find((item) => item.id === id(1))?.kind === 'tree',
        'the invalidated reveal leaves the departure tree intact',
      );
      assert(
        moveDestination
          ? snapshot.items.find((item) => item.id === id(2))?.deletedAt ===
              trashedAt
          : !snapshot.items.some((item) => item.id === id(3)),
        'the concurrent change is preserved',
      );
      assert(
        (await db.pending.count()) === pendingCount &&
          (await db.witnesses.count()) === witnessCount,
        'the rejected reveal leaves no pending intent or witness',
      );
    } else if (scenario === 'drafts') {
      await repo.checkpointDraft('compose', 'new', 3);
      await repo.checkpointDraft('compose', 'stale', 1);
      assert(
        (await repo.loadWorkspace()).drafts[0].markdown === 'new',
        'stale revision',
      );
      await capture(1);
      assert(
        (await repo.loadWorkspace()).drafts[0].revision === 3,
        'newer checkpoint survives capture ack',
      );
      await repo.checkpointDraft(id(1), 'dirty', 4);
      await repo.saveItemSource(id(1), 'saved', { key: id(1), revision: 3 });
      assert(
        (await repo.loadWorkspace()).drafts.some((d) => d.key === id(1)),
        'newer source draft survives',
      );
      await repo.saveItemSource(id(1), 'saved', { key: id(1), revision: 4 });
      await repo.discardDraft('compose');
      assert(
        (await repo.loadWorkspace()).drafts.length === 0,
        'ack and discard',
      );
    } else if (scenario === 'structure') {
      await capture(1);
      await capture(2);
      await repo.createChildTree({ id: id(3), parent: root });
      let s = await repo.loadWorkspace();
      const r = captureMoveProof(s, {
        ids: [id(1), id(2)],
        from: root,
        to: { scope: 'live', itemId: id(3) },
        beforeFrom: [id(1), id(2), id(3)],
        beforeTo: [],
        afterFrom: [id(3)],
        afterTo: [id(1), id(2)],
      });
      await repo.moveItems(r);
      await repo.moveItems(r);
      s = await repo.loadWorkspace();
      assert(
        s.items.filter((x) => x.parentId === id(3)).length === 2,
        'move exact replay',
      );
      await rejects(() =>
        repo.moveItems({
          ...r,
          ids: [id(3)],
          from: root,
          to: { scope: 'live', itemId: id(3) },
        }),
      );
      await repo.reorderItem({
        id: id(2),
        group: { scope: 'live', itemId: id(3) },
        toIndex: 0,
      });
      await rejects(() => repo.moveItems(r));
    } else if (scenario === 'trash') {
      await repo.createChildTree({ id: id(1), parent: root });
      await repo.captureItem({
        id: id(2),
        location: { scope: 'live', itemId: id(1) },
        markdown: 'child',
        draft: { key: `compose:${id(1)}`, revision: 0 },
      });
      await capture(3);
      await repo.deleteItem(id(2));
      await repo.deleteItem(id(1));
      await repo.restoreItem(id(1));
      let s = await repo.loadWorkspace();
      assert(
        s.items.find((x) => x.id === id(2))!.deletedAt !== null,
        'independent deletion retained',
      );
      const r = captureMoveProof(s, {
        ids: [id(1), id(3)],
        from: root,
        to: trash,
        beforeFrom: [id(1), id(3)],
        beforeTo: [id(2)],
        afterFrom: [],
        afterTo: [id(2), id(1), id(3)],
      });
      await repo.moveItems(r);
      s = await repo.loadWorkspace();
      assert(s.undoDeleteIds.length === 2, 'group Undo');
      await repo.undoDelete(captureUndoDelete(s));
      await repo.deleteItem(id(1));
      s = await repo.loadWorkspace();
      const purged = await repo.purgeItem({
        id: id(1),
        location: trash,
        expectedSubtreeIds: subtreeIds(s, id(1)),
      });
      assert(
        purged.removedIds.includes(id(1)) &&
          purged.workspace.items.some((x) => x.id === id(2)),
        'purge exact subtree',
      );
      assert(
        !(await db.notes.get([await repo.getEpoch(), id(1)])),
        'acknowledged purge removes the raw payload while keeping its tombstone',
      );
      await rejects(() => capture(1, 'resurrection'));
    } else if (scenario === 'barriers') {
      await capture(1);
      const old = await repo.loadWorkspace();
      const off = () => {
        throw new Error('barrier failed');
      };
      db.pending.hook('creating', off);
      await rejects(() =>
        repo.saveItemSource(id(1), 'retained', { key: id(1), revision: 0 }),
      );
      db.pending.hook('creating').unsubscribe(off);
      assert(
        (await repo.loadWorkspace()).items[0].markdown ===
          old.items[0].markdown,
        'barrier prevents shared write',
      );
      let fail = true;
      const hook = () => {
        if (fail) throw new Error('uncertain');
      };
      db.notes.hook('updating', hook);
      await rejects(() =>
        repo.saveItemSource(id(1), 'retained', { key: id(1), revision: 0 }),
      );
      const pending = (await db.pending.toArray()).find(
        (x) => x.command.kind === 'saveItemSource',
      )!;
      assert(pending, 'durable intent survives shared failure');
      fail = false;
      await repo.saveItemSource(id(1), 'retained', { key: id(1), revision: 0 });
      assert(
        (await db.pending.toArray()).filter(
          (x) => x.fingerprint === pending.fingerprint,
        ).length === 1,
        'retry stable identity',
      );
      assert(await db.witnesses.get(pending.id), 'exact retry witness');
      db.notes.hook('updating').unsubscribe(hook);
    } else if (scenario === 'backup') {
      await capture(1);
      await repo.exportBackup();
      assert(written, 'export IO');
      const b = validateCloudBackup(written);
      assert(!('code' in b), 'valid V8');
      assert(
        b.device.recovery.some(
          (x) => x.kind === 'source' && x.markdown === 'note1',
        ),
        'pending recovery exported',
      );
      read = encodeCloudBackup({
        library: { items: [], purgedIds: [] },
        device: { drafts: [], undoDeleteIds: [], recovery: [] },
      });
      let preview = await repo.previewRestore();
      assert(preview, 'preview');
      assert(
        (await repo.confirmRestore(preview.token, false)) === null,
        'cancel',
      );
      assert(
        (await repo.loadWorkspace()).items.length === 1,
        'cancel preserves',
      );
      preview = await repo.previewRestore();
      assert(preview, 'preview2');
      safetyFails = true;
      await rejects(() => repo.confirmRestore(preview!.token, true));
      assert(
        (await repo.loadWorkspace()).items.length === 1,
        'safety failure preserves',
      );
      const oldEpoch = await repo.getEpoch();
      safetyFails = false;
      await repo.confirmRestore(preview.token, true);
      assert(
        (await repo.loadWorkspace()).items.length === 0 &&
          (await repo.getEpoch()) !== oldEpoch,
        'fresh epoch replacement',
      );
      await repo.exportBackup();
      const after = validateCloudBackup(written!);
      assert(
        !('code' in after) &&
          after.device.recovery.some((x) => x.kind === 'library'),
        'retired work recovery',
      );
    } else if (scenario === 'atomicity') {
      await capture(1);
      const epoch = await repo.getEpoch();
      let fail = true;
      const hook = () => {
        if (fail) throw new Error('atomic child failure');
      };
      db.notes.hook('creating', hook);
      await rejects(() =>
        repo.createChildTree({
          id: id(2),
          parent: { scope: 'live', itemId: id(1) },
        }),
      );
      assert(
        (await repo.loadWorkspace()).items[0].kind === 'note' &&
          !(await db.notes.get([epoch, id(2)])),
        'no partial promotion or insertion',
      );
      const intent = (await db.pending.toArray()).find(
        (x) => x.command.kind === 'createChildTree',
      )!;
      repo.close();
      db = new ScratchtreeDatabase({ name });
      repo = new DexieRepository(db, files);
      await repo.loadWorkspace();
      await repo.createChildTree({
        id: id(2),
        parent: { scope: 'live', itemId: id(1) },
      });
      assert(
        (await repo.loadWorkspace()).items.length === 2 &&
          (await db.witnesses.get(intent.id)),
        'reopened exact child intent',
      );
    } else if (scenario === 'epoch-isolation') {
      await capture(1, 'old');
      const oldEpoch = await repo.getEpoch();
      const snapshot = await repo.loadWorkspace();
      snapshot.items[0].markdown = 'replacement';
      read = encodeCloudBackup({
        library: { items: snapshot.items, purgedIds: [] },
        device: { drafts: [], undoDeleteIds: [], recovery: [] },
      });
      const preview = await repo.previewRestore();
      assert(preview, 'preview');
      await repo.confirmRestore(preview.token, true);
      const newEpoch = await repo.getEpoch();
      assert(
        oldEpoch !== newEpoch &&
          (await db.notes.get([oldEpoch, id(1)]))?.markdown === 'old' &&
          (await db.notes.get([newEpoch, id(1)]))?.markdown === 'replacement',
        'same exact UUID retains separate epoch rows',
      );
      await repo.saveItemSource(id(1), 'new edit', { key: id(1), revision: 0 });
      assert(
        (await db.notes.get([oldEpoch, id(1)]))?.markdown === 'old',
        'no retired epoch crosswrite',
      );
      await db.notes.update([newEpoch, id(1)], {
        owner: 'provider',
        realmId: 'realm',
      } as never);
      assert(
        (await repo.loadWorkspace()).items[0].markdown === 'new edit',
        'only provider-owned extras stripped',
      );
    } else if (scenario === 'lost-ack') {
      await capture(1);
      const first = (await db.pending.toArray())[0];
      repo.close();
      db = new ScratchtreeDatabase({ name });
      repo = new DexieRepository(db, files);
      await repo.loadWorkspace();
      await capture(1);
      assert(
        (await db.pending.count()) === 1 && (await db.witnesses.get(first.id)),
        'lost acknowledgment exact replay identity',
      );
      await repo.saveItemSource(id(1), 'second', { key: id(1), revision: 0 });
      await repo.saveItemSource(id(1), 'note1', { key: id(1), revision: 0 });
      assert(
        (await repo.loadWorkspace()).items[0].markdown === 'note1',
        'intentional later revert allowed',
      );
    } else if (scenario === 'undo-facts') {
      await capture(1);
      await capture(2);
      let s = await repo.loadWorkspace();
      await repo.moveItems(
        captureMoveProof(s, {
          ids: [id(1), id(2)],
          from: root,
          to: trash,
          beforeFrom: [id(1), id(2)],
          beforeTo: [],
          afterFrom: [],
          afterTo: [id(1), id(2)],
        }),
      );
      const epoch = await repo.getEpoch(),
        row = await db.notes.get([epoch, id(1)]);
      assert(row, 'row');
      await db.notes.update([epoch, id(1)], {
        placement: {
          ...row.placement,
          deletedAt: row.placement.deletedAt! + 100,
        },
      });
      s = await repo.loadWorkspace();
      assert(
        s.undoDeleteIds.length === 1 && s.undoDeleteIds[0] === id(2),
        'remote redelete removes only original deletion fact',
      );
      await repo.undoDelete(captureUndoDelete(s));
      s = await repo.loadWorkspace();
      assert(
        s.items.find((x) => x.id === id(1))!.deletedAt !== null &&
          s.items.find((x) => x.id === id(2))!.deletedAt === null,
        'Undo cannot consume redelete',
      );
    } else if (scenario === 'backup-failures') {
      await capture(1);
      await db.device.put({ key: 'unknown-setting', value: 'retained' });
      assert((await repo.previewRestore()) === null, 'cancel read');
      read = '{"version":7}';
      await rejects(() => repo.previewRestore());
      read = encodeCloudBackup({
        library: { items: [], purgedIds: [] },
        device: { drafts: [], undoDeleteIds: [], recovery: [] },
      });
      const preview = await repo.previewRestore();
      assert(preview, 'preview');
      const hook = () => {
        throw new Error('replacement transaction failure');
      };
      db.libraries.hook('updating', hook);
      await rejects(() => repo.confirmRestore(preview.token, true));
      db.libraries.hook('updating').unsubscribe(hook);
      assert(
        (await repo.loadWorkspace()).items.length === 1,
        'replacement failure rollback',
      );
      await repo.confirmRestore(preview.token, true);
      assert(
        (await repo.loadWorkspace()).items.length === 0,
        'same restore token retries',
      );
      assert(
        (await db.device.get('unknown-setting'))?.value === 'retained',
        'replacement preserves unknown settings',
      );
    } else if (scenario === 'local-restore-barriers') {
      repo = new DexieRepository(db, files, undefined, true);
      await repo.loadWorkspace();
      await capture(1, 'outgoing');
      const original = await repo.getEpoch();
      const prior = await repo.loadWorkspace();
      read = encodeCloudBackup({
        library: {
          items: [{ ...prior.items[0], id: id(2), markdown: 'incoming' }],
          purgedIds: [id(3)],
        },
        device: { drafts: [], undoDeleteIds: [], recovery: [] },
      });
      const preview = await repo.previewRestore();
      assert(preview, 'valid local preview');
      const replace = () => repo.confirmRestore(preview.token, true);
      safetyFails = true;
      await rejects(replace, 'safety failed');
      safetyFails = false;
      // A peer can change the device binding while the safety file is saved.
      const save = files.writeSafety;
      files.writeSafety = attach;
      await rejects(replace);
      files.writeSafety = save;
      await db.device.delete('session-activation');
      const abort = () => {
        throw Error('interrupted after note insertion');
      };
      db.purges.hook('creating', abort);
      await rejects(replace);
      db.purges.hook('creating').unsubscribe(abort);
      assert(
        (await db.libraries.get('local'))?.epoch === original &&
          (await db.notes.count()) === 1 &&
          (await db.recovery.count()) === 0 &&
          (await db.pending.count()) === 0 &&
          (await db.witnesses.count()) === 0,
        'an interrupted local replacement must leave no new rows',
      );
      const restored = await replace();
      assert(
        restored?.items[0].markdown === 'incoming',
        'same token succeeds after rollback',
      );
      const records = await db.recovery.toArray();
      assert(
        records.length === 1 &&
          records[0].kind === 'library' &&
          records[0].snapshot.items[0].markdown === 'outgoing',
        'the replaced local library is recoverable once',
      );
      const epoch = await repo.getEpoch();
      const marker = await db.purges.get([epoch, id(3)]);
      assert(marker, 'purge fact from backup');
      await capture(4);
      assert(
        (await db.purges.get([epoch, id(3)]))?.purgedAt === marker.purgedAt,
        'unrelated saves preserve the original purge time',
      );
    } else if (scenario === 'invalidation-reads') {
      await capture(1);
      await capture(2);
      const epoch = await repo.getEpoch();
      const peer = new ScratchtreeDatabase({ name });
      let calls = 0,
        materialized = 0;
      const observe = <T>(row: T) => {
        materialized++;
        return row;
      };
      const groupKey = groupRowId(epoch);
      const groups = { id: groupKey, epoch, ['m_favorites_' + id(1)]: 0 };
      await peer.libraries.put(groups);
      db.libraries.hook('reading', (row) =>
        row?.id === groupKey ? observe(row) : row,
      );
      db.notes.hook('reading', observe);
      db.orders.hook('reading', observe);
      db.purges.hook('reading', observe);
      const unsubscribe = repo.subscribeInvalidation(() => calls++);
      async function notified(start: number) {
        for (let i = 0; i < 100 && calls === start; i++)
          await new Promise((resolve) => setTimeout(resolve, 10));
        assert(calls > start, 'missing invalidation');
      }
      try {
        await notified(0);
        let start = calls;
        await peer.notes.update([epoch, id(1)], { markdown: 'same count' });
        await notified(start);
        start = calls;
        await peer.orders.update([epoch, 'root:live'], { ids: [id(2), id(1)] });
        await notified(start);
        start = calls;
        await peer.purges.put({ epoch, id: id(3), purgedAt: 1 });
        await notified(start);
        start = calls;
        await peer.purges.update([epoch, id(3)], { purgedAt: 2 });
        await notified(start);
        start = calls;
        await peer.libraries.put({ ...groups, ['m_favorites_' + id(2)]: 1 });
        await notified(start);
        start = calls;
        await peer.notes.delete([epoch, id(1)]);
        await notified(start);
        assert(
          materialized === 0,
          'observing an invalidation loaded entire records',
        );
      } finally {
        unsubscribe();
        peer.close();
      }
    } else if (scenario === 'invalidations') {
      let calls = 0;
      const unsubscribe = repo.subscribeInvalidation(() => calls++);
      for (let i = 0; i < 40 && calls === 0; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      const initial = calls;
      await capture(1);
      for (let i = 0; i < 40 && calls <= initial; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert(calls > initial, 'mutation emits an observable invalidation');
      unsubscribe();
      const before = calls;
      await repo.setItemDone(id(1), true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert(calls === before, 'unsubscribe');
    } else if (scenario === 'remote-epoch') {
      await capture(1, 'old');
      await repo.checkpointDraft(`compose:${id(1)}`, 'old composer', 2);
      await repo.checkpointDraft(id(1), 'old inline', 4);
      const oldEpoch = await repo.getEpoch();
      const otherDb = new ScratchtreeDatabase({ name }),
        other = new DexieRepository(otherDb, files);
      await other.loadWorkspace();
      const old = await other.loadWorkspace();
      old.items[0].markdown = 'replacement';
      read = encodeCloudBackup({
        library: { items: old.items, purgedIds: [] },
        device: { drafts: [], undoDeleteIds: [], recovery: [] },
      });
      const preview = await other.previewRestore();
      assert(preview, 'remote preview');
      await other.confirmRestore(preview.token, true);
      const newEpoch = await other.getEpoch();
      assert(
        (await repo.getEpoch()) === oldEpoch &&
          (await repo.readCurrentEpoch()) === newEpoch,
        'pointer reads never adopt a replacement',
      );
      const queued = repo.saveItemSource(id(1), 'retired latest', {
        key: id(1),
        revision: 4,
      });
      await rejects(() => queued);
      assert(
        (await db.notes.get([newEpoch, id(1)]))?.markdown === 'replacement',
        'oldeditor source cannot cross sameUUID epoch',
      );
      await rejects(() =>
        repo.checkpointDraft(`compose:${id(1)}`, 'newest retired draft', 5),
      );
      await repo.loadWorkspace();
      assert(
        (await repo.getEpoch()) === newEpoch,
        'explicit load adopts acknowledged view',
      );
      await repo.exportBackup();
      const exported = validateCloudBackup(written!);
      assert(!('code' in exported), 'recovery export');
      assert(
        exported.device.recovery.some(
          (x) =>
            x.kind === 'source' &&
            x.originEpoch === oldEpoch &&
            x.markdown === 'retired latest',
        ),
        'retired pending source exported',
      );
      assert(
        exported.device.recovery.some(
          (x) =>
            x.kind === 'draft' &&
            x.originEpoch === oldEpoch &&
            x.markdown === 'newest retired draft',
        ) ||
          exported.device.recovery.some(
            (x) =>
              x.kind === 'library' &&
              x.originEpoch === oldEpoch &&
              x.snapshot.drafts.some(
                (d) => d.markdown === 'newest retired draft',
              ),
          ),
        'retired checkpoint exported',
      );
      other.close();
    } else if (scenario === 'captured-outcome-clock') {
      const originalNow = Date.now;
      let clock = 100000;
      Date.now = () => clock;
      try {
        await capture(1, 'original');
        const advance = () => {
          clock += 10000;
        };
        db.pending.hook('creating', advance);
        const operations = [
          {
            kind: 'saveItemSource',
            run: () =>
              repo.saveItemSource(id(1), 'captured source', {
                key: id(1),
                revision: 1,
              }),
          },
          { kind: 'setItemDone', run: () => repo.setItemDone(id(1), true) },
          { kind: 'setItemColor', run: () => repo.setItemColor(id(1), 'blue') },
          { kind: 'promoteItem', run: () => repo.promoteItem(id(1)) },
        ];
        for (const operation of operations) {
          clock += 1000;
          const committed = await operation.run();
          const intent = (await db.pending.toArray()).find(
            (x) => x.command.kind === operation.kind,
          )!;
          assert(intent, 'captured intent');
          const outcome = intent.expected.items.find((x) => x.id === id(1));
          assert(outcome, 'captured outcome');
          const item = committed.items.find((x) => x.id === id(1))!;
          assert(
            (await digest(item)) === outcome.digest,
            'committed existing-item outcome uses the captured timestamp across the barrier',
          );
          const counts = {
            pending: await db.pending.count(),
            witnesses: await db.witnesses.count(),
          };
          const snapshot = JSON.stringify(committed.items);
          repo.close();
          db = new ScratchtreeDatabase({ name });
          repo = new DexieRepository(db, files);
          await repo.loadWorkspace();
          clock += 100000;
          const replay = await operation.run();
          assert(
            (await db.pending.count()) === counts.pending &&
              (await db.witnesses.count()) === counts.witnesses &&
              (await db.witnesses.get(intent.id)),
            'existing-item reopen replay reuses exact intent and witness',
          );
          assert(
            JSON.stringify(replay.items) === snapshot,
            'existing-item acknowledged replay does not touch timestamps',
          );
          db.pending.hook('creating', advance);
        }
        // A newer unrelated field/time is retained, but it cannot manufacture a new source intent.
        const sourceIntent = (await db.pending.toArray()).find(
          (x) => x.command.kind === 'saveItemSource',
        )!;
        const epoch = await repo.getEpoch();
        clock += 1000;
        await db.notes.update([epoch, id(1)], {
          color: 'pink',
          updatedAt: clock,
        });
        const count = await db.pending.count();
        await repo.saveItemSource(id(1), 'captured source', {
          key: id(1),
          revision: 1,
        });
        const item = (await repo.loadWorkspace()).items[0];
        assert(
          item.color === 'pink' &&
            item.updatedAt === clock &&
            (await db.pending.count()) === count &&
            (await db.witnesses.get(sourceIntent.id)),
          'unrelated newer metadata preserves source retry identity and timestamp',
        );
      } finally {
        Date.now = originalNow;
      }
    } else if (scenario === 'purged-latest-input') {
      await capture(1, 'original');
      await repo.checkpointDraft(id(1), 'older inline', 2);
      await repo.checkpointDraft(`compose:${id(1)}`, 'older composer', 2);
      const epoch = await repo.getEpoch();
      await db.purges.put({ id: id(1), epoch, purgedAt: Date.now() });
      const pendingCount = await db.pending.count(),
        witnessCount = await db.witnesses.count();
      await rejects(() =>
        repo.saveItemSource(id(1), 'latest supplied source\r\n雪😀', {
          key: id(1),
          revision: 4,
        }),
      );
      const newestSource = (await db.recovery.toArray()).find(
        (x) =>
          x.kind === 'source' && x.itemId === id(1) && x.originEpoch === epoch,
      )!;
      await rejects(() =>
        repo.saveItemSource(id(1), 'older captured source retry', {
          key: id(1),
          revision: 3,
        }),
      );
      assert(
        JSON.stringify(await db.recovery.get(newestSource.id)) ===
          JSON.stringify(newestSource),
        'older rejected source revision cannot replace the newest exact recovery record',
      );
      assert(
        (await db.drafts.get([epoch, id(1)]))?.revision === 2,
        'rejected source does not acknowledge its draft',
      );
      await rejects(() =>
        repo.checkpointDraft(id(1), 'latest supplied inline', 5),
      );
      await rejects(() =>
        repo.checkpointDraft(`compose:${id(1)}`, 'latest supplied composer', 5),
      );
      await rejects(() =>
        repo.checkpointDraft(id(1), 'stale inline must not replace latest', 4),
      );
      await rejects(() =>
        repo.checkpointDraft(
          `compose:${id(1)}`,
          'stale composer must not replace latest',
          4,
        ),
      );
      assert(
        (await db.pending.count()) === pendingCount &&
          (await db.witnesses.count()) === witnessCount,
        'missing targets do not acquire admission witnesses or successful pending writes',
      );
      repo.close();
      db = new ScratchtreeDatabase({ name });
      repo = new DexieRepository(db, files);
      assert(
        (await repo.loadWorkspace()).items.length === 0,
        'latest input never resurrects a purged note',
      );
      await rejects(() =>
        repo.saveItemSource(id(1), 'older source after reopen', {
          key: id(1),
          revision: 3,
        }),
      );
      await rejects(() =>
        repo.saveItemSource(id(1), 'x'.repeat(MAX_SOURCE + 1), {
          key: id(1),
          revision: 3,
        }),
      );
      await rejects(() =>
        repo.checkpointDraft(id(1), 'older checkpoint after source/reopen', 4),
      );
      assert(
        JSON.stringify(await db.recovery.get(newestSource.id)) ===
          JSON.stringify(newestSource),
        'source recovery identity and newest revision survive stale retries after reopen',
      );
      assert(
        (await db.pending.count()) === pendingCount &&
          (await db.witnesses.count()) === witnessCount,
        'cross checkpoint/source rejection never admits a shared command',
      );
      await repo.exportBackup();
      const exported = validateCloudBackup(written!);
      assert(!('code' in exported), 'strict recovery export');
      assert(
        exported.device.recovery.some(
          (x) =>
            x.kind === 'source' &&
            x.itemId === id(1) &&
            x.originEpoch === epoch &&
            x.markdown === 'latest supplied source\r\n雪😀',
        ),
        'latest source after purge is durably exported',
      );
      assert(
        exported.device.recovery.some(
          (x) =>
            x.kind === 'draft' &&
            x.draftKey === id(1) &&
            x.originEpoch === epoch &&
            x.markdown === 'latest supplied inline',
        ),
        'latest inline checkpoint after purge survives reopen',
      );
      assert(
        exported.device.recovery.some(
          (x) =>
            x.kind === 'draft' &&
            x.draftKey === `compose:${id(1)}` &&
            x.originEpoch === epoch &&
            x.markdown === 'latest supplied composer',
        ),
        'latest scoped composer checkpoint after purge survives reopen',
      );
    } else if (scenario === 'large-reorder-intent') {
      const epoch = await repo.getEpoch();
      const notes = Array.from({ length: 6 }, (_, n) => ({
        id: id(n + 1),
        epoch,
        kind: 'note' as const,
        markdown: String(n) + '\n' + 'x'.repeat(MAX_SOURCE - 2),
        done: false,
        color: null,
        createdAt: n,
        updatedAt: n,
        placement: {
          parentId: null,
          deletedAt: null,
          restoreParentId: null,
          restoreIndex: null,
        },
      }));
      await db.notes.bulkAdd(notes);
      await repo.loadWorkspace();
      assert(
        (await db.pending.count()) === 0,
        'valid 6 MiB library starts without unresolved intents',
      );
      await repo.exportBackup();
      assert(
        written && new TextEncoder().encode(written).length < 10 * 1024 * 1024,
        'library fits current complete backup limit',
      );
      const result = await repo.reorderItem({
        id: id(6),
        group: root,
        toIndex: 0,
      });
      assert(
        result.items.find((x) => x.id === id(6))!.position === 0,
        'long reorder commits for a valid multi-megabyte library',
      );
      const intent = (await db.pending.toArray())[0];
      assert(
        new TextEncoder().encode(JSON.stringify(intent)).length < 64000,
        'structural intent excludes unchanged Markdown',
      );
      const timestamp = result.items.find((x) => x.id === id(6))!.updatedAt;
      repo.close();
      db = new ScratchtreeDatabase({ name });
      repo = new DexieRepository(db, files);
      await repo.loadWorkspace();
      await repo.reorderItem({ id: id(6), group: root, toIndex: 0 });
      const replay = await repo.loadWorkspace();
      assert(
        (await db.pending.count()) === 1 &&
          (await db.witnesses.count()) === 1 &&
          (await db.witnesses.get(intent.id)),
        'large reorder reopen replay keeps exact witness',
      );
      assert(
        replay.items.find((x) => x.id === id(6))!.updatedAt === timestamp &&
          replay.items.every(
            (x) => x.markdown === notes.find((n) => n.id === x.id)!.markdown,
          ),
        'replay preserves source bytes and captured metadata',
      );
    } else if (scenario === 'recovery-collision') {
      await capture(1);
      await repo.exportBackup();
      const exported = validateCloudBackup(written!);
      assert(!('code' in exported), 'backup');
      const record = exported.device.recovery.find((x) => x.kind === 'source');
      assert(record && record.kind === 'source', 'source recovery');
      record.markdown = 'different imported recovery';
      read = encodeCloudBackup({
        library: exported.library,
        device: exported.device,
      });
      const preview = await repo.previewRestore();
      assert(preview, 'preview');
      const epoch = await repo.getEpoch();
      await repo.confirmRestore(preview.token, true);
      assert(
        read ===
          encodeCloudBackup(
            { library: exported.library, device: exported.device },
            JSON.parse(read!).exportedAt,
          ),
        'restore leaves the captured input unchanged',
      );
      const recoveries = await db.recovery.toArray();
      assert(
        (await repo.getEpoch()) !== epoch &&
          recoveries.some(
            (x) => x.kind === 'source' && x.markdown === 'note1',
          ) &&
          recoveries.some(
            (x) =>
              x.kind === 'source' &&
              x.markdown === 'different imported recovery',
          ),
        'collision retains both exact source alternatives',
      );
    } else if (scenario === 'field-merge-retry') {
      await capture(1);
      const epoch = await repo.getEpoch();
      const fail = () => {
        throw new Error('source transaction failure');
      };
      db.notes.hook('updating', fail);
      await rejects(() =>
        repo.saveItemSource(id(1), 'retry source', { key: id(1), revision: 1 }),
      );
      db.notes.hook('updating').unsubscribe(fail);
      await db.notes.update([epoch, id(1)], {
        color: 'blue',
        owner: 'provider',
        realmId: 'private',
      } as never);
      await repo.saveItemSource(id(1), 'retry source', {
        key: id(1),
        revision: 1,
      });
      const item = (await db.notes.get([epoch, id(1)])) as
        | { markdown: string; color: string; owner: string; realmId: string }
        | undefined;
      assert(
        item &&
          item.markdown === 'retry source' &&
          item.color === 'blue' &&
          item.owner === 'provider' &&
          item.realmId === 'private',
        'source retry updates only its own properties',
      );
    } else if (scenario === 'indexed-capture-delete') {
      const source = '雪😀\r\n"escaped"\\\ud800';
      await capture(1, 'Parent');
      await capture(2, 'Unrelated');
      await capture(3, 'Previous trash');
      await repo.deleteItem(id(3));
      const at = { scope: 'live' as const, itemId: id(1) };
      const epoch = await repo.getEpoch();
      const originalRoot = await db.orders.get([epoch, 'root:live']);
      const stringify = JSON.stringify;
      let envelopes = 0;
      JSON.stringify = new Proxy(stringify, {
        apply(target, receiver, args) {
          if (
            args[0]?.format === 'scratchtree' &&
            args[0]?.library?.items.length
          )
            envelopes++;
          return Reflect.apply(target, receiver, args);
        },
      });
      let captured, deleted;
      try {
        captured = await capture(4, source, at);
        deleted = await repo.deleteItem(id(4));
      } finally {
        JSON.stringify = stringify;
      }
      assert(
        envelopes === 4,
        `one complete baseline per phase, got ${envelopes}`,
      );
      assert(
        captured.items.find((row) => row.id === id(1))?.kind === 'tree',
        'capture promotes parent',
      );
      assert(
        deleted.undoDeleteIds[0] === id(4),
        'acknowledged delete owns Undo',
      );
      assert(
        JSON.stringify(await db.orders.get([epoch, 'root:live'])) ===
          JSON.stringify(originalRoot) &&
          !(await db.orders.get([epoch, id(1)])) &&
          (await db.orders.get([epoch, 'root:trash']))?.ids.join() ===
            [id(3), id(4)].join(),
        'only changed order groups reflect the delete',
      );
      const receipts = (await db.pending.toArray()).filter((intent) =>
        intent.expected.items.some((row) => row.id === id(4)),
      );
      assert(
        receipts.length === 2 &&
          receipts.every((intent) => intent.localApplied),
        'both commands retain their durable journal outcome',
      );
      await repo.undoDelete(captureUndoDelete(deleted));
      repo.close();
      db = new ScratchtreeDatabase({ name });
      repo = new DexieRepository(db, files);
      const restored = (await repo.loadWorkspace()).items.find(
        (row) => row.id === id(4),
      );
      assert(
        restored?.markdown === source &&
          restored.parentId === id(1) &&
          restored.deletedAt === null,
        'reopen preserves exact restored source and location',
      );
    } else if (scenario === 'indexed-capture-revalidation') {
      await capture(1, 'Existing');
      const epoch = await repo.getEpoch();
      // Leave room for the source retained by the barrier, but not a second
      // copy of that source in the saved note.
      const recoveries = Array.from({ length: 5 }, () => ({
        kind: 'source' as const,
        id: crypto.randomUUID(),
        itemId: id(1),
        markdown: '\\'.repeat(MAX_SOURCE - 1536),
        originEpoch: epoch,
        recordedAt: 0,
        reason: 'unknown' as const,
      }));
      const growth = recoveries.pop()!;
      await db.recovery.bulkAdd(recoveries);
      const insertDuringBarrier = (
        _key: unknown,
        _row: unknown,
        transaction: import('dexie').Transaction,
      ) => {
        void transaction.table('deviceRecovery').put(growth);
      };
      const source = 'retained'.repeat(1024);
      db.pending.hook('creating', insertDuringBarrier);
      let error: unknown;
      try {
        await capture(2, source);
      } catch (failure) {
        error = failure;
      } finally {
        db.pending.hook('creating').unsubscribe(insertDuringBarrier);
      }
      assert(
        error instanceof Error &&
          error.message === 'Backup exceeds the 10 MiB capacity.',
        `fresh capture exceeds capacity, got ${String(error)}`,
      );
      assert(
        (await repo.loadWorkspace()).items.length === 1,
        'fresh baseline itself is valid',
      );
      const pending = (await db.pending.toArray()).find(
        (intent) =>
          intent.command.kind === 'captureItem' &&
          intent.command.request.id === id(2),
      );
      assert(
        pending &&
          pending.command.kind === 'captureItem' &&
          pending.command.request.markdown === source &&
          !pending.localApplied,
        'the exact unsaved command survives a failed fresh check',
      );
      assert(
        !(await db.notes.get([epoch, id(2)])) &&
          !(await db.witnesses.get(pending.id)) &&
          (await db.recovery.get(growth.id)),
        'capacity rejection leaves the new recovery, with no note or witness',
      );
      await db.recovery.delete(growth.id);
      const retried = await capture(2, source);
      assert(
        retried.items.find((row) => row.id === id(2))?.markdown === source,
        'retry preserves the source and identity',
      );
      assert(
        (await db.pending.get(pending.id))?.localApplied &&
          (await db.witnesses.get(pending.id)),
        'retry settles the original journal entry and witness',
      );
    } else if (scenario === 'aggregate-capacity') {
      const epoch = await repo.getEpoch();
      const items = Array.from({ length: 20000 }, (_, n) => ({
        id: id(n + 1),
        epoch,
        kind: 'note' as const,
        markdown: '',
        done: false,
        color: null,
        createdAt: 0,
        updatedAt: 0,
        placement: {
          parentId: null,
          deletedAt: null,
          restoreParentId: null,
          restoreIndex: null,
        },
      }));
      await db.notes.bulkAdd(items);
      assert(
        (await repo.loadWorkspace()).items.length === 20000,
        'maximum persisted note count',
      );
      await rejects(() => capture(20001));
      assert(
        (await db.notes.where('epoch').equals(epoch).count()) === 20000,
        'item capacity transaction rollback',
      );
      const drafts = items.flatMap((x) => [
        { epoch, key: x.id, markdown: '', revision: 0, updatedAt: 0 },
        {
          epoch,
          key: `compose:${x.id}`,
          markdown: '',
          revision: 0,
          updatedAt: 0,
        },
      ]);
      drafts.push(
        { epoch, key: 'compose', markdown: '', revision: 0, updatedAt: 0 },
        {
          epoch,
          key: 'compose:trash',
          markdown: '',
          revision: 0,
          updatedAt: 0,
        },
      );
      await db.drafts.bulkPut(drafts);
      await db.recovery.add({
        id: crypto.randomUUID(),
        kind: 'source',
        itemId: id(20001),
        markdown: 'x'.repeat(MAX_SOURCE),
        reason: 'unknown',
        originEpoch: epoch,
        recordedAt: 0,
      });
      // Check both the draft count and the combined near-limit baseline in one read.
      assert(
        (await repo.loadWorkspace()).drafts.length === 40002,
        'maximum scoped draft set',
      );
      await rejects(
        () =>
          repo.saveItemSource(id(1), 'x'.repeat(MAX_SOURCE), {
            key: id(1),
            revision: 0,
          }),
        'Backup exceeds the 10 MiB capacity.',
      );
      assert(
        (await db.notes.get([epoch, id(1)]))?.markdown === '' &&
          (await db.pending.count()) === 0,
        'complete envelope recovery capacity rollback',
      );
    } else if (scenario === 'capacity') {
      await capture(1, 'x'.repeat(MAX_SOURCE));
      const before = await repo.loadWorkspace();
      await rejects(() =>
        repo.saveItemSource(
          id(1),
          '雪'.repeat(Math.floor(MAX_SOURCE / 3) + 1),
          { key: id(1), revision: 0 },
        ),
      );
      assert(
        (await repo.loadWorkspace()).items[0].markdown ===
          before.items[0].markdown,
        'UTF8 rollback',
      );
      await rejects(() =>
        repo.checkpointDraft('compose', 'x'.repeat(MAX_SOURCE + 1), 1),
      );
    }
    return 'ok';
  } finally {
    repo.close();
    await db.delete();
  }
}
