import { ScratchtreeDatabase } from '../../src/lib/sync/database-core';
import { DexieRepository } from '../../src/lib/sync/repository';
import { encodeCloudBackup, type BackupV8 } from '../../src/lib/sync/backup';
import { localInputs } from '../../src/lib/sync/local-capture';
import { orderedIntents } from '../../src/lib/sync/intents';
import { readActivation } from '../../src/lib/sync/detached';
import {
  createBrowserBackupFiles,
  type BrowserBackupState,
} from '../../src/lib/platform/browser-backup-files';
import { fails } from './catalog-transfer';
import { item } from './items';

export {
  CatalogDatabase,
  CatalogSession,
  disposable,
  fails,
  openLocalCatalog,
  stageLibrary,
} from './catalog-transfer';
export { reviewV8 } from '../../src/lib/catalog/import-v8';
export { exportV8 } from '../../src/lib/catalog/export-v8';
export { MAX_ENVELOPE, MAX_SOURCE } from '../../src/lib/domain/notes';

export function capture(markdown: string) {
  return {
    id: crypto.randomUUID(),
    location: { scope: 'live' as const, itemId: null },
    markdown,
    draft: { key: 'compose', revision: 1 },
  };
}

export async function ordinary(
  name = 'scratchtree-synthetic-v8-' + crypto.randomUUID(),
) {
  const db = new ScratchtreeDatabase({ name });
  const files = createBrowserBackupFiles(db);
  let state!: BrowserBackupState;
  files.subscribe((next) => (state = next));
  const repo = new DexieRepository(db, files, undefined, true);
  const workspace = await repo.loadWorkspace();

  async function restore(text: string) {
    await files.stageRestoreFile(new File([text], 'scratchtree-backup.json'));
    const preview = await repo.previewRestore();
    if (!preview) throw Error('Missing V8 preview');
    return repo.confirmRestore(preview.token, true);
  }

  async function backup() {
    await repo.exportBackup();
    const { download, overflowRecovery } = state;
    if (download?.kind !== 'backup') throw Error('Missing V8 download');
    const file = new File(
      [await (await fetch(download.url)).blob()],
      download.filename,
    );
    return { file, overflowRecovery };
  }

  async function journal() {
    return {
      activation: await readActivation(db),
      pending: orderedIntents(await db.pending.toArray()),
      witnesses: await db.witnesses.toArray(),
      holds: await localInputs(db),
      recovery: await db.recovery.toArray(),
      devices: await db.device.toArray(),
    };
  }

  async function snapshot() {
    const workspace = await repo.loadWorkspace();
    const epoch = repo.viewEpoch;
    const records = await journal();
    const { file, overflowRecovery } = await backup();
    if (overflowRecovery) throw Error('Unexpected recovery overflow');
    const { exportedAt: _, ...selected } = await contents(file);
    return { file, state: { epoch, workspace, records, selected } };
  }

  function close() {
    files.dispose();
    repo.close();
  }
  return { db, repo, workspace, journal, backup, restore, snapshot, close };
}

// Interrupt the application transaction after the production journal and
// source recovery have committed. No synthetic pending rows or receipts.
async function interrupt(db: ScratchtreeDatabase, run: () => Promise<unknown>) {
  const abort = () => {
    throw Error('Interrupted at witness');
  };
  db.witnesses.hook('creating', abort);
  try {
    await fails(run, /Interrupted at witness/);
  } finally {
    db.witnesses.hook('creating').unsubscribe(abort);
  }
}

export async function pendingSource(extraNotes = 0) {
  const source = await ordinary();
  const { db, repo, restore } = source;
  const original = capture('Earlier saved note');
  const { id } = original;
  await repo.captureItem(original);
  const save = (markdown: string) =>
    interrupt(db, () =>
      repo.saveItemSource(id, markdown, { key: id, revision: 1 }),
    );
  await save('Earlier uncommitted edit');

  // Use the same note ID across a real replacement. An old command must
  // never become an edit to its new namesake.
  const deleted = crypto.randomUUID();
  await restore(
    encodeCloudBackup({
      library: {
        items: [
          item({ id, markdown: 'Current **saved** note 雪\r\n' }),
          item({
            id: deleted,
            markdown: 'Trash',
            deletedAt: Date.now(),
            restoreIndex: 0,
          }),
          ...Array.from({ length: extraNotes }, (_, i) =>
            item({
              id: crypto.randomUUID(),
              markdown: 'Additional ' + i,
              position: i + 1,
            }),
          ),
        ],
        groups: [
          { id: 'favorites', name: 'Favorites', itemIds: [deleted, id] },
        ],
        purgedIds: [crypto.randomUUID()],
      },
      device: { drafts: [], recovery: [], undoDeleteIds: [deleted] },
    }),
  );
  await save('Superseded uncommitted edit');
  await save('Current uncommitted edit');
  await interrupt(db, () => repo.setItemDone(id, true));
  await repo.checkpointDraft(id, 'Newer inline draft', 2);
  const hold = {
    ...capture('Held **capture** 🌳\r\n'),
    location: { scope: 'live' as const, itemId: id },
    draft: { key: 'compose:' + id, revision: 1 },
  };
  await repo.protectCapture(hold);
  await repo.checkpointDraft(hold.draft.key, 'Newer composer draft', 2);
  await repo.checkpointDraft('compose:trash', 'Trash draft', 3);
  return { source, hold, id };
}

export async function contents(file: File): Promise<BackupV8> {
  return JSON.parse(await file.text());
}
