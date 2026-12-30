// Only the isolated benchmark build aliases the public shell's storage opener.
// Production never imports the test database or this assembly.
import { openWebEditor } from '../../../src/lib/platform/web-editor';
import { openCatalogProfile } from '../../../src/lib/catalog/workspace';
import type { WebWorkspace } from '../../../src/lib/platform/web-workspace';
import type { BrowserBackupFiles } from '../../../src/lib/platform/browser-backup-files';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { profile } from './workload';
import { CatalogWorkspaceIndex } from '../../../src/lib/catalog/workspace-index';
import { CatalogDatabase } from '../../../src/lib/catalog/database';
import type { WorkspaceController } from '../../../src/lib/workspace/controller';

if (location.hostname !== '127.0.0.1') throw Error('Loopback test only.');
const name = 'scratchtree-synthetic-catalog-' + location.search.slice(1);
export let db = new CatalogDatabase(name);
export const timings = { reserved: 0, committed: 0 };
export let index: CatalogWorkspaceIndex;
export let controller: WorkspaceController;
// The shell retries in place. Each attempt settles its own observers,
// including when a competing tab owns the editor lock.
function nextOpening() {
  const attempt = Promise.withResolvers<CatalogSession['info']>();
  // A shell Retry or parked-page resume can run without a benchmark waiter.
  void attempt.promise.catch(() => {});
  return attempt;
}
let opening = nextOpening();
export const ready = () => opening.promise;

async function unavailable(): Promise<never> {
  throw Error('Backup is unavailable in this synthetic workspace.');
}
const backup: BrowserBackupFiles = {
  subscribe(listener) {
    listener({ download: null, hasPreviousNotes: false });
    return () => {};
  },
  chooseRead: unavailable,
  chooseWrite: unavailable,
  writeSafety: unavailable,
  stageRestoreFile: unavailable,
  async preparePreviousNotesDownload() {},
  discardRestoreFile() {},
  dispose() {},
};
export async function openWebWorkspace(
  signal: AbortSignal,
  beforeRead?: () => Promise<void>,
): Promise<WebWorkspace | null> {
  const attempt = opening;
  function fail(error: unknown) {
    attempt.reject(error);
    if (opening === attempt) opening = nextOpening();
  }
  try {
    const opened = await openWebEditor(signal, async () => {
      await beforeRead?.();
      signal.throwIfAborted();
      try {
        const binding = await openCatalogProfile(
          db,
          profile,
          backup,
          signal,
          timings,
        );
        index = binding.index;
        return {
          ...binding.workspace,
          attachController(value: WorkspaceController) {
            controller = value;
            if (value.state.loaded) attempt.resolve(binding.session.info);
            else fail(Error(value.state.error || 'Workspace did not load.'));
          },
          close() {
            fail(Error('Workspace closed during startup.'));
            try {
              binding.workspace.close();
            } finally {
              db = new CatalogDatabase(name);
            }
          },
        };
      } catch (error) {
        db.close();
        db = new CatalogDatabase(name);
        throw error;
      }
    });
    if (!opened) fail(Error('Scratchtree is open in another tab.'));
    return opened;
  } catch (error) {
    fail(error);
    throw error;
  }
}
