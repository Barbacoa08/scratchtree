import { ScratchtreeDatabase } from '../sync/database-core';
import { readActivation } from '../sync/detached';
import { DexieRepository } from '../sync/repository';
import {
  createBrowserBackupFiles,
  type BrowserBackupFiles,
} from './browser-backup-files';
import { prepareSyncNetwork, verifyWebPageRelease } from './browser-offline';
import type { Repository } from './workspace';
import type { AuthPort, SyncPort } from '../sync/service-types';
import type { StagingBillingPort } from '../sync/staging-account';
import { stagingSyncConfiguration } from '../sync/staging-configuration';
import type { WorkspaceController } from '../workspace/controller';

export interface WebWorkspace {
  repository: Repository;
  auth?: AuthPort;
  billing?: StagingBillingPort;
  sync?: SyncPort;
  attachController?: (controller: WorkspaceController) => void;
  backup: BrowserBackupFiles;
  close(): void;
}

function acquireEditor(signal: AbortSignal): Promise<(() => void) | null> {
  if (!navigator.locks)
    throw Error('This browser cannot safely open the local editor.');
  return new Promise((resolve, reject) => {
    void navigator.locks
      .request('scratchtree-local-editor', { ifAvailable: true }, (lock) => {
        signal.throwIfAborted();
        if (!lock) {
          resolve(null);
          return;
        }
        return new Promise<void>((release) => resolve(release));
      })
      .catch(reject);
  });
}

export async function openWebWorkspace(
  signal: AbortSignal,
): Promise<WebWorkspace | null> {
  const release = await acquireEditor(signal);
  if (!release) return null;
  const db = new ScratchtreeDatabase({ name: 'scratchtree-local-v8' });
  try {
    await verifyWebPageRelease();
    signal.throwIfAborted();
    await db.open();
    const staging = stagingSyncConfiguration;
    if (staging) {
      const backup = createBrowserBackupFiles(db);
      try {
        const { PersistentSession } = await import('../sync/session');
        const session = await PersistentSession.open({
          ...staging,
          files: backup,
          signal,
          prepareTransport: () => prepareSyncNetwork(staging.policy.id),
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
            release();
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
        release();
      },
    };
  } catch (error) {
    db.close();
    release();
    throw error;
  }
}
