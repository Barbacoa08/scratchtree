import { CatalogDatabase } from './database';
import type { Profile } from './database';
import { catalogFiles } from './browser-files';
import { stageLibrary, reclaimInterruptedTransfers } from './transfer';
import { resumeRetiredPrune } from './transfer-prune';
import {
  catalogIdentityName,
  isPublicationName,
} from './cloud-publication-names';
import { sweepLocalCatalog } from './retention';
import { openCatalogProfile } from './workspace';

import type { syncProfile } from '../sync/sync-profile';
// Explicit disposable builds only. Never infer permission to open a release
// profile from the presence of a sign-in or a previous database.
export async function openLocalCatalog(
  signal: AbortSignal,
  account: typeof syncProfile = null,
) {
  let saveFile;
  if (import.meta.env.MODE === 'native-catalog') {
    const { getIdentifier } = await import('@tauri-apps/api/app');
    if (
      !/^tech\.barbajoe\.scratchtree\.scale[a-f0-9]{32}$/.test(
        await getIdentifier(),
      )
    )
      throw Error('Use a disposable test app.');
    const { saveNativeCatalog } = await import('./native-export');
    saveFile = saveNativeCatalog;
  } else if (location.hostname !== '127.0.0.1')
    throw Error('This build requires a disposable loopback origin.');
  const name =
    'scratchtree-synthetic-catalog-editor' +
    (account ? '-' + account.policy.id : '');
  const issuer = account ? new URL(account.databaseUrl).hostname : undefined;
  if (
    import.meta.env.MODE === 'public-web-catalog' &&
    (!indexedDB.databases ||
      (await indexedDB.databases()).some(
        (db) =>
          db.name !== name &&
          db.name?.startsWith('scratchtree-') &&
          !(
            issuer &&
            (db.name === catalogIdentityName(issuer) ||
              isPublicationName(db.name, issuer))
          ),
      ))
  )
    throw Error('Open this test build on a separate browser origin.');
  const db = new CatalogDatabase(name);
  const profile: Profile = { kind: 'local' };
  const backup = catalogFiles(db, profile, saveFile);
  try {
    await db.open();
    signal.throwIfAborted();
    await reclaimInterruptedTransfers(db, profile);
    signal.throwIfAborted();
    if (!(await db.manifest.get('active'))) {
      signal.throwIfAborted();
      await stageLibrary(
        db,
        profile,
        {
          items: [],
          drafts: [],
          purgedIds: [],
          undoDeleteIds: [],
          recovery: [],
        },
        null,
      );
    }
    try {
      if (
        !account ||
        !(
          await db
            .table('manifest')
            .bulkGet(['catalog-session-v1', 'catalog-account-v1'])
        ).some(Boolean)
      )
        await sweepLocalCatalog(db, signal);
    } catch {
      signal.throwIfAborted();
      console.warn('Local Trash cleanup failed. It will retry on reopen.');
    }
    signal.throwIfAborted();
    const binding = await openCatalogProfile(db, profile, backup, signal);
    // A failed build is retried on demand. Opening the composer does not wait
    // for the body of every note to be indexed.
    void binding.index.build().catch(() => {});
    // Resume only after binding the editor. Aborting or closing the workspace
    // leaves the next batch for a later open.
    void resumeRetiredPrune(db, profile, signal)
      .then(async (resumed) => {
        if (resumed && !signal.aborted && db.isOpen())
          await backup.discoverPreviousNotes();
      })
      .catch(() => {
        if (!signal.aborted && db.isOpen())
          console.warn(
            'Previous notes cleanup failed. It will retry on reopen.',
          );
      });
    if (account) {
      try {
        const { attachCatalogAccount } = await import('./cloud-account');
        return await attachCatalogAccount(db, binding, account, signal);
      } catch (e) {
        binding.workspace.close();
        throw e;
      }
    }
    return binding.workspace;
  } catch (error) {
    backup.dispose();
    db.close();
    throw error;
  }
}
