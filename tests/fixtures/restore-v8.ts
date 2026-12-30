import { ScratchtreeDatabase } from '../../src/lib/sync/database-core';
import { DexieRepository } from '../../src/lib/sync/repository';
import {
  createBrowserBackupFiles,
  type BrowserBackupState,
} from '../../src/lib/platform/browser-backup-files';

// Run in a fresh browser context with the ordinary, never-bound repository.
export async function restoreV8(text: string) {
  const name = 'scratchtree-synthetic-v8-' + crypto.randomUUID();
  const db = new ScratchtreeDatabase({ name });
  const files = createBrowserBackupFiles(db);
  let state!: BrowserBackupState;
  files.subscribe((next) => (state = next));
  const open = () => new DexieRepository(db, files, undefined, true);
  let repo = open();
  try {
    await repo.loadWorkspace();
    await files.stageRestoreFile(new File([text], 'scratchtree-backup.json'));
    const preview = await repo.previewRestore();
    if (!preview) throw Error('No V8 preview.');
    await repo.confirmRestore(preview.token, true);
    repo.close();
    await db.open();
    repo = open();
    await repo.loadWorkspace();
    await repo.exportBackup();
    if (state.download?.kind !== 'backup') throw Error('Missing V8 download.');
    return await (await fetch(state.download.url)).json();
  } finally {
    files.dispose();
    repo.close();
    await db.delete();
  }
}
