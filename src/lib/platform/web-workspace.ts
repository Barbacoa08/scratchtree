import { openWebEditor } from './web-editor';
import { ScratchtreeDatabase } from '../sync/database-core';
import { readActivation } from '../sync/detached';
import { DexieRepository } from '../sync/repository';
import {
  createBrowserBackupFiles,
  type BrowserBackupFiles,
} from './browser-backup-files';
import { prepareSyncNetwork } from './browser-offline';
import type { Repository } from './workspace';
import type { AuthPort, SyncPort } from '../sync/service-types';
import type { StagingBillingPort } from '../sync/staging-account';
import { syncProfile } from '../sync/sync-profile';
import type { WorkspaceController } from '../workspace/controller';

import type { DesktopUpdateAccess } from './desktop-update-policy';

export interface WebWorkspace {
  observeDesktopUpdateAccess?(
    listener: (value: DesktopUpdateAccess) => void,
  ): () => void;
  refreshDesktopUpdateAccess?(account: string): Promise<void>;
  repository: Repository;
  auth?: AuthPort;
  billing?: StagingBillingPort;
  sync?: SyncPort;
  attachController?: (controller: WorkspaceController) => void;
  backup: BrowserBackupFiles;
  // A committed replacement cannot be offered again if reopening it fails.
  onRestoreReadFailure?(listener: () => void): void;
  close(): void;
}

export async function openWebWorkspace(
  signal: AbortSignal,
): Promise<WebWorkspace | null> {
  return openWebEditor(signal, () => openProfile(signal));
}

async function openProfile(signal: AbortSignal): Promise<WebWorkspace> {
  if (
    import.meta.env.MODE === 'public-web-catalog' ||
    import.meta.env.MODE === 'public-web-sync'
  ) {
    const { openLocalCatalog } = await import('../catalog/local-editor');
    signal.throwIfAborted();
    return openLocalCatalog(signal, syncProfile);
  }
  const db = new ScratchtreeDatabase({ name: 'scratchtree-local-v8' });
  try {
    await db.open();
    const profile = syncProfile;
    if (profile) {
      const backup = createBrowserBackupFiles(db);
      try {
        const { PersistentSession } = await import('../sync/session');
        const session = await PersistentSession.open({
          ...(import.meta.env.MODE === 'public-web-staging'
            ? {
                ...profile,
                guardStagingSeed: true,
                present: (await import('../catalog/session-windows'))
                  .sessionWindows,
              }
            : profile),
          files: backup,
          signal,
          prepareTransport: () => prepareSyncNetwork(profile.policy.id),
        });
        return {
          repository: session.repository,
          auth: session.auth,
          billing: session.billing,
          sync: session.sync,
          backup,
          attachController: (controller) =>
            session.attachController(controller),
          close() {
            session.close();
            backup.dispose();
            db.close();
          },
        };
      } catch (error) {
        backup.dispose();
        throw error;
      }
    }
    const active = await readActivation(db);
    signal.throwIfAborted();
    if (active.mode !== 'local' || active.cleanupNeeded)
      throw Error(
        'This version cannot open the existing notes. Your data is still in this browser.',
      );
    const backup = createBrowserBackupFiles(db);
    const repository = new DexieRepository(db, backup, undefined, true);
    await repository.settleLocalWrites();
    signal.throwIfAborted();
    return {
      repository,
      backup,
      close() {
        repository.close();
        backup.dispose();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
