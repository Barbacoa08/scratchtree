import { TransferHold } from '../platform/transfer-hold';
import { checkEditorAdmission } from './editor-admission';
import { disposableV8, verifyTransferCompanion } from './profile-marker';
import { CatalogDatabase } from './database';
import type { Profile } from './database';
import { catalogFiles } from './browser-files';
import { stageLibrary, reclaimInterruptedTransfers } from './transfer';
import { resumeRetiredPrune } from './transfer-prune';
import {
  catalogIdentityName,
  isPublicationName,
} from './cloud-publication-names';
import { withRetention } from './retention-scheduler';
import { openCatalogProfile } from './workspace';

import type { syncProfile } from '../sync/sync-profile';
// Explicit disposable builds only. Never infer permission to open a release
// profile from the presence of a sign-in or a previous database.
export async function openLocalCatalog(
  signal: AbortSignal,
  account: typeof syncProfile = null,
  beforeSavedSession?: (() => Promise<void | AbortSignal>) | 'local-session',
) {
  const localSession = beforeSavedSession === 'local-session';
  if (localSession && (import.meta.env.MODE !== 'native-catalog' || !account))
    throw Error('Expected a native account profile.');
  let saveFile;
  if (import.meta.env.MODE === 'native-catalog') {
    const { requireNativeCatalog } = await import('./native-identity');
    await requireNativeCatalog(!!account);
    const { saveNativeCatalog } = await import('./native-export');
    saveFile = saveNativeCatalog;
  } else if (location.hostname !== '127.0.0.1')
    throw Error('This build requires a disposable loopback origin.');
  const name =
    'scratchtree-synthetic-catalog-editor' +
    (account ? '-' + (account.storageId ?? account.policy.id) : '');
  const issuer = account ? new URL(account.databaseUrl).hostname : undefined;
  const companions: string[] = [];
  // The native profile lock prevents simultaneous opens. An existing
  // detached source still needs a verified transfer before first use.
  const nativeAccount = import.meta.env.MODE === 'native-catalog' && !!account;
  if (nativeAccount || import.meta.env.MODE === 'public-web-catalog') {
    const separate = nativeAccount
      ? 'Use a separate disposable app for this test.'
      : 'Open this test build on a separate browser origin.';
    if (!indexedDB.databases) throw Error(separate);
    const names = (await indexedDB.databases()).map((db) => db.name);
    for (const other of names) {
      if (other === name || !other?.startsWith('scratchtree-')) continue;
      if (
        issuer &&
        (other === catalogIdentityName(issuer) ||
          isPublicationName(other, issuer))
      )
        continue;
      if (issuer && disposableV8(other) && !names.includes(name))
        throw new TransferHold();
      if (!issuer || !disposableV8(other)) throw Error(separate);
      companions.push(other);
    }
  }
  const db = new CatalogDatabase(name);
  const profile: Profile = { kind: 'local' };
  const backup = catalogFiles(db, profile, saveFile);
  try {
    await db.open();
    await checkEditorAdmission(db, account?.databaseUrl);
    for (const name of companions) await verifyTransferCompanion(db, name);
    signal.throwIfAborted();
    await reclaimInterruptedTransfers(db, profile);
    signal.throwIfAborted();
    if (!(await db.manifest.get('active'))) {
      if (localSession) throw Error('Missing local account library.');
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
    // Reopen this account's same local catalog without transport or a
    // signed-out cleanup sweep. Keep the attachment for the next launch.
    if (localSession) {
      if (!(await db.manifest.get('catalog-session-v1'))) {
        binding.workspace.close();
        throw Error('Missing saved session.');
      }
      return withRetention(binding.workspace, db, binding, signal);
    }
    if (account) {
      try {
        const { attachCatalogAccount } = await import('./cloud-account');
        return withRetention(
          await attachCatalogAccount(
            db,
            binding,
            account,
            signal,
            beforeSavedSession,
          ),
          db,
          binding,
          signal,
        );
      } catch (e) {
        binding.workspace.close();
        throw e;
      }
    }
    return withRetention(binding.workspace, db, binding, signal);
  } catch (error) {
    backup.dispose();
    db.close();
    throw error;
  }
}
