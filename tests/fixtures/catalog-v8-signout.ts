import { pilotCache } from '../../src/lib/catalog/profile-inventory';
import type { UserLogin } from 'dexie-cloud-addon';
import { check } from '../../src/lib/catalog/transfer-validation';
import { ScratchtreeDatabase } from '../../src/lib/sync/database-core';
import {
  readActivation,
  setActivation,
  type Transfer,
} from '../../src/lib/sync/detached';
import { canonicalJson, libraryIdForUser } from '../../src/lib/sync/intents';
import { DexieRepository } from '../../src/lib/sync/repository';
import { PersistentSession } from '../../src/lib/sync/session';

export async function signOutPilot(
  sourceName: string,
  subject: string,
  transfer: Transfer,
) {
  const account = await libraryIdForUser(subject);
  const databaseUrl = 'https://v8-pilot.invalid';
  const cacheName = pilotCache;
  const unexpected = async () => {
    throw Error('Unexpected external operation in the V8 sign-out fixture.');
  };
  const files = {
    chooseRead: unexpected,
    chooseWrite: unexpected,
    writeSafety: unexpected,
  };
  const idle = { subscribe: () => ({ unsubscribe() {} }) };
  let user: UserLogin = {
    userId: subject,
    isLoggedIn: true,
    claims: {},
    lastLogin: new Date(0),
  };
  let logouts = 0;
  const plain = new ScratchtreeDatabase({ name: sourceName });
  const cache = new ScratchtreeDatabase(
    { name: cacheName, databaseUrl },
    (db) => {
      Object.defineProperty(db, 'cloud', {
        value: {
          configure() {},
          options: { databaseUrl },
          currentUser: { getValue: () => user },
          events: { syncComplete: idle },
          syncState: idle,
          webSocketStatus: idle,
          sync: unexpected,
          async logout(options?: { force?: boolean }) {
            check(options?.force, 'Expected protected V8 cache logout.');
            // Mirror the SDK's nested transaction and clear the application
            // cache only when the real Session invokes public logout.
            await db.vip.transaction('rw', db.tables, async (tx) => {
              for (const table of db.tables) await tx.table(table.name).clear();
            });
            user = { ...user, userId: 'unauthorized', isLoggedIn: false };
            logouts++;
          },
        },
      });
    },
  );
  let session: PersistentSession | undefined;
  try {
    await new DexieRepository(cache, files, account).adoptTransfer(
      null,
      transfer,
      [],
    );
    await setActivation(plain, {
      version: 1,
      mode: 'attached',
      account,
      cleanupNeeded: false,
      baseline: null,
    });
    session = await PersistentSession.open({
      localName: sourceName,
      cloudName: cacheName,
      databaseUrl,
      files,
      prepareTransport: unexpected,
      fetch: unexpected,
      createDatabase(options) {
        if (options.name === sourceName && !options.databaseUrl) return plain;
        check(
          options.name === cacheName &&
            options.databaseUrl === databaseUrl &&
            !options.automaticSync,
          'Expected only the isolated V8 cache.',
        );
        return cache;
      },
    });
    await session.repository.loadWorkspace();
    check(session.auth.state.authenticated, 'Expected attached V8 session.');
    await session.auth.signOut();
    const detached = await readActivation(plain);
    check(
      session.auth.state.phase === 'signed-out' &&
        logouts === 1 &&
        detached.mode === 'detached' &&
        detached.account === account &&
        !detached.cleanupNeeded &&
        detached.baseline?.epoch === transfer.epoch,
      session.auth.state.error ?? 'V8 sign-out did not complete.',
    );
    const signedOut = new DexieRepository(plain, files);
    signedOut.bindTransferredEpoch(transfer.epoch);
    const copied = await signedOut.readTransfer();
    check(
      copied.pending.length === 0 &&
        canonicalJson(copied.backup.device) ===
          canonicalJson(transfer.backup.device),
      'V8 sign-out changed private drafts, Undo, or recovery.',
    );
  } finally {
    session?.close();
    plain.close();
    cache.close();
    // Keep the signed-out cache, as the installed Session does.
  }
}
