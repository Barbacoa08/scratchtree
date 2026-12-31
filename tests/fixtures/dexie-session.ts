import { observeMacAutomaticUpdates } from '../../src/lib/platform/desktop-update-policy';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import { sessionWindows } from '../../src/lib/catalog/session-windows';
import { PersistentSession } from '../../src/lib/sync/session';
import { ScratchtreeDatabase } from '../../src/lib/sync/database';
import { groupRowId } from '../../src/lib/sync/group-metadata';
import { encodeCloudBackup } from '../../src/lib/sync/backup';
import { resolveIntent } from '../../src/lib/sync/recovery';
import type { RemoteBuffer } from '../../src/lib/platform/workspace';
import { readJournalMetadata, digest } from '../../src/lib/sync/intents';
import type { AuthState, SyncState } from '../../src/lib/sync/service-types';
import type { UserLogin, DXCUserInteraction } from 'dexie-cloud-addon';
const assert = (x: unknown, m: string) => {
  if (!x) throw Error(m);
};
function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}
export async function run(which: string) {
  const projected = which.startsWith('window-');
  if (projected) which = which.slice('window-'.length);
  const name = 'task4-' + crypto.randomUUID(),
    localName = name + '-plain',
    cloudName = name + '-cloud';
  const id = crypto.randomUUID(),
    other = crypto.randomUUID();
  let recovering = false;
  const recoveryUser = {
    isLoggedIn: false,
    claims: {},
    lastLogin: new Date(),
    userId: 'synthetic',
  };
  let constructs = 0,
    fetches = 0,
    logouts = 0,
    hang = false,
    withheldResponse = false,
    holding = false,
    who = 'synthetic',
    failBarrier = false,
    pulls = 0,
    failAuto = false;
  let beforeSafety: (() => Promise<void>) | undefined;
  let failSafety = false;
  let safety = '';
  let released!: () => void,
    started!: () => void,
    hook: Promise<void> | undefined;
  let prompt: ((p: DXCUserInteraction) => void) | undefined;
  const user: UserLogin = {
    isLoggedIn: false,
    claims: {},
    lastLogin: new Date(),
    userId: 'synthetic',
  };
  const staleRetry = which.startsWith('queued-retry-');
  const stagingRestart = which === 'staging-setup-restart';
  const stagingOffline = which === 'staging-offline-startup';
  const stagingExpiryFault = which === 'staging-expiry-rebind';
  const firstPayment = which.startsWith('first-payment-');
  const continuity =
    which === 'first-payment-continuity' ||
    which === 'first-payment-limit' ||
    which === 'first-payment-interrupted' ||
    which === 'first-payment-preflight';
  let missedPreflight = false;
  const stagingEarly = which === 'staging-early-payment' || firstPayment;
  const end = Date.now() + 86400000;
  const pollStarted = latch();
  const allowPoll = latch();
  const reopenFailed = latch();
  let afterDeadline = 0;
  const deadlineCheck = latch();
  let scheduled = false;
  const foreground = which.startsWith('foreground-');
  let deliver: (() => Promise<void>) | undefined;
  const largeSeed = which === 'large-seed' || which === 'large-seed-empty';
  const staging =
    largeSeed ||
    foreground ||
    stagingEarly ||
    which === 'staging-access' ||
    stagingRestart ||
    stagingExpiryFault ||
    stagingOffline;
  let entitled = !stagingRestart;
  let offline = false;
  let confirmationError: (() => Promise<Response>) | undefined;
  let notifyUser: () => void;
  const firstOfflineStatus = latch();
  let billingState: 'trial' | 'paid' | 'grace' | 'lifetime' = 'trial';
  let failPausedOpen = false;
  const pausedOpenAttempt = latch();
  let automaticCache: ScratchtreeDatabase | undefined;
  let restarts = 0;
  let verified = false;
  let firstLibraryVisible = !staging || stagingRestart;
  let firstLibraryMissing = false;
  const syncCompletions = new Set<() => void>();
  const transportModes: boolean[] = [];
  let serveConfirmation = staging,
    fullReads = 0;
  let atLogout:
    { constructs: number; pulls: number; fetches: number } | undefined;
  let blockConfirmation: (() => Promise<void>) | undefined;
  let controlled: ScratchtreeDatabase | undefined;
  let onReopen:
    | ((previous: ScratchtreeDatabase, next: ScratchtreeDatabase) => void)
    | undefined;
  const adoptionGate = latch();
  let ready: () => void = () => {};
  const files = {
    chooseRead: async () => null,
    chooseWrite: async () => null,
    writeSafety: async (text: string) => {
      if (failSafety) throw Error('Synthetic safety backup failure');
      await beforeSafety?.();
      safety = text;
    },
  };
  const local = new ScratchtreeDatabase({ name: localName }),
    remote = new ScratchtreeDatabase({ name: cloudName });
  let exported = '',
    input: string | null = null;
  let interruptActivation = false;
  let failCopyArchive = false;
  let cancelCopyExport = false;
  const factory = (opts: {
    name: string;
    databaseUrl?: string;
    automaticSync?: boolean;
    cacheOnly?: boolean;
  }) => {
    const db = new ScratchtreeDatabase({ name: opts.name });
    if (opts.name === cloudName || opts.name === cloudName + '-recovery') {
      const profileUser = opts.name === cloudName ? user : recoveryUser;
      constructs++;
      transportModes.push(!!opts.automaticSync);
      if (opts.automaticSync) automaticCache = db;
      if (failPausedOpen && !opts.automaticSync) {
        pausedOpenAttempt.release();
        throw Error('Synthetic paused cache could not open.');
      }
      if (
        which === 'pending-adoption-signout' &&
        !opts.automaticSync &&
        profileUser.isLoggedIn
      ) {
        withheldResponse = true;
        db.on('ready', () => adoptionGate.wait);
      }
      if (failAuto && opts.automaticSync) {
        reopenFailed.release();
        throw Error('Synthetic transport reopen failure');
      }
      if (!opts.automaticSync) controlled = db;
      else if (controlled) onReopen?.(controlled, db);
      const authListeners = new Set<(user: UserLogin) => void>();
      if (opts.automaticSync)
        notifyUser = () => {
          for (const listener of authListeners) listener(profileUser);
        };
      const api = {
        currentUser: {
          getValue: () => profileUser,
          subscribe(listener: (user: UserLogin) => void) {
            authListeners.add(listener);
            listener(profileUser);
            return { unsubscribe: () => authListeners.delete(listener) };
          },
        },
        userInteraction: {
          subscribe: (fn: typeof prompt) => {
            prompt = fn;
            return { unsubscribe() {} };
          },
        },
        login: async () => {
          await new Promise<void>((resolve) => {
            ready = resolve;
            prompt!({
              type: 'otp',
              title: 'Code',
              fields: { otp: { type: 'text', label: 'OTP' } },
              alerts: [
                {
                  messageCode: 'OTP_SENT',
                  message: 'OTP sent',
                  type: 'info',
                  messageParams: {},
                },
              ],
              submitLabel: 'Submit',
              cancelLabel: 'Cancel',
              onSubmit: () => {
                profileUser.isLoggedIn = true;
                profileUser.userId = who;
                ready();
              },
              onCancel: () => {
                ready();
              },
            });
          });
        },
        logout: async () => {
          logouts++;
          atLogout = { constructs, pulls, fetches };
          if (holding) {
            started();
            await hook;
          }
          if (hang) await new Promise(() => {});
          profileUser.isLoggedIn = false;
          for (const t of db.tables) await t.clear();
          for (const listener of authListeners) listener(profileUser);
        },
        sync: async ({ purpose }: { purpose: string }) => {
          pulls++;
          if (purpose === 'pull') await deliver?.();
        },
        options: {
          databaseUrl: opts.cacheOnly ? '' : 'https://example.invalid',
        },
      };
      if (staleRetry || serveConfirmation) {
        const idle = { subscribe: () => ({ unsubscribe() {} }) };
        Object.assign(api, {
          events: {
            syncComplete: staging
              ? {
                  subscribe(onSyncComplete: () => void) {
                    syncCompletions.add(onSyncComplete);
                    return {
                      unsubscribe: () => syncCompletions.delete(onSyncComplete),
                    };
                  },
                }
              : idle,
          },
          syncState: idle,
          webSocketStatus: idle,
        });
        Object.defineProperty(db, 'cloudEnabled', { value: true });
        Object.assign(profileUser, {
          accessToken: 'synthetic-token',
          accessTokenExpiration: new Date(
            Date.now() + (firstPayment || foreground ? 2 * 86400000 : 60000),
          ),
        });
      }
      Object.defineProperty(db, 'cloud', { value: api });
    } else {
      if (recovering && which === 'local-recovery-preference-failure')
        db.device.hook('creating', (_key, row) => {
          if (row.key === 'startup-local-recovery')
            throw Error('Synthetic recovery preference failure');
        });
      db.device.hook('updating', (changes, key) => {
        // Fail after the archive insert and release of the reviewed input.
        if (failCopyArchive && key === 'draft-recovery:retired-local-source')
          throw Error('Synthetic archive quota failure');
        if (interruptActivation && JSON.stringify(changes).includes('attached'))
          throw Error('Simulated interrupted activation');

        if (failBarrier && JSON.stringify(changes).includes('detached'))
          throw Error('Simulated disk full');
      });
    }
    return db;
  };
  const open = () =>
    PersistentSession.open({
      ...(projected && { present: sessionWindows, guardStagingSeed: true }),
      localName,
      cloudName,
      ...{ useLocalRecovery: recovering },
      files: {
        ...files,
        chooseRead: async () => input,
        chooseRecoveryWrite: async (chunks) => {
          exported = '';
          for await (const chunk of chunks) exported += chunk;
          if (cancelCopyExport) return null;
          return 'saved';
        },
        chooseWrite: async (text) => {
          exported = text;
          return 'saved';
        },
      },
      databaseUrl: 'https://example.invalid',
      ...(staging
        ? { accountUrl: 'https://account.example.invalid', register: true }
        : { accountCheckUrl: 'https://example.invalid/account' }),
      createDatabase: factory,
      fetch: async (url, init) => {
        fetches++;
        if (String(url).startsWith('https://account.example.invalid/')) {
          const path = new URL(String(url)).pathname;
          assert(
            new Headers(init?.headers).get('Authorization') ===
              'Bearer synthetic-token',
            'billing remains bound to the verified account',
          );
          if (offline && path === '/api/account/status') {
            firstOfflineStatus.release();
            return new Response(null, { status: 503 });
          }
          if (path === '/api/account/checkout') {
            if (stagingEarly) {
              const quote = JSON.parse(String(init?.body));
              assert(
                quote.mode === 'deferred' &&
                  quote.firstChargeAt === new Date(end).toISOString() &&
                  quote.dueTodayCents === 0 &&
                  !scheduled,
                'the session sends the exact original deadline once',
              );
              scheduled = true;
            }
            return Response.json({
              url: 'https://account.example.invalid/payments/#synthetic',
            });
          }
          if (path === '/api/account/manage')
            return Response.json({
              url: 'https://sandbox-customer-portal.paddle.com/session/synthetic',
            });
          if (path === '/api/account/setup') {
            restarts++;
            entitled = true;
          }
          if (path === '/api/account/ready') {
            const { libraryId, epoch } = JSON.parse(String(init?.body));
            const pointer = await remote.libraries.get(libraryId);
            assert(
              !!pointer && pointer.epoch === epoch && fullReads > 0,
              'trial readiness follows an exact verified server view',
            );
            verified = true;
          }
          const now = Date.now();
          if (
            which === 'first-payment-preflight' &&
            scheduled &&
            now >= end - 60000 &&
            now < end &&
            !missedPreflight
          ) {
            missedPreflight = true;
            return new Response(null, { status: 503 });
          }
          const due = firstPayment && scheduled && now >= end;
          if (due) {
            afterDeadline++;
            deadlineCheck.release();
            if (which === 'first-payment-manage' && afterDeadline === 2) {
              pollStarted.release();
              await allowPoll.wait;
            }
            if (which === 'first-payment-offline' && afterDeadline === 1)
              return new Response(null, { status: 503 });
          }
          return Response.json({
            subject: who,
            email: 'dev@example.invalid',
            state: entitled ? (verified ? billingState : 'setup') : 'expired',
            canSync: entitled,
            accessUntil:
              entitled && verified && billingState === 'lifetime'
                ? null
                : new Date(
                    now +
                      (entitled
                        ? stagingExpiryFault && verified
                          ? 1500
                          : 60000
                        : -60000),
                  ).toISOString(),
            // The idle jump must leave this same trial and transport active.
            ...(foreground &&
              verified && { accessUntil: new Date(end).toISOString() }),
            ...(stagingEarly &&
              verified &&
              billingState === 'trial' && {
                trialTerm: '14-days',
                trialEndsAt: new Date(end).toISOString(),
                accessUntil: new Date(end).toISOString(),
                canSubscribeEarly: !scheduled,
                ...(scheduled && {
                  earlyId: '00000000-0000-4000-8000-000000000001',
                  earlyStatus:
                    due && which === 'first-payment-declined'
                      ? afterDeadline === 1
                        ? 'failed'
                        : 'unknown'
                      : 'scheduled',
                  canManage: due,
                  ...(due && { state: 'checking-renewal', canSync: false }),
                  ...(continuity &&
                    now >= end - 1800000 &&
                    now < end + 600000 && {
                      canSync: true,
                      firstPaymentSyncUntil: new Date(
                        end + 600000,
                      ).toISOString(),
                      ...(due && {
                        accessUntil: new Date(end + 600000).toISOString(),
                        earlyStatus: 'collecting',
                      }),
                    }),
                  ...(which === 'first-payment-interrupted' &&
                    afterDeadline > 1 && {
                      firstPaymentSyncUntil: undefined,
                      earlyStatus: 'failed',
                      canSync: false,
                    }),
                  offer: 'standard-monthly',
                  firstChargeAt: new Date(end).toISOString(),
                }),
              }),
            retainUntil: null,
            automaticUpdates:
              entitled &&
              verified &&
              ['paid', 'lifetime'].includes(billingState),
            canCheckout: verified && !entitled,
            canResumeSetup: stagingRestart && restarts === 0,
            setupEndsAt: new Date(
              now + (entitled ? 60000 : -60000),
            ).toISOString(),
            serverTime: new Date(now).toISOString(),
            version: entitled ? 2 : 3,
          });
        }
        if (serveConfirmation) {
          if (confirmationError) return confirmationError();
          const path = new URL(String(url)).pathname.split('/');
          // The synthetic account uses its shared tables as the server.
          // Single-row confirmation reads must return the requested row.
          if (
            staging &&
            path[3] &&
            ['notes', 'purges', 'witnesses', 'orders'].includes(path[2])
          ) {
            const key = decodeURIComponent(path[3]);
            const row = await remote
              .table(path[2])
              .get(path[2] === 'witnesses' ? key : JSON.parse(key));
            return row
              ? Response.json(row)
              : new Response(null, { status: 404 });
          }
          switch (path[2]) {
            case 'libraries': {
              if (!firstLibraryVisible) {
                firstLibraryMissing = true;
                return new Response(null, { status: 404 });
              }
              const row = await remote.libraries.get(
                decodeURIComponent(path[3]),
              );
              return row
                ? Response.json(row)
                : new Response(null, { status: 404 });
            }
            case 'notes':
              fullReads++;
              return Response.json(await remote.notes.toArray());
            case 'orders':
              return Response.json(await remote.orders.toArray());
            case 'purges':
              return Response.json(await remote.purges.toArray());
          }
        }
        if (String(url).includes('/my/')) {
          const wait = blockConfirmation;
          blockConfirmation = undefined;
          if (wait) await wait();
          return new Response(null, { status: 404 });
        }
        return Response.json({ exists: true });
      },
      // Use the app deadline for normal setup. Accelerate only deliberate
      // stalls in logout, cache readiness, or credential renewal.
      get timeoutMs() {
        return hang || withheldResponse ? 300 : undefined;
      },
    });
  let s = await open(),
    state!: AuthState;
  const observe = () =>
    s.auth.subscribe((x) => {
      state = x;
    });
  observe();
  const load = () => s.repository.loadWorkspace();
  function syncStatus() {
    let result!: SyncState;
    s.sync.subscribe((value) => (result = value))();
    return result;
  }
  async function refuses(action: Promise<unknown>, message: string) {
    await action.then(
      () => {
        throw Error(message);
      },
      () => {},
    );
  }
  const capture = (note: string, key = id) =>
    s.repository.captureItem({
      id: key,
      markdown: note,
      draft: { key: 'compose', revision: 0 },
      location: { scope: 'live', itemId: null },
    });
  const sign = async () => {
    s.auth.showSignIn();
    await s.auth.submitEmail('dev@example.invalid');
    await s.auth.submitCode('1234');
  };
  const edit = (note: string) =>
    s.repository.saveItemSource(id, note, { key: id, revision: 0 });
  const libraryId = await digest(['scratchtree-library', who]);
  const seedRemote = async (text: string, epoch: string, noteId = id) => {
    await remote.libraries.put({ id: libraryId, epoch });
    await remote.notes.put({
      id: noteId,
      epoch,
      markdown: text,
      kind: 'note',
      color: null,
      done: false,
      createdAt: 1,
      updatedAt: 2,
      placement: {
        parentId: null,
        deletedAt: null,
        restoreParentId: null,
        restoreIndex: null,
      },
    });
  };
  try {
    await load();
    if (which.startsWith('first-seed-')) {
      const purged = which === 'first-seed-purged';
      const original = 'Local first upload';
      const incoming = 'Winning first upload';
      const winner = crypto.randomUUID();
      await capture(original);
      const unsent = 'Unsaved draft on the old note';
      if (purged) await s.repository.checkpointDraft(id, unsent, 2);
      const first = (await local.libraries.get('local'))!.epoch;
      let delivered = false;
      onReopen = (_old, next) => {
        onReopen = undefined;
        next.on('ready', async () => {
          // A competing first add can roll back the entire shared transaction
          // during the first sync. Device tables still hold the losing view.
          await remote.transaction(
            'rw',
            [remote.libraries, remote.notes, remote.orders, remote.purges],
            async () => {
              assert(
                (await remote.libraries.get(libraryId))?.epoch === first &&
                  (await remote.notes.get([first, id]))?.markdown === original,
                'expected the original first upload before the competing push',
              );
              await remote.notes.delete([first, id]);
              await remote.orders.delete([first, 'root:live']);
              if (purged) {
                const fact = {
                  owner: who,
                  realmId: who,
                  id,
                  epoch: first,
                  purgedAt: Date.now(),
                };
                await remote.purges.put(fact);
              }
              await seedRemote(incoming, winner, other);
              delivered = true;
            },
          );
        });
      };
      const check = async () => {
        await s.repository.exportBackup();
        const { library, device } = JSON.parse(exported);
        assert(
          library.items.length === 1 &&
            library.items[0].id === other &&
            library.items[0].markdown === incoming,
          'losing first upload must never replace or merge into the winning library',
        );
        const copies = device.recovery.filter(
          (r: { originEpoch: string }) => r.originEpoch === first,
        );
        assert(
          purged
            ? copies.length === 1 &&
                copies[0].kind === 'draft' &&
                copies[0].reason === 'purged' &&
                copies[0].draftKey === id &&
                copies[0].markdown === unsent
            : copies.length === 1 &&
                copies[0].kind === 'library' &&
                copies[0].reason === 'replaced' &&
                copies[0].snapshot.items.length === 1 &&
                copies[0].snapshot.items[0].id === id &&
                copies[0].snapshot.items[0].markdown === original,
          purged
            ? 'a permanent deletion must preserve just the unsent draft'
            : 'missing exact local recovery for the rejected first upload',
        );
      };
      const editor = new WorkspaceController(s.repository);
      s.attachController(editor);
      try {
        await editor.start();
        await sign();
        assert(
          delivered && state.phase === 'signed-in',
          'first sync did not complete',
        );
        await editor.refreshFromRepository();
        await check();
        await s.auth.signOut();
        assert(
          logouts === 1,
          'expected a successful detach after the first upload race',
        );
      } finally {
        editor.dispose();
      }
      s.close();
      s = await open();
      observe();
      await load();
      await check();
      return 'ok';
    }
    if (which.startsWith('unpublished-')) {
      const original = 'Original local source';
      const incoming = 'Only copy from peer';
      const epoch = crypto.randomUUID();
      await capture(original);
      const localEpoch = (await local.libraries.get('local'))!.epoch;
      deliver = async () => {
        deliver = undefined;
        await seedRemote(incoming, epoch, other);
        await remote.libraries.delete(libraryId);
        const row = (await remote.notes.get([epoch, other]))!;
        const tagged = { ...row, owner: who, realmId: who };
        await remote.notes.put(tagged);
      };
      await sign();
      assert(
        state.phase === 'syncing' &&
          !!state.error &&
          !state.join &&
          !automaticCache,
        'a partial remote library must not start a new first upload',
      );
      await s.auth.retrySync();
      await s.repository.exportBackup();
      const current = JSON.parse(exported).library.items;
      assert(
        current.length === 1 &&
          current[0].markdown === original &&
          current[0].id === id &&
          (await local.libraries.get('local'))?.epoch === localEpoch &&
          !(await remote.libraries.count()) &&
          (await remote.notes.count()) === 1 &&
          (await remote.notes.get([epoch, other]))?.markdown === incoming &&
          !automaticCache &&
          !logouts,
        'retry changed the active local library or the unpublished rows',
      );
      if (which === 'unpublished-retry') {
        await remote.libraries.add({ id: libraryId, epoch });
        await s.auth.retrySync();
        assert(
          state.join?.cloudNotes === 1 &&
            state.join.localNotes === 1 &&
            !automaticCache,
          'completed pull requires merge consent before activation',
        );
        await s.auth.mergeNotes();
        assert(
          state.phase === 'signed-in' &&
            JSON.parse(safety).library.items[0].markdown === original &&
            (await remote.libraries.get(libraryId))?.epoch === epoch &&
            (await remote.notes.get([epoch, id]))?.markdown === original &&
            (await remote.notes.get([epoch, other]))?.markdown === incoming,
          'merge must retain both copies and preserve the published epoch',
        );
      } else {
        await s.auth.signOut();
        assert(
          !logouts &&
            syncStatus().copyConflict &&
            (await remote.notes.get([epoch, other]))?.markdown === incoming,
          'cancel discarded unpublished work',
        );
        const review = (await s.sync.prepareCopyRecovery!(false))!;
        assert(
          JSON.parse(exported).current.notes[0].markdown === incoming,
          'unpublished row missing from reviewed export',
        );
        await review.archive();
        s.close();
        const earlier = constructs;
        s = await open();
        observe();
        await load();
        await s.repository.exportBackup();
        assert(
          earlier === constructs &&
            JSON.parse(exported).library.items[0].markdown === original,
          'cancelled rejoin changed local notes or opened transport',
        );
        await sign();
        await s.sync.exportCopyArchives!(false);
        assert(
          logouts === 1 &&
            JSON.parse(exported).copies[0].current.notes[0].markdown ===
              incoming,
          'reviewed rows missing after retry',
        );
      }
      return 'ok';
    }
    if (largeSeed) {
      const items = Array.from({ length: 512 }, (_, position) => ({
        id: position === 0 ? id : crypto.randomUUID(),
        kind: 'note' as const,
        parentId: null,
        position,
        markdown: ('Synthetic ' + position + ' ').padEnd(20180, 'x'),
        done: false,
        color: null,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        deletedAt: null,
        restoreParentId: null,
        restoreIndex: null,
      }));
      const library = { items, purgedIds: [] };
      input = encodeCloudBackup({
        library,
        device: { drafts: [], recovery: [], undoDeleteIds: [] },
      });
      assert(
        new TextEncoder().encode(input).length === 10456635,
        'pinned near-limit V8',
      );
      const preview = await s.repository.previewRestore();
      await s.repository.confirmRestore(preview!.token, true);
      const exportedLibrary = () => {
        const result = JSON.parse(exported).library as typeof library;
        result.items.sort((a, b) => a.position - b.position);
        return result;
      };
      const original = (await local.libraries.get('local'))!.epoch;
      const empty = which === 'large-seed-empty' ? crypto.randomUUID() : null;
      // Simulate the remote pointer arriving with the authenticated pull.
      // An existing unbound cache is a different recovery scenario.
      if (empty) {
        firstLibraryVisible = true;
        deliver = async () => {
          if (!(await remote.libraries.get(libraryId)))
            await remote.libraries.add({ id: libraryId, epoch: empty });
        };
      }
      const unchanged = async () => {
        assert(
          state.phase === 'syncing' &&
            state.error?.includes('first upload') &&
            state.canCancel,
          'expected a specific first upload refusal, got ' +
            state.phase +
            ' ' +
            state.error,
        );
        assert(
          !verified &&
            !automaticCache &&
            !(await remote.notes.count()) &&
            !(await remote.orders.count()) &&
            ((await remote.libraries.get(libraryId))?.epoch ?? null) === empty,
          'no partial seed or automatic transport',
        );
        assert(
          (await local.libraries.get('local'))?.epoch === original,
          'retain local epoch',
        );
        await s.repository.exportBackup();
        assert(
          (await digest(exportedLibrary())) === (await digest(library)),
          'preserve every source and order',
        );
      };
      await sign();
      await unchanged();
      await s.auth.retrySync();
      await unchanged();
      await s.auth.signOut();
      assert(
        !state.authenticated && logouts === 1,
        'public logout after refusal',
      );
      s.close();
      const opened = constructs;
      s = await open();
      observe();
      await load();
      await s.repository.exportBackup();
      assert(
        constructs === opened &&
          (await digest(exportedLibrary())) === (await digest(library)),
        'signed-out local restart and export',
      );
      await edit('Still editable');
      await s.repository.exportBackup();
      library.items[0].markdown = 'Still editable';
      const saved = exportedLibrary();
      library.items[0].updatedAt = saved.items.find(
        (x) => x.id === id,
      )!.updatedAt;
      assert(
        (await digest(saved)) === (await digest(library)),
        'exactly one local source changed',
      );
      await sign();
      assert(
        state.phase === 'signed-in' && (await remote.notes.count()) === 512,
        'a smaller first upload can proceed',
      );
      return 'ok';
    }
    if (stagingRestart) {
      const authorBefore = 'Keep **exact local input**  \r\n';
      await capture(authorBefore);
      await sign();
      assert(
        state.authenticated && state.phase === 'syncing',
        'verified identity is usable while setup is paused',
      );
      assert(
        transportModes.at(-1) === false,
        'elapsed setup has no automatic transport',
      );
      await s.billing!.refresh();
      assert(
        restarts === 0 && !verified,
        'passive status does not restart setup or start trial',
      );
      await s.billing!.resumeSetup();
      assert(
        restarts === 1 && state.phase === 'signed-in',
        'one explicit restart continues the same verified sign-in',
      );
      assert(
        (await load()).items[0].markdown === authorBefore,
        'the resumed setup keeps the current exact local source',
      );
      return 'ok';
    }
    if (staging) {
      assert(
        constructs === 0 && fetches === 0,
        'local use has no account or sync traffic',
      );
      const editor = new WorkspaceController(s.repository);
      await editor.start();
      s.attachController(editor);
      const waitingForFirstPush = latch();
      const confirmed = latch();
      const stop = s.sync.subscribe((sync) => {
        if (firstLibraryMissing && sync.state === 'needs-sync')
          waitingForFirstPush.release();
        if (sync.state === 'up-to-date') confirmed.release();
      });
      await sign();
      assert(state.phase === 'signed-in', 'verified and entitled sign in');
      await waitingForFirstPush.wait;
      assert(!verified, 'a missing remote pointer cannot start a trial');
      firstLibraryVisible = true;
      for (const completion of syncCompletions) completion();
      await Promise.race([
        confirmed.wait,
        new Promise((_, reject) =>
          setTimeout(
            () =>
              reject(
                Error('The empty verified library did not start its trial.'),
              ),
            2500,
          ),
        ),
      ]);
      stop();
      assert(verified, 'a ready status is required before saying Up to date');
      if (foreground) {
        // Up to date is published before the startup confirmation queue drains.
        // Keep the synthetic idle clock from interrupting that unrelated work.
        const settle = async () => {
          const pollDeadline = performance.now() + 2500;
          for (;;) {
            await s['lifecycle'](async () => {});
            const engine = s['engine'];
            if (!engine['scheduled'] && !engine['active'] && !engine['rerun'])
              return;
            if (performance.now() >= pollDeadline)
              throw Error('Confirmation did not settle.');
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        await settle();
        const status = () => s['engine']['state'];
        assert(
          status().state === 'up-to-date',
          'the idle scenario begins with confirmed shared notes',
        );
        const advance = (
          window as Window & {
            advanceClock?(ms: number): Promise<void>;
          }
        ).advanceClock;
        if (which.startsWith('foreground-renew')) {
          let focused = false;
          Object.defineProperty(document, 'hasFocus', {
            configurable: true,
            value: () => focused,
          });
          const changeFocus = (next: boolean) => {
            focused = next;
            window.dispatchEvent(new Event(next ? 'focus' : 'blur'));
          };
          try {
            const warning = which === 'foreground-renew-warning';
            if (warning) {
              confirmationError = async () =>
                new Response(null, { status: 503 });
              for (const completion of syncCompletions) completion();
              await settle();
              assert(
                status().issue === 'syncUnavailable',
                'a genuine service error is visible',
              );
              confirmationError = undefined;
            }
            changeFocus(false);
            const collections = fullReads;
            const last = status().lastConfirmed,
              reads = fetches,
              initialPulls = pulls;
            const seen: SyncState[] = [];
            const stop = s.sync.subscribe((value) => seen.push(value));
            const expiredGrant = which === 'foreground-renew-expired-grant';
            Object.assign(user, {
              accessTokenExpiration: new Date(Date.now() - 1),
              refreshToken: 'synthetic-refresh',
              refreshTokenExpiration: new Date(
                Date.now() + (expiredGrant ? -1 : 60000),
              ),
              nonExportablePrivateKey: { extractable: false },
            });
            const replaced = which === 'foreground-renew-replaced';
            const inflight = replaced || which === 'foreground-renew-inflight';
            const unauthorized = which === 'foreground-renew-unauthorized';
            if (inflight || unauthorized) {
              user.accessTokenExpiration = new Date(Date.now() + 1000);
              confirmationError = async () => {
                if (inflight) {
                  if (!advance) throw Error('Missing foreground test clock.');
                  await advance(1001);
                }
                if (replaced) {
                  user.accessToken = 'replacement';
                  user.accessTokenExpiration = new Date(Date.now() + 60000);
                  notifyUser();
                  confirmationError = undefined;
                }
                return new Response(null, { status: 401 });
              };
            }
            const race = which === 'foreground-renew-race';
            const reblur = which === 'foreground-renew-reblur';
            const reject = reblur || which === 'foreground-renew-rejected';
            const stale = which === 'foreground-renew-stale';
            withheldResponse = stale;
            const lateOffline = which === 'foreground-renew-late-offline';
            const reconnected = which === 'foreground-renew-reconnected';
            const interrupted =
              lateOffline ||
              reconnected ||
              which === 'foreground-renew-interrupted';
            const disconnect = () => {
              Object.defineProperty(navigator, 'onLine', {
                configurable: true,
                value: false,
              });
              if (!lateOffline) window.dispatchEvent(new Event('offline'));
            };
            deliver = async () => {
              if (interrupted && pulls === initialPulls + 1) {
                disconnect();
                if (reconnected) {
                  Reflect.deleteProperty(navigator, 'onLine');
                  window.dispatchEvent(new Event('online'));
                }
                throw Error('Offline during renewal');
              }
              if (reblur) changeFocus(false);
              if (reject) {
                // The SDK can report sync activity while the pull still owns the queue.
                for (const completion of syncCompletions) completion();
                throw Error('Synthetic renewal rejected');
              }
              const renew = () => {
                user.accessTokenExpiration = new Date(Date.now() + 60000);
                notifyUser();
              };
              if (which === 'foreground-renew-delayed') setTimeout(renew, 80);
              else if (!stale) renew();
            };
            for (const completion of syncCompletions) completion();
            if (!race) {
              await settle();
              confirmationError = undefined;
              if (replaced) {
                assert(
                  status().state === 'up-to-date' &&
                    fullReads > collections &&
                    !seen.some((x) => x.state === 'needs-sync'),
                  'a stale rejection rechecks the renewed login without a warning',
                );
                stop();
                return 'ok';
              }
              if (unauthorized) {
                assert(
                  status().state === 'needs-sync' &&
                    status().issue === 'syncSignIn',
                  'a rejected unexpired token stays actionable',
                );
                stop();
                return 'ok';
              }
              assert(
                fetches === reads + Number(inflight) &&
                  pulls === initialPulls &&
                  status().lastConfirmed === last,
                'no expired credential sent or new confirmation claimed',
              );
              if (warning) {
                assert(
                  status().issue === 'syncUnavailable',
                  'renewable expiry preserves an existing service warning',
                );
                stop();
                return 'ok';
              }
              if (expiredGrant) {
                assert(
                  status().state === 'needs-sync' &&
                    status().issue === 'syncSignIn',
                  'expired refresh credentials require sign-in immediately',
                );
                stop();
                return 'ok';
              }
              assert(
                status().state === 'syncing' &&
                  status().quiet &&
                  !seen.some((x) => x.state === 'needs-sync'),
                'renewable background expiry stays quiet',
              );
            }
            const disconnected = which === 'foreground-renew-offline';
            if (disconnected) disconnect();
            changeFocus(true);
            await settle();
            if (disconnected || (interrupted && !reconnected)) {
              assert(
                pulls === initialPulls + Number(interrupted) &&
                  status().state === 'offline',
                'offline return waits for connectivity',
              );
              if (lateOffline) window.dispatchEvent(new Event('offline'));
              Reflect.deleteProperty(navigator, 'onLine');
              window.dispatchEvent(new Event('online'));
              await settle();
            }
            assert(
              pulls === initialPulls + 1 + Number(interrupted),
              'one return pull attempts renewal per connected return',
            );
            if (reject || stale) {
              assert(
                status().state === 'needs-sync' &&
                  !status().quiet &&
                  status().issue === 'syncSignIn' &&
                  status().detail ===
                    'Retry sync. If it still fails, sign out and sign back in.' &&
                  status().lastConfirmed === last &&
                  fetches === reads,
                'failed renewal surfaces a sign-in warning without confirming',
              );
              assert(
                seen.filter((x) => x.issue === 'syncSignIn').length === 1,
                'one failed pull yields one sign-in warning',
              );
            } else {
              assert(
                status().state === 'up-to-date' &&
                  fetches > reads &&
                  !seen.some((x) => x.state === 'needs-sync'),
                'renewal confirms without flashing a sign-in warning',
              );
              assert(
                fullReads > collections,
                'renewal requires a fresh shared view, even within the same epoch',
              );
            }
            stop();
            return 'ok';
          } finally {
            Reflect.deleteProperty(document, 'hasFocus');
            Reflect.deleteProperty(navigator, 'onLine');
          }
        }
        const before = pulls;
        if (!advance) throw Error('Missing foreground test clock.');
        await advance(181000);
        assert(pulls === before, 'no periodic pull during inactivity');
        const epoch = s.repository.viewEpoch;
        if (!epoch) throw Error('Missing foreground library.');
        const received = latch();
        deliver = async () => {
          await seedRemote('From another device', epoch);
          received.release();
        };
        const focus = () => window.dispatchEvent(new Event('focus'));
        const visible = () =>
          document.dispatchEvent(new Event('visibilitychange'));
        Object.defineProperty(document, 'hasFocus', {
          configurable: true,
          value: () => false,
        });
        visible();
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert(pulls === before, 'unfocused visibility does not pull');
        Reflect.deleteProperty(document, 'hasFocus');
        const blur = () => window.dispatchEvent(new Event('blur'));
        if (which === 'foreground-away') {
          const reads = fetches;
          focus();
          blur();
          Object.defineProperty(document, 'hasFocus', {
            configurable: true,
            value: () => false,
          });
          await new Promise((resolve) => setTimeout(resolve, 100));
          assert(
            pulls === before && fetches === reads,
            'a queued return cancelled by blur starts no network requests',
          );
          Reflect.deleteProperty(document, 'hasFocus');
          return 'ok';
        }
        if (which === 'foreground-overlap') {
          const entered = latch(),
            release = latch();
          const latest = deliver;
          deliver = async () => {
            entered.release();
            await release.wait;
          };
          focus();
          await entered.wait;
          blur();
          deliver = latest;
          focus();
          release.release();
        } else if (which === 'foreground-focus') focus();
        else visible();
        await Promise.race([
          received.wait,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(Error('No pull on return from idle')),
              1500,
            ),
          ),
        ]);
        for (
          let tries = 0;
          tries < 100 && !editor.state.snapshot.items.length;
          tries++
        )
          await new Promise((resolve) => setTimeout(resolve, 10));
        assert(
          editor.state.snapshot.items[0]?.markdown === 'From another device',
          'return updates the open editor',
        );
        // Browsers can report both events for a single return.
        visible();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert(
          pulls === before + (which === 'foreground-overlap' ? 2 : 1),
          'one pull per foreground return',
        );
        return 'ok';
      }
      await capture('local');
      const epoch = s.repository.viewEpoch;
      assert(
        transportModes.at(-1) === true,
        'sync is active after a verified grant',
      );
      if (stagingOffline) {
        s.close();
        offline = true;
        billingState = 'paid';
        s = await open();
        assert(
          (await load()).items[0].markdown === 'local',
          'offline startup opens the attached cache',
        );
        await firstOfflineStatus.wait;
        let discoveries = 0;
        const firstDiscovery = latch();
        const firstUpdaterRefresh = latch();
        const schedule = observeMacAutomaticUpdates(
          (listener) => s.observeDesktopUpdateAccess(listener),
          (account) =>
            s
              .refreshDesktopUpdateAccess(account)
              .finally(() => setTimeout(firstUpdaterRefresh.release, 0)),
          async ({ verify }) => {
            if (await verify()) {
              discoveries++;
              firstDiscovery.release();
            }
          },
        );
        try {
          await firstUpdaterRefresh.wait;
          assert(
            discoveries === 0,
            'no updater discovery precedes a fresh paid receipt',
          );
          offline = false;
          schedule.resume();
          await Promise.race([
            firstDiscovery.wait,
            new Promise((_, reject) =>
              setTimeout(
                () =>
                  reject(
                    Error(
                      'The same offline-started session did not discover after refocus.',
                    ),
                  ),
                2000,
              ),
            ),
          ]);
          assert(
            discoveries === 1,
            'the same session discovers after a fresh paid receipt',
          );
        } finally {
          schedule.stop();
        }
        return 'ok';
      }
      const billing = s.billing!;
      if (stagingEarly) {
        const receipts: Array<number | null | undefined> = [];
        const unsubscribe = s.observeDesktopUpdateAccess((receipt) =>
          receipts.push(receipt?.paidUntil),
        );
        if (which === 'staging-early-payment') {
          let eligible = true;
          const queued = billing.checkout(
            {
              mode: 'deferred',
              offer: 'standard-monthly',
              dueTodayCents: 0,
              firstChargeAt: new Date(end).toISOString(),
              cancelBefore: new Date(end - 1800000).toISOString(),
            },
            () => eligible,
          );
          eligible = false;
          await refuses(queued, 'stale checkout was sent');
          assert(
            !scheduled,
            'a queued purchase cannot dispatch after its storage sample changed',
          );
        }
        await billing.checkout(
          {
            mode: 'deferred',
            offer: 'standard-monthly',
            dueTodayCents: 0,
            firstChargeAt: new Date(end).toISOString(),
            cancelBefore: new Date(end - 1800000).toISOString(),
          },
          () => true,
        );
        // An offline second device may still have only the initial trial grant.
        if (which !== 'first-payment-offline') await billing.refresh();
        assert(
          scheduled && receipts.at(-1) === null,
          'card setup preserves trial-only access',
        );
        await edit('Written during trial');
        if (firstPayment) {
          const trialConfirmed = latch();
          const stopTrial = s.sync.subscribe((s) => {
            if (s.state === 'up-to-date')
              void remote.pending.count().then((n) => {
                if (!n) trialConfirmed.release();
              });
          });
          const advance = (
            window as Window & {
              advanceClock?(ms: number): Promise<void>;
            }
          ).advanceClock;
          if (!advance) throw Error('Missing payment test clock.');
          // Wait for the status to be applied before advancing the next timer.
          let applied = 0;
          const stopGrant = billing.subscribe((grant) => {
            if (grant?.state === 'checking-renewal') applied++;
          });
          const waitForError = async (message: string) => {
            const reported = latch();
            const stop = s.sync.subscribe((sync) => {
              if (sync.state === 'needs-sync' && sync.detail?.includes(message))
                reported.release();
            });
            await reported.wait;
            stop();
          };
          const until = async (predicate: () => boolean, error: string) => {
            for (let i = 0; i < 150; i++) {
              if (predicate()) return;
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            throw Error(error);
          };
          const pauses: string[] = [];
          // Finish the trial write before jumping a day in one clock tick.
          await trialConfirmed.wait;
          stopTrial();
          const watchPause = s.sync.subscribe((s) => pauses.push(s.state));
          if (continuity) {
            const count = transportModes.length;
            const preflight = latch();
            const off = billing.subscribe((g) => {
              if (g?.firstPaymentSyncUntil) preflight.release();
            });
            await advance(end - Date.now() - 59000);
            if (which === 'first-payment-preflight') {
              await until(() => missedPreflight, 'missing first attempt');
              await new Promise((resolve) => setTimeout(resolve, 50));
              await advance(45000);
            }
            await Promise.race([
              preflight.wait,
              new Promise((_, reject) =>
                setTimeout(() => reject(Error('missing preflight')), 2500),
              ),
            ]);
            off();
            await advance(end - Date.now() + 50);
            await until(() => applied === 1, 'missing on-time check');
            await edit('Edited during first payment');
            // Let the editor confirm the new edit before jumping the payment
            // clock past the independent ten-second sync timeout.
            const editConfirmed = latch();
            const stopEdit = s.sync.subscribe((value) => {
              if (value.state === 'up-to-date')
                void remote.pending.count().then((count) => {
                  if (!count) editConfirmed.release();
                });
            });
            await editConfirmed.wait;
            stopEdit();
            assert(
              transportModes.length === count &&
                transportModes.at(-1) === true &&
                !pauses.includes('local-only') &&
                receipts.at(-1) === null,
              'trial transitioned without a pause or paid updates',
            );
            if (
              which === 'first-payment-limit' ||
              which === 'first-payment-interrupted'
            ) {
              await advance(which === 'first-payment-limit' ? 600000 : 10500);
              await until(
                () => transportModes.at(-1) === false,
                'sync did not stop at limit',
              );
            } else {
              billingState = 'paid';
              await advance(10500);
              await until(
                () => !!receipts.at(-1),
                'missed settlement while syncing',
              );
              assert(
                transportModes.length === count,
                'settlement did not replace the open transport',
              );
            }
            watchPause();
            stopGrant();
            unsubscribe();
            return 'ok';
          }
          await advance(
            end - Date.now() + (which === 'first-payment-sleep' ? 130000 : 50),
          );
          await deadlineCheck.wait;
          if (which === 'first-payment-offline')
            await waitForError('Could not check sync access');
          else await until(() => applied === 1, 'missing deadline status');
          watchPause();
          if (which === 'first-payment-delayed')
            assert(
              pauses.includes('local-only') && !pauses.includes('needs-sync'),
              'waiting for existing coverage stays quiet',
            );
          await edit('Edited while confirming payment');
          assert(
            transportModes.at(-1) === false && receipts.at(-1) === null,
            'local edits remain available while billing pauses transport',
          );
          if (
            which === 'first-payment-signout' ||
            which === 'first-payment-close' ||
            which === 'first-payment-declined'
          ) {
            if (which === 'first-payment-signout') await s.auth.signOut();
            if (which === 'first-payment-close') s.close();
            if (which === 'first-payment-declined') await billing.refresh();
            const before = afterDeadline;
            billingState = 'paid';
            await advance(61000);
            await new Promise((resolve) => setTimeout(resolve, 100));
            assert(
              afterDeadline === before &&
                receipts.at(-1) == null &&
                transportModes.at(-1) === false,
              'sign-out, close, or a definitive decline stops first payment checks',
            );
            stopGrant();
            unsubscribe();
            return 'ok';
          }
          if (which === 'first-payment-manage') {
            await advance(10500);
            await pollStarted.wait;
            const portal = billing.manage();
            allowPoll.release();
            assert(
              (await portal).endsWith('/session/synthetic'),
              'an unchanged poll preserves the pending Manage action',
            );
          }
          if (which === 'first-payment-delayed') {
            await advance(9500);
            assert(afterDeadline === 1, 'no early retry');
            await advance(1000);
            await until(() => applied === 2, 'missing 10-second retry');
            await advance(115000);
            await until(() => applied === 3, 'missing retry after wake');
          }
          if (
            which === 'first-payment-sleep' ||
            which === 'first-payment-delayed'
          ) {
            const before = afterDeadline;
            await advance(55000);
            assert(afterDeadline === before, 'retries slow after two minutes');
          }
          stopGrant();
          if (which === 'first-payment-restart') {
            s.close();
            offline = true;
            s = await open();
            await firstOfflineStatus.wait;
            await waitForError('Could not start sync');
            offline = false;
            s.observeDesktopUpdateAccess((receipt) =>
              receipts.push(receipt?.paidUntil),
            );
          }
          billingState = 'paid';
          failAuto = which === 'first-payment-reopen';
          await advance(11000);
          if (failAuto) {
            await reopenFailed.wait;
            failAuto = false;
            await advance(11000);
          }
          await until(
            () => (receipts.at(-1) ?? 0) > Date.now(),
            'Sync did not resume automatically after payment',
          );
        } else {
          billingState = 'paid';
          await billing.refresh();
        }
        assert(
          (receipts.at(-1) ?? 0) > Date.now() &&
            state.authenticated &&
            logouts === 0,
          'only a paid grant unlocks updates and keeps the existing login',
        );
        assert(
          transportModes.at(-1) === true &&
            s.repository.viewEpoch === epoch &&
            (await load()).items[0].markdown ===
              (firstPayment
                ? 'Edited while confirming payment'
                : 'Written during trial'),
          'first payment continues the same library with its trial edits',
        );
        unsubscribe();
        return 'ok';
      }
      const pullsBeforePause = pulls;
      entitled = false;
      if (stagingExpiryFault) {
        const failed = latch();
        failPausedOpen = true;
        const stop = s.sync.subscribe((state) => {
          if (
            state.state === 'needs-sync' &&
            state.detail?.includes('retained')
          )
            failed.release();
        });
        await Promise.race([
          pausedOpenAttempt.wait,
          new Promise((_, reject) =>
            setTimeout(
              () =>
                reject(Error('Expiry did not report the failed local reopen.')),
              4000,
            ),
          ),
        ]);
        assert(
          automaticCache && !automaticCache.isOpen(),
          'expiry closes the automatic client before a failed reopen',
        );
        await failed.wait;
        stop();
        assert(
          pulls === pullsBeforePause,
          'an expired account cannot pull during failed recovery',
        );
        assert(
          (await remote.notes.get([epoch!, id]))?.markdown === 'local',
          'the durable cache retains its exact note',
        );
        failPausedOpen = false;
        await billing.refresh();
        assert(
          (await load()).items[0].markdown === 'local',
          'retry reopens the same offline view',
        );
        await s.repository.exportBackup();
        assert(
          exported.includes('"markdown":"local"'),
          'the preserved cache exports after retry',
        );
        return 'ok';
      }
      const updateReceipts: Parameters<
        Parameters<typeof s.observeDesktopUpdateAccess>[0]
      >[0][] = [];
      const stopUpdates = s.observeDesktopUpdateAccess((receipt) =>
        updateReceipts.push(receipt),
      );
      assert(
        updateReceipts.at(-1)?.paidUntil === null,
        'trial does not enable automatic updates',
      );
      const pausedStates: string[] = [];
      const stopPaused = s.sync.subscribe((s) => pausedStates.push(s.state));
      await billing.refresh();
      assert(
        transportModes.at(-1) === false,
        'expiry pauses the SDK transport',
      );
      assert(
        state.authenticated && logouts === 0,
        'billing keeps the verified login',
      );
      window.dispatchEvent(new Event('focus'));
      await edit('Edited while sync is paused.');
      stopPaused();
      assert(
        pausedStates.at(-1) === 'local-only' &&
          !pausedStates.slice(1).includes('needs-sync'),
        'no sync warning when access is off',
      );
      assert(
        s.repository.viewEpoch === epoch &&
          (await load()).items[0].markdown === 'Edited while sync is paused.',
        'pause preserves the same writable library and exact input',
      );
      assert(pulls === pullsBeforePause, 'the paused editor does not pull');
      assert(
        (await billing.checkout(
          {
            offer: 'standard-monthly',
            mode: 'immediate',
            dueTodayCents: 200,
            firstChargeAt: null,
          },
          () => true,
        )) === 'https://account.example.invalid/payments/#synthetic',
        'expired account can access checkout',
      );
      const buyer = updateReceipts.at(-1)?.account;
      assert(
        buyer,
        'the signed-in account stays observable while billing pauses sync',
      );
      assert(
        updateReceipts.at(-1)?.paidUntil === null,
        'expired access disallows automatic updates',
      );
      entitled = true;
      billingState = 'paid';
      await s.refreshDesktopUpdateAccess(buyer!);
      const paidThrough = updateReceipts.at(-1);
      assert(
        paidThrough?.account === buyer &&
          (paidThrough?.paidUntil ?? 0) > Date.now(),
        'the next paid receipt enables automatic updates for the same account',
      );
      billingState = 'grace';
      await s.refreshDesktopUpdateAccess(buyer!);
      assert(
        updateReceipts.at(-1)?.paidUntil === null &&
          transportModes.at(-1) === true,
        'grace keeps sync enabled and clears automatic updates',
      );
      billingState = 'lifetime';
      await s.refreshDesktopUpdateAccess(buyer!);
      assert(
        updateReceipts.at(-1)?.paidUntil === Infinity,
        'lifetime enables automatic updates',
      );
      stopUpdates();
      assert(
        transportModes.at(-1) === true &&
          s.repository.viewEpoch === epoch &&
          (await load()).items[0].markdown === 'Edited while sync is paused.',
        'renewal reopens transport for that same library',
      );
      return 'ok';
    }
    await capture('local');
    if (projected) {
      let editor: WorkspaceController | undefined;
      const start = async () => {
        editor = new WorkspaceController(s.repository);
        s.attachController(editor);
        assert(await editor.start(), 'Session failed to open a page');
        assert(editor.state.snapshot.window, 'full snapshot exposed');
        return editor;
      };
      const reopen = async () => {
        editor?.dispose();
        s.close();
        s = await open();
        observe();
        return start();
      };
      try {
        let view = await start();
        await sign();
        assert(
          state.authenticated && state.phase === 'signed-in',
          'Session sign-in: ' + state.error,
        );
        const epoch = (await remote.libraries.get(libraryId))!.epoch;
        // Observe Session's own invalidation. Manually refreshing here would
        // hide a broken handoff between account binding and the editor.
        const detached = async () => {
          const generation = view.state.cacheGeneration;
          await s.auth.signOut();
          await view.flush();
          assert(
            view.state.cacheGeneration === generation + 1 &&
              view.state.snapshot.window?.epoch === epoch,
            'Session did not publish the detached page',
          );
        };
        assert(
          view.state.cacheGeneration === 1 &&
            view.state.snapshot.window?.epoch === epoch,
          'unpublished first adoption',
        );
        if (which === 'rebind') {
          assert(await view.selectNote(id), 'edit local note');
          view.editSource('edited before logout');
          failBarrier = true;
          await s.auth.signOut();
          assert(state.authenticated && !logouts, 'failed detach logged out');
          failBarrier = false;
          await detached();
          assert(!state.authenticated && logouts === 1, 'public logout');
          const connections = constructs,
            requests = fetches;
          view = await reopen();
          assert(
            constructs === connections && requests === fetches,
            'detached startup opened transport',
          );
          assert(
            (await view.selectNote(id)) &&
              view.state.source === 'edited before logout',
            'logout flush lost text',
          );
          view.editSource('detached version 雪');
          assert(await view.flush(), 'detached save');
          assert(await view.setNoteDone(id, true), 'detached metadata');
          who = 'different';
          await sign();
          assert(
            state.error?.includes('belong to another account') &&
              view.state.source === 'detached version 雪' &&
              view.state.snapshot.window?.epoch === epoch &&
              (await local.notes.get([epoch, id]))?.markdown ===
                'detached version 雪' &&
              !(await remote.libraries.get(
                await digest(['scratchtree-library', who]),
              )),
            'different account adopted detached notes',
          );
          return 'ok';
        }
        if (which === 'rejoin') {
          await detached();
          assert(await view.selectNote(id), 'select for detached conflict');
          view.editSource('detached competing text');
          assert(await view.flush(), 'save detached text');
          assert(await view.setNoteDone(id, true), 'save detached metadata');
          await seedRemote('peer competing text', epoch);
          await sign();
          assert(
            state.authenticated && state.phase === 'signed-in',
            'rejoin: ' + state.error,
          );
          assert(view.state.cacheGeneration === 3, 'unpublished rejoin');
          assert(
            (await view.selectNote(id)) &&
              view.state.source === 'peer competing text',
            'remote text overwritten',
          );
          assert(
            view.state.snapshot.items.find((x) => x.id === id)?.done,
            'independent toggle dropped',
          );
          await s.sync.exportRecovery();
          const text = 'detached competing text';
          const record = (await remote.recovery.toArray()).find(
            (r) =>
              r.kind === 'source' &&
              r.itemId === id &&
              r.originEpoch === epoch &&
              r.reason === 'detached-conflict' &&
              r.markdown === text,
          );
          if (!record || !exported.includes(record.id))
            throw Error('Missing detached recovery.');
          // A later, intentional save of identical text must not erase
          // evidence of the earlier conflict when the new edit is confirmed.
          view.editSource(text);
          assert(await view.flush(), 'save after conflict');
          const next = (await remote.pending.toArray()).find(
            (p) =>
              p.epoch === epoch &&
              p.command.kind === 'saveItemSource' &&
              p.command.id === id &&
              p.command.markdown === text,
          );
          assert(
            next && (await resolveIntent(remote, next, 'matching')),
            'confirm later source',
          );
          assert(
            (await remote.recovery.get(record.id))?.reason ===
              'detached-conflict',
            'new confirmation retired the older conflict',
          );
          return 'ok';
        }
        if (which === 'capture') {
          const original = s.repository.captureItem;
          let lost = false;
          const attempts: string[] = [];
          s.repository.captureItem = async (request) => {
            attempts.push(JSON.stringify(request));
            const saved = await original(request);
            if (!lost) {
              lost = true;
              throw Error('Lost reply after commit');
            }
            return saved;
          };
          view.editSource('once only 🌲');
          const submission = view.submit('compose');
          const key = submission.capture!.id;
          assert(
            !(await submission.saved) &&
              view.state.captureFailure?.message.includes(
                'Lost reply after commit',
              ),
            'did not observe the failed acknowledgment',
          );
          assert(
            await view.retryCaptures(),
            'retry failed: ' + view.state.error,
          );
          assert(
            attempts.length === 2 && attempts[0] === attempts[1],
            'Retry changed the captured request',
          );
          assert(
            !view.state.pendingCaptures.length,
            'unresolved submission: ' + view.state.error,
          );
          assert(
            lost &&
              submission.capture &&
              view.state.snapshot.window?.order.includes(key),
            'lost capture did not return to the visible order',
          );
          const rows = await remote.notes
            .where('epoch')
            .equals(epoch)
            .toArray();
          assert(
            rows.length === 2 &&
              rows.some((r) => r.id === key && r.markdown === 'once only 🌲'),
            'duplicate or missing capture',
          );
          assert(await view.setItemColor(key, 'pink'), 'color');
          assert(await view.toggleNotesDone([id, key], false), 'toggle');
          assert(
            await view.changeGroups({
              type: 'setGroupMembership',
              groupId: 'favorites',
              itemIds: [id, key],
              present: true,
            }),
            'favorites',
          );
          const modes = transportModes.length;
          view = await reopen();
          const deadline = Date.now() + 3000;
          while (
            (!s['automatic'] || transportModes.length === modes) &&
            Date.now() < deadline
          )
            await new Promise((resolve) => setTimeout(resolve, 10));
          assert(s['automatic'], 'automatic transport never rebound');
          await view.flush();
          const saved = view.state.snapshot;
          assert(
            saved.window?.epoch === epoch &&
              saved.items.length === 2 &&
              !view.state.error,
            'lost attached page: ' + view.state.error,
          );
          assert(
            (
              await s.repository.workspaceIndex!.search(
                'once',
                'live',
                saved.window!.revision,
              )
            ).total === 1,
            'stale search after reopen',
          );
          assert(
            saved.items.some((x) => x.id === id) &&
              saved.items.every((x) => x.done) &&
              saved.items.find((x) => x.id === key)?.color === 'pink' &&
              saved.groups?.[0].itemIds.includes(key),
            'mixed changes lost',
          );
          return 'ok';
        }
        throw Error('Unknown Session presentation case');
      } finally {
        editor?.dispose();
      }
    }
    if (which === 'local-recovery-preference-failure') {
      s.close();
      recovering = true;
      let rejected = false;
      try {
        s = await open();
      } catch {
        rejected = true;
      }
      assert(
        rejected,
        'failed recovery selection must not open a transient replacement',
      );
      assert(
        (await local.device.get('startup-local-recovery')) === undefined,
        'failed selection was not persisted',
      );
      assert(
        (await local.notes.toArray())[0]?.markdown === 'local',
        'original local notes retained',
      );
      assert(constructs === 0, 'failed selection never opens cloud cache');
      return 'ok';
    }
    if (which === 'local-recovery-profile') {
      const epoch = crypto.randomUUID();
      await seedRemote('original unconfirmed cached source', epoch);
      await remote.device.put({
        key: 'preserve-journal',
        value: 'unconfirmed original',
      });
      const before = JSON.stringify(await remote.notes.toArray());
      user.isLoggedIn = true;
      s.close();
      recovering = true;
      s = await open();
      observe();
      const stopUpdates = s.observeDesktopUpdateAccess((access) =>
        assert(access === null, 'local recovery must stay manual-only'),
      );
      assert(
        (await load()).items.length === 0,
        'recovery starts separate from original local notes',
      );
      await capture('separate recovery note');
      s.auth.showSignIn();
      await s.auth.submitEmail('dev@example.invalid');
      assert(
        state.phase === 'code',
        'recovery can request code without signing out original cache: ' +
          state.error,
      );
      s.auth.dismiss();
      for (let i = 0; i < 30; i++)
        await new Promise((resolve) => setTimeout(resolve, 0));
      stopUpdates();
      assert(
        JSON.stringify(await remote.notes.toArray()) === before,
        'original cached source retained through recovery cancellation',
      );
      assert(
        (await remote.device.get('preserve-journal'))?.value ===
          'unconfirmed original',
        'original unconfirmed journal retained',
      );
      assert(
        user.isLoggedIn,
        'recovery logout must not sign out the original cache',
      );
      s.close();
      recovering = false;
      s = await open();
      observe();
      assert(
        (await load()).items[0]?.markdown === 'separate recovery note',
        'recovery selection and notes survive relaunch',
      );
      s.auth.showSignIn();
      await s.auth.submitEmail('dev@example.invalid');
      assert(
        state.phase === 'code',
        'remembered recovery still uses paired cloud cache',
      );
      s.auth.dismiss();
      return 'ok';
    }
    if (which === 'local-journal-cap') {
      const epoch = (await local.libraries.get('local'))!.epoch;
      // Existing never-bound profile at the former operation ceiling. Keep one
      // unacknowledged command plus one locally applied but unwitnessed command.
      await local.pending.clear();
      await local.witnesses.clear();
      await local.device.where('key').startsWith('source-head:').delete();
      const pending = Array.from({ length: 1000 }, (_, n) => ({
        id: crypto.randomUUID(),
        epoch,
        sequence: n + 1,
        recordedAt: n + 1,
        fingerprint: 'a'.repeat(64),
        digest: 'b'.repeat(64),
        expected: { items: [], orders: [], purgedIds: [] },
        command: { kind: 'setItemDone' as const, id, done: !!(n % 2) },
        localApplied: n !== 0,
      }));
      await local.pending.bulkAdd(pending);
      await local.witnesses.bulkAdd(
        pending.slice(2).map(({ id, epoch, digest, recordedAt }) => ({
          id,
          epoch,
          digest,
          recordedAt,
        })),
      );
      await local.device.put({ key: 'intent-sequence', value: 1000 });
      s.close();
      s = await open();
      observe();
      await load();
      for (let n = 0; n < 5; n++) await edit('saved revision ' + (1001 + n));
      assert(
        (await local.pending.count()) === 2 &&
          (await local.pending.get(pending[0].id)) &&
          (await local.pending.get(pending[1].id)),
        'retain only uncertain or unwitnessed operations',
      );
      s.close();
      s = await open();
      observe();
      assert(
        (await load()).items[0].markdown === 'saved revision 1005',
        'local completion survives reopen',
      );
      await sign();
      assert(
        state.phase === 'signed-in' &&
          (await remote.notes.get([epoch, id]))?.markdown ===
            'saved revision 1005',
        'seed exact completed local state',
      );
      assert(
        (await remote.pending.get(pending[0].id)) &&
          (await remote.pending.get(pending[1].id)) &&
          !(await remote.witnesses.get(pending[1].id)),
        'unapplied local operation remains recoverable',
      );
      return 'ok';
    }
    if (which === 'peer-late-source' || which === 'peer-cancelled-join') {
      const peer = await open();
      const editor = new WorkspaceController(peer.repository);
      peer.attachController(editor);
      const epoch = s.repository.viewEpoch!;
      const draft = 'late **composer**  \r\n🪴';
      const edit = 'late `inline`  \r\n';
      const expected: RemoteBuffer[] = [
        { key: 'compose', markdown: draft, revision: 1 },
      ];
      async function verify() {
        await s.sync.exportRecovery();
        const { buffers } = JSON.parse(exported);
        assert(
          buffers.length === expected.length &&
            expected.every((row) =>
              buffers.some(
                (buffer: typeof row & { epoch: string }) =>
                  buffer.epoch === epoch &&
                  buffer.key === row.key &&
                  buffer.markdown === row.markdown &&
                  buffer.revision === row.revision &&
                  buffer.captureId === row.captureId,
              ),
            ),
          'ordinary export lost or duplicated late input',
        );
        let count = 0;
        const stop = s.sync.subscribe((state) => (count = state.recoveries));
        try {
          for (let n = 0; n < 100 && count < expected.length; n++)
            await new Promise((resolve) => setTimeout(resolve, 10));
          assert(count >= expected.length, 'missing recovery disclosure');
        } finally {
          stop();
        }
        const snapshot = await load();
        assert(
          snapshot.items.length === 1 &&
            snapshot.items[0].markdown === 'local' &&
            !snapshot.drafts.length,
          'late input replayed into the active library',
        );
      }
      try {
        await editor.start();
        if (which === 'peer-cancelled-join') {
          const repo = s['repo'];
          const finish = repo.finishTransfer.bind(repo);
          repo.finishTransfer = (source, next, cache, epoch) =>
            finish(source, next, cache, epoch, async () => {
              editor.editSource(draft);
              assert(
                !(await editor.flush()),
                'checkpoint passed the pending handoff',
              );
              throw Error('Synthetic installation failure');
            });
          await sign();
          assert(
            state.error === 'Synthetic installation failure',
            'cache failure was not reached',
          );
        } else {
          await sign();
          assert(
            state.phase === 'signed-in' && s.repository.viewEpoch === epoch,
            'first attach should reuse the local epoch',
          );
          editor.editSource(draft);
          assert(
            !(await editor.flush()),
            'peer checkpoint acknowledged after attach',
          );
          await verify();
          await peer.repository
            .saveItemSource(id, edit, { key: id, revision: 2 })
            .then(
              () => {
                throw Error('peer edit acknowledged after attach');
              },
              () => {},
            );
          expected.push({ key: id, markdown: edit, revision: 2 });
          await verify();
          const alternative = {
            key: id,
            markdown: 'other window, same revision',
            revision: 2,
          };
          await peer.repository.refreshFromRemote!([
            expected[1],
            alternative,
          ]).then(
            () => {
              throw Error('retired refresh adopted a new view');
            },
            () => {},
          );
          expected.push(alternative);
          await verify();
          const queued = ['first late capture', 'second late capture'].map(
            (markdown) => {
              editor.editSource(markdown);
              const { capture, saved } = editor.submit('compose');
              expected.push({
                key: 'compose',
                markdown,
                revision: capture!.draft.revision,
                captureId: capture!.id,
              });
              return saved;
            },
          );
          assert(
            (await Promise.all(queued)).every((ok) => !ok),
            'peer capture acknowledged after attach',
          );
          await verify();
          assert(
            !JSON.stringify(await remote.notes.toArray()).includes('late') &&
              !(await local.pending.count()) &&
              !(await local.drafts.count()),
            'peer changed the retired branch or cache',
          );
          s.close();
          s = await open();
          observe();
          await verify();
          await s.auth.signOut();
          assert(
            !state.authenticated,
            'could not detach after late peer input',
          );
          await peer.sync.exportRecovery().then(
            () => {
              throw Error('stale local session exported detached recovery');
            },
            () => {},
          );
        }
        await verify();
      } finally {
        editor.dispose();
        peer.close();
      }
      s.close();
      s = await open();
      observe();
      await verify();
      return 'ok';
    }
    if (which === 'ordinary-export') {
      const epoch = (await local.libraries.get('local'))!.epoch;
      await local.recovery.add({
        id: crypto.randomUUID(),
        kind: 'draft',
        draftKey: id,
        originEpoch: epoch,
        reason: 'rejected',
        markdown: 'only this alternative',
        recordedAt: 1,
      });
      await capture('unrelated private synthetic text', other);
      await s.sync.exportRecovery();
      const ordinary = JSON.parse(exported);
      assert(
        ordinary.format === 'scratchtree-recovery' &&
          ordinary.recovery.some(
            (r: { markdown: string }) => r.markdown === 'only this alternative',
          ) &&
          !exported.includes('unrelated private synthetic text') &&
          !('notes' in ordinary) &&
          !('pending' in ordinary) &&
          !('journal' in ordinary),
        'ordinary recovery excludes unrelated library and journal',
      );
      return 'ok';
    }
    if (which === 'local-peer-recovery' || which === 'local-stalled-writer') {
      const request = {
        location: { scope: 'live' as const, itemId: null },
        id: other,
        markdown: 'unapplied',
        draft: { key: 'compose', revision: 4 },
      };
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (which === 'local-stalled-writer') {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const stalled = s['writes'](() => gate);
        try {
          const reserved = s.repository.reserveCapture!(request).then(
            () => true,
          );
          assert(
            await Promise.race([
              reserved,
              new Promise<false>((resolve) =>
                setTimeout(() => resolve(false), 600),
              ),
            ]),
            'protection blocked by unrelated session work',
          );
        } finally {
          release();
          await stalled;
        }
      } else {
        const peer = await open();
        let recovery = 0;
        const unsubscribe = s.sync.subscribe(
          (status) => (recovery = status.recoveries),
        );
        try {
          await peer.repository.loadWorkspace();
          await peer.repository.reserveCapture!(request);
          await observed(1);
          await peer.repository.captureItem(request);
          await observed(0);
        } finally {
          unsubscribe();
          peer.close();
        }
        async function observed(count: number) {
          for (let n = 0; n < 150; n++) {
            if (recovery === count) return;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          throw Error('wrong peer recovery count ' + recovery);
        }
      }
      return 'ok';
    }
    if (which === 'local-observer') {
      s.close();
      s = await open();
      const repo = s['repo'];
      const editor = new WorkspaceController(s.repository);
      let reads = 0;
      repo.db.notes.hook('reading', (row) => {
        reads++;
        return row;
      });
      assert(await editor.start(), 'opened local controller');
      s.attachController(editor);
      await new Promise((resolve) => setTimeout(resolve, 170));
      assert(reads === 1, 'startup read saved sources ' + reads + ' times');
      const epoch = await repo.getEpoch();
      await local.notes.update([epoch, id], { markdown: 'peer' });
      await waitForSource('peer');
      editor.editSource('kept draft');
      await local.notes.update([epoch, id], { markdown: 'next' });
      await waitForSource('next');
      assert(
        editor.state.source === 'kept draft',
        'peer refresh keeps dirty text',
      );
      async function waitForSource(source: string) {
        for (let i = 0; i < 150; i++) {
          if (
            editor.state.snapshot.items.find((x) => x.id === id)?.markdown ===
            source
          )
            return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw Error('missed local peer update');
      }
      editor.dispose();
      return 'ok';
    }
    if (which === 'stale-prepare') {
      const attached = {
        mode: 'attached',
        cleanupNeeded: false,
        baseline: null,
        version: 1,
        account: libraryId,
      };
      await local.device.put({ key: 'session-activation', value: attached });
      const opened = constructs;
      s.auth.showSignIn();
      await s.auth.submitEmail('peer@example.invalid');
      assert(
        constructs === opened && !pulls && !atLogout,
        'stale session opened a cloud candidate',
      );
      assert(
        JSON.stringify(
          (await local.device.get('session-activation'))?.value,
        ) === JSON.stringify(attached),
        'stale session overwrote attached profile',
      );
      return 'ok';
    }
    if (which.startsWith('login-interrupted-')) {
      // Durable state after an SDK pull and process loss before finishSignIn.
      s.close();
      await local.device.put({
        key: 'session-activation',
        value: {
          version: 1,
          mode: 'local',
          account: null,
          baseline: null,
          cleanupNeeded: true,
        },
      });
      const epoch = crypto.randomUUID();
      await seedRemote('Awaiting account verification', epoch);
      user.isLoggedIn = true;
      if (which !== 'login-interrupted-account') {
        await remote.libraries.delete(libraryId);
        const note = (await remote.notes.get([epoch, id]))!;
        const tagged = { ...note, owner: who, realmId: who };
        await remote.notes.put(tagged);
        if (which === 'login-interrupted-ambiguous') {
          await remote.notes.add({ ...note, epoch: crypto.randomUUID() });
        }
        user.userId = who;
        const earlier = constructs;
        s = await open();
        observe();
        await load();
        assert(constructs === earlier, 'reopen touched the SDK');
        await sign();
        s.auth.dismiss();
        assert(
          !logouts &&
            !state.authenticated &&
            (await remote.notes.get([epoch, id]))?.markdown === note.markdown,
          'unreviewed cache lost',
        );
        if (which === 'login-interrupted-ambiguous') {
          await refuses(
            s.sync.prepareCopyRecovery!(false),
            'unattributed rows in export',
          );
          assert(
            !logouts &&
              !exported.includes(note.markdown) &&
              (await remote.notes.count()) === 2,
            'released ambiguous data',
          );
          return 'ok';
        }
        assert(syncStatus().copyConflict, 'no recovery for verified rows');
        const review = (await s.sync.prepareCopyRecovery!(false))!;
        assert(
          JSON.parse(exported).current.notes[0].markdown === note.markdown,
          'export omitted the only copy',
        );
        await review.archive();
        await sign();
        assert(
          logouts === 1 && state.authenticated && !syncStatus().copyConflict,
          'verified interrupted login could not resume',
        );
        await s.sync.exportCopyArchives!(false);
        assert(
          JSON.parse(exported).copies[0].current.notes[0].markdown ===
            note.markdown,
          'source missing after retry',
        );
        return 'ok';
      }
      user.userId = 'other-user';
      const earlier = constructs;
      s = await open();
      observe();
      await load();
      assert(earlier === constructs, 'unbound reopen started SDK');
      await sign();
      assert(
        !logouts &&
          !!state.error &&
          (await remote.notes.get([epoch, id]))?.markdown ===
            'Awaiting account verification',
        'interrupted login cleared a different cache',
      );
      s.auth.dismiss();
      // The same login and exact pointer can be verified on retry.
      user.userId = who;
      await sign();
      assert(
        logouts === 1 && state.authenticated,
        'matching isolated cache could not retry',
      );
      return 'ok';
    }
    if (which.startsWith('join-cancelled') || which === 'join-missing') {
      const { stageHandoff, commitHandoff, fenceLocalTransfer } =
        await import('../../src/lib/sync/handoff');
      const previous = JSON.stringify(await load());
      const h = {
        id: crypto.randomUUID(),
        account: libraryId,
        epoch: crypto.randomUUID(),
      };
      if (which === 'join-cancelled-cleanup')
        await local.device.put({
          key: 'session-activation',
          value: {
            version: 1,
            mode: 'local',
            account: null,
            baseline: null,
            cleanupNeeded: true,
          },
        });
      const activationBefore = await local.device.get('session-activation');
      await stageHandoff(remote, h);
      await local.transaction('rw', local.tables, () =>
        fenceLocalTransfer(local, h),
      );
      s.close();
      if (which === 'join-missing') {
        await remote.device.delete('session-joining:' + h.id);
        await open().then(
          () => {
            throw Error('unverified receipt opened');
          },
          () => {},
        );
        assert(
          !!(await local.device.get('session-joining')) && !pulls && !atLogout,
          'missing decision was discarded',
        );
        return 'ok';
      }
      s = await open();
      const activationAfter = await local.device.get('session-activation');
      assert(
        (await digest(activationBefore ?? null)) ===
          (await digest(activationAfter ?? null)),
        'cancellation changed the previous cleanup requirement',
      );
      assert(
        JSON.stringify(await load()) === previous && !pulls && !atLogout,
        'unfinished installation changed original data',
      );
      await remote
        .transaction('rw', remote.device, remote.libraries, async () => {
          await remote.libraries.put({ id: libraryId, epoch: h.epoch });
          await commitHandoff(remote, h, libraryId, h.epoch);
        })
        .then(
          () => {
            throw Error('late installer bypassed cancellation');
          },
          () => {},
        );
      assert(
        !(await remote.libraries.get(libraryId)),
        'delayed install changed cloud state',
      );
      return 'ok';
    }
    if (which === 'cold') {
      s.close();
      s = await open();
      await load();
      assert(
        (await edit('kept')).items[0].markdown === 'kept' &&
          constructs === 0 &&
          fetches === 0,
        'signed-out cold start must be local-only',
      );
      const localStates: string[] = [];
      const stopLocal = s.sync.subscribe((s) => localStates.push(s.state));
      await edit('local edit');
      stopLocal();
      assert(
        localStates.every((s) => s === 'local-only'),
        'local writes never start sync',
      );
      return 'ok';
    }
    if (which === 'join-purge-conflict') {
      const epoch = 'new';
      await seedRemote('other shared note', epoch, other);
      await remote.purges.add({ id, epoch, purgedAt: Date.now() });
      await sign();
      assert(state.join?.cloudNotes === 1, 'merge requires consent');
      await s.auth.mergeNotes();
      assert(
        state.error?.includes('conflicts with a permanent deletion') &&
          (await load()).items[0]?.markdown === 'local' &&
          (await remote.purges.get([epoch, id])) !== undefined &&
          (await remote.notes.get([epoch, id])) === undefined,
        'a purge conflict retains both original libraries without resurrecting',
      );
      return 'ok';
    }
    if (
      [
        'join',
        'changed-join',
        'join-conflicts',
        'join-peer',
        'join-foreign-safety',
        'join-cache-draft',
        'join-cache-no-pointer',
        'join-interrupted',
        'join-older-writer',
        'join-older-favorites',
        'join-late-draft',
        'join-late-expired',
      ].includes(which)
    ) {
      const epoch = 'new';
      const collision = which === 'join-conflicts';
      const sharedId = collision ? id : crypto.randomUUID();
      const child = crypto.randomUUID();
      const deleted = crypto.randomUUID();
      const tied = crypto.randomUUID();
      const localNewer = crypto.randomUUID();
      await capture('local draft owner', other);
      await s.repository.promoteItem(other);
      await s.repository.captureItem({
        id: child,
        markdown: 'nested\r\nsource',
        draft: { key: 'compose:' + other, revision: 0 },
        location: { scope: 'live', itemId: other },
      });
      await capture('retained Trash', deleted);
      await s.repository.deleteItem(deleted);
      await s.repository.checkpointDraft('compose:' + other, 'unsent draft', 1);
      await seedRemote('remote', epoch, sharedId);
      await remote.orders.add({
        id: 'root:live',
        epoch,
        parentId: null,
        scope: 'live',
        ids: [sharedId],
      });
      const purged = crypto.randomUUID();
      const localEpoch = (await local.libraries.get('local'))!.epoch;
      await local.purges.add({ id: purged, epoch: localEpoch, purgedAt: 123 });
      if (collision) {
        await capture('newer local', localNewer);
        await capture('loses the timestamp tie', tied);
        const before = await load();
        const row = (await remote.notes.get([epoch, id]))!;
        await remote.notes.bulkPut([
          {
            ...row,
            updatedAt: before.items.find((i) => i.id === id)!.updatedAt + 1,
          },
          { ...row, id: localNewer, markdown: 'older synced' },
          {
            ...row,
            id: tied,
            markdown: 'wins the timestamp tie',
            updatedAt: before.items.find((i) => i.id === tied)!.updatedAt,
          },
        ]);
      }
      const before = await load();
      await sign();
      assert(
        state.join?.cloudNotes === (collision ? 3 : 1) &&
          state.join.localNotes === before.items.length,
        'explicit merge required',
      );
      assert(
        JSON.stringify(await load()) === JSON.stringify(before),
        'preview cannot adopt',
      );
      s.auth.dismiss();
      let retryVisible = false;
      const unsub = s.sync.subscribe((v) => {
        retryVisible = v.state === 'needs-sync';
      });
      unsub();
      assert(retryVisible, 'pending merge must expose usable Retry sync');
      await s.sync.retry();
      assert(state.open, 'retry reopens preview');
      if (which === 'changed-join') {
        const row = (await remote.notes.get([epoch, sharedId]))!;
        await remote.notes.add({
          ...row,
          id: crypto.randomUUID(),
          markdown: 'new remote',
        });
        await s.auth.mergeNotes();
        assert(
          state.open &&
            state.join?.cloudNotes === 2 &&
            state.join.localNotes === before.items.length,
          'changed merge must present current counts for a new decision',
        );
      }
      failSafety = true;
      const syncedBefore = JSON.stringify(await remote.notes.toArray());
      await s.auth.mergeNotes();
      assert(
        state.error === 'Synthetic safety backup failure' &&
          JSON.stringify(await load()) === JSON.stringify(before) &&
          JSON.stringify(await remote.notes.toArray()) === syncedBefore,
        'safety backup failure preserves both libraries',
      );
      failSafety = false;
      if (which === 'join-cache-draft' || which === 'join-cache-no-pointer') {
        const late = {
          epoch,
          key: 'compose',
          revision: 202,
          updatedAt: Date.now(),
          markdown: 'Late cache only',
        };
        beforeSafety = async () => {
          if (which === 'join-cache-no-pointer') {
            await remote.libraries.delete(libraryId);
            for (const row of await remote.notes.toArray()) {
              const tagged = { ...row, owner: who, realmId: who };
              await remote.notes.put(tagged);
            }
          }
          await remote.drafts.put(late);
        };
        await s.auth.mergeNotes();
        assert(
          !!state.error &&
            (await remote.drafts.get([epoch, late.key]))?.markdown ===
              late.markdown,
          'adoption replaced the newer cache draft',
        );
        assert(
          JSON.stringify(await load()) === JSON.stringify(before),
          'changed cache activated',
        );
        beforeSafety = undefined;
        s.auth.dismiss();
        // Cancellation may have failed before the original session was closed.
        for (let i = 0; i < 100 && !syncStatus().copyConflict; i++)
          await new Promise((r) => setTimeout(r, 10));
        const prior = constructs;
        s.close();
        s = await open();
        observe();
        await load();
        assert(
          constructs === prior,
          'opening the original notes opened a candidate',
        );
        await sign();
        assert(
          !state.authenticated && syncStatus().copyConflict && !logouts,
          'cancelled merge stranded the late draft',
        );
        s.auth.dismiss();
        if (which === 'join-cache-no-pointer') {
          const orphan = {
            ...(await remote.notes.toArray())[0],
            epoch: crypto.randomUUID(),
            owner: 'different-user',
            realmId: 'different-user',
            markdown: 'Foreign retained row',
          };
          const { owner: _owner, realmId: _realm, ...unknown } = orphan;
          await remote.notes.add(unknown);
          await refuses(
            s.sync.prepareCopyRecovery!(false),
            'exported an orphan with no owner or epoch binding',
          );
          assert(
            !logouts &&
              !exported.includes(orphan.markdown) &&
              !!(await remote.notes.get([orphan.epoch, orphan.id])),
            'ambiguous orphan was released',
          );
          await remote.notes.put(orphan);
          await refuses(
            s.sync.prepareCopyRecovery!(false),
            'exported foreign row without a pointer',
          );
          assert(
            !exported.includes(orphan.markdown) &&
              !logouts &&
              !!(await remote.notes.get([orphan.epoch, orphan.id])),
            'foreign row escaped',
          );
          await remote.notes.put({
            ...orphan,
            owner: who,
            realmId: who,
          } as typeof orphan);
        }
        const review = (await s.sync.prepareCopyRecovery!(false))!;
        assert(
          JSON.parse(exported).current.drafts.some(
            (d: { markdown: string }) => d.markdown === late.markdown,
          ),
          'candidate export omitted the late draft',
        );
        user.userId = 'other-account';
        await refuses(
          review.archive(),
          'candidate archive accepted a changed account',
        );
        user.userId = who;
        const second = (await s.sync.prepareCopyRecovery!(false))!;
        await second.archive();
        s.close();
        const beforeRestart = constructs;
        s = await open();
        observe();
        await load();
        for (let i = 0; i < 100 && !syncStatus().hasCopyArchives; i++)
          await new Promise((r) => setTimeout(r, 10));
        assert(
          constructs === beforeRestart && syncStatus().hasCopyArchives,
          'archive hidden after local restart',
        );
        await s.sync.exportCopyArchives!(false);
        assert(
          JSON.parse(exported).copies[0].current.drafts[0].markdown ===
            late.markdown,
          'candidate archive lost late draft',
        );
        assert(
          JSON.stringify(await load()) === JSON.stringify(before),
          'archive changed original',
        );
        await sign();
        assert(
          logouts === 1 && state.authenticated && !syncStatus().copyConflict,
          'same-account retry did not complete',
        );
        await s.sync.exportCopyArchives!(false);
        assert(
          JSON.parse(exported).copies[0].current.drafts[0].markdown ===
            late.markdown,
          'archive unavailable after sign-in',
        );
        return 'ok';
      }
      if (which === 'join-foreign-safety') {
        beforeSafety = async () => {
          user.userId = 'different-account';
        };
        await s.auth.mergeNotes();
        assert(
          JSON.stringify(await remote.notes.toArray()) === syncedBefore,
          'foreign SDK identity wrote the original library into the cache',
        );
        assert(
          JSON.stringify(await load()) === JSON.stringify(before),
          'foreign SDK identity activated the transferred branch',
        );
        await refuses(
          s['cleanup'](),
          'logged out a different candidate before review',
        );
        assert(
          !logouts &&
            JSON.stringify(await remote.notes.toArray()) === syncedBefore,
          'cleared a different candidate',
        );
        return 'ok';
      }
      if (which === 'join-peer') {
        beforeSafety = async () => {
          const localEpoch = (await local.libraries.get('local'))!.epoch;
          await local.notes.update([localEpoch, id], {
            markdown: 'peer changed while saving safety copy',
          });
        };
        await s.auth.mergeNotes();
        assert(
          JSON.stringify(await remote.notes.toArray()) === syncedBefore,
          'stale handoff must leave no writes in remote cache',
        );
        assert(
          !(await remote.device
            .where('key')
            .startsWith('session-joining:')
            .count()),
          'stale transfer left an unused receipt',
        );
        assert(
          (await load()).items.some(
            (item) => item.markdown === 'peer changed while saving safety copy',
          ),
          'peer text retained locally',
        );
        beforeSafety = undefined;
        return 'ok';
      }
      interruptActivation =
        which === 'join-interrupted' || which.startsWith('join-older-');
      await s.auth.mergeNotes();
      if (interruptActivation) {
        assert(
          (await remote.notes.get([epoch, id]))?.markdown === 'local',
          'cache commit did not complete before interruption',
        );
        if (which.startsWith('join-older-')) {
          s.close();
          interruptActivation = false;
          const marker = (await local.device.get('session-activation'))
            ?.value as { version: number; mode: string };
          // A previously opened client can still commit without checking the
          // current activation. Its newer text must not vanish on restart.
          const before = pulls;
          const groups = 'note-groups:' + localEpoch;
          const member = 'm_favorites_' + id;
          const favorite = which === 'join-older-favorites';
          if (favorite)
            await local.libraries.put({
              id: groups,
              epoch: localEpoch,
              [member]: 1,
            });
          else
            await local.notes.update([localEpoch, id], {
              markdown: 'unmerged change from earlier client',
            });
          s = await open();
          const status = syncStatus();
          assert(
            status.copyConflict && status.readOnlyRecovery,
            'interrupted sign-in must expose read-only recovery',
          );
          await refuses(load(), 'interrupted sign-in became editable');
          await refuses(
            capture('unreviewed change'),
            'recovery admitted a local writer',
          );
          const review = await s.sync.prepareCopyRecovery!(true);
          const bundle = JSON.parse(await review!.file!.text());
          assert(
            bundle.current.notes.some(
              (n: { markdown: string }) => n.markdown === 'local',
            ) &&
              (favorite
                ? bundle.original.libraries.some(
                    (g: Record<string, number>) => g[member] === 1,
                  )
                : bundle.original.notes.some(
                    (n: { markdown: string }) =>
                      n.markdown === 'unmerged change from earlier client',
                  )),
            'missing either copy in download',
          );
          assert(
            marker?.version !== 1 && marker?.mode === 'joining',
            'a previous cold opener could admit writes',
          );
          assert(
            !!(await local.device.get('session-joining')) &&
              (favorite
                ? Reflect.get(
                    (await local.libraries.get(groups)) ?? {},
                    member,
                  ) === 1
                : (await local.notes.get([localEpoch, id]))?.markdown ===
                  'unmerged change from earlier client') &&
              (await remote.notes.get([epoch, id]))?.markdown === 'local' &&
              pulls === before,
            'recovery changed a source or opened transport',
          );
          const decision = (await local.device.get('session-joining'))!
            .value as { id: string };
          const receipt = (await remote.device.get(
            'session-joining:' + decision.id,
          ))!;
          await remote.device.delete(receipt.key);
          await refuses(
            review!.archive(),
            'a missing receipt allowed activation',
          );
          await remote.device.add(receipt);
          await (await s.sync.prepareCopyRecovery!(true))!.archive();
          assert(
            pulls === before && !atLogout && syncStatus().copyResolved,
            'resolution unexpectedly opened transport',
          );
          s.close();
          user.userId = 'different-account';
          await refuses(open(), 'a foreign login opened the reviewed branch');
          assert(
            !!(await local.device.get('session-joining')),
            'a foreign login authorized activation of the reviewed branch',
          );
          user.userId = who;
          s = await open();
          observe();
          assert(
            (await load()).items.find((i) => i.id === id)?.markdown === 'local',
            'resolved handoff lost installed source',
          );
          await s.auth.signOut();
          assert(
            state.phase === 'signed-out',
            'resolved handoff still blocked sign-out',
          );
          await s.sync.exportCopyArchives!(false);
          assert(
            JSON.stringify(JSON.parse(exported).copies[0].original) ===
              JSON.stringify(bundle.original),
            'archive inaccessible after sign-out',
          );
          return 'ok';
        }
        const lateId = crypto.randomUUID();
        await capture('late writer', lateId).then(
          () => {
            throw Error('stale local writer admitted');
          },
          () => {},
        );
        s.close();
        interruptActivation = false;
        const before = pulls;
        s = await open();
        observe();
        assert(
          (await local.device.get('session-activation'))?.value &&
            JSON.stringify(
              (await local.device.get('session-activation'))?.value,
            ).includes('attached'),
          'missing durable activation',
        );
        assert(pulls === before, 'unverified transport before activation');
        await s.sync.exportRecovery();
        const { buffers } = JSON.parse(exported);
        assert(
          buffers.length === 1 &&
            buffers[0].captureId === lateId &&
            buffers[0].epoch === localEpoch &&
            buffers[0].markdown === 'late writer',
          'missing original capture after interrupted handoff',
        );
      }
      assert(state.phase === 'signed-in', 'merge failed: ' + state.error);
      if (which === 'join-late-draft' || which === 'join-late-expired') {
        const row = {
          key: id,
          epoch: localEpoch,
          markdown: 'newer input from an older editor',
          revision: 101,
          updatedAt: Date.now(),
        };
        await local.drafts.put(row);
        await s.auth.signOut();
        assert(
          !atLogout &&
            !!state.error &&
            (await local.drafts.get([localEpoch, id]))?.markdown ===
              row.markdown &&
            (await remote.notes.get([epoch, id]))?.markdown === 'local',
          'sign-out cleared newer drafts or the shared cache',
        );
        assert(
          syncStatus().copyConflict,
          'sign-out failure needs actionable recovery',
        );
        const held = {
          epoch: localEpoch,
          recordedAt: Date.now(),
          request: {
            id: crypto.randomUUID(),
            markdown: 'unfinished submission',
            location: { scope: 'live', itemId: null },
            draft: { key: 'compose', revision: 8 },
          },
        };
        const holdKey =
          'local-capture:' + JSON.stringify([localEpoch, held.request.id]);
        await local.device.add({ key: holdKey, value: held });
        await local.device.add({
          key: 'unrelated-setting',
          value: 'never export this setting',
        });
        if (which === 'join-late-expired') {
          s.close();
          user.isLoggedIn = false;
          const network = pulls;
          s = await open();
          assert(
            syncStatus().copyConflict && syncStatus().readOnlyRecovery,
            'expired startup lacks recovery',
          );
          await refuses(load(), 'expired cache became editable');
          const review = (await s.sync.prepareCopyRecovery!(false))!;
          await review.archive();
          assert(
            pulls === network && !atLogout,
            'unexpected cloud operation in recovery',
          );
          s.close();
          s = await open();
          observe();
          assert(
            state.phase === 'signed-out' &&
              (await load()).items.some((i) => i.id === id),
            'expired cache failed to detach',
          );
          return 'ok';
        }
        await s.repository.setItemDone(id, true);
        assert(
          (await remote.pending.count()) > 0,
          'fixture lacks a pending account edit',
        );
        const prepare = () => s.sync.prepareCopyRecovery!(false);
        const superseded = (await prepare())!;
        cancelCopyExport = true;
        assert((await prepare()) === null, 'cancelled export allowed archival');
        cancelCopyExport = false;
        await refuses(
          superseded.archive(),
          'superseded review allowed archival',
        );
        user.userId = 'different-account';
        await refuses(prepare(), 'different account exported copies');
        user.userId = who;
        const foreign = await digest('foreign-account');
        await remote.libraries.add({ id: foreign, epoch: 'foreign' });
        await refuses(prepare(), 'mixed cache could export other account data');
        await remote.libraries.delete(foreign);
        await remote.device.put({
          key: 'auth-private',
          value: 'never export this secret',
        });
        await remote.recovery.add({
          id: crypto.randomUUID(),
          kind: 'source',
          reason: 'rejected',
          originEpoch: epoch,
          itemId: id,
          recordedAt: Date.now(),
          markdown: 'unconfirmed prior source',
        });
        const first = (await prepare())!;
        const active = JSON.parse(exported);
        assert(
          active.original.drafts.some(
            (d: { markdown: string }) => d.markdown === row.markdown,
          ) &&
            active.original.inputs.some(
              (d: typeof held) => d.request.id === held.request.id,
            ) &&
            !exported.includes('never export this setting') &&
            !exported.includes('never export this secret') &&
            exported.includes('unconfirmed prior source') &&
            JSON.stringify(active.current.pending) ===
              JSON.stringify(await remote.pending.toArray()) &&
            JSON.stringify(active.current.recovery) ===
              JSON.stringify(await remote.recovery.toArray()),
          'incomplete or unsafe conflict export',
        );
        await local.drafts.update([localEpoch, id], {
          markdown: 'changed while reviewing',
        });
        await refuses(first.archive(), 'archived stale plain copy');
        const second = (await prepare())!;
        await remote.notes.update([epoch, id], {
          markdown: 'new account edit',
        });
        await refuses(second.archive(), 'archived stale account copy');
        const third = (await prepare())!;
        user.userId = 'different-account';
        await refuses(third.archive(), 'different account approved recovery');
        user.userId = who;
        const fourth = (await prepare())!;
        failCopyArchive = true;
        await refuses(fourth.archive(), 'quota failure pretended to archive');
        failCopyArchive = false;
        await s.auth.signOut();
        assert(
          !atLogout &&
            (await local.device.get(holdKey)) &&
            !(await local.device
              .where('key')
              .startsWith('copy-archive:')
              .count()) &&
            syncStatus().copyConflict,
          'failed recovery consumed held work or authorized detach',
        );
        await (await prepare())!.archive();
        assert(
          !atLogout &&
            !syncStatus().copyConflict &&
            state.phase === 'signed-in',
          'archival must never sign out or merge',
        );
        const originalExport = JSON.parse(exported);
        await local.drafts.update([localEpoch, id], {
          markdown: 'yet another input',
        });
        await s.auth.signOut();
        assert(
          !atLogout && syncStatus().copyConflict,
          'later writes bypassed sign-out guard',
        );
        await (await prepare())!.archive();
        const pending = await remote.pending.toArray();
        user.userId = 'different-account';
        await s.auth.signOut();
        assert(
          !atLogout && state.phase === 'signed-in',
          'a different account authorized detach',
        );
        user.userId = who;
        await s.auth.signOut();
        assert(
          state.phase === 'signed-out' &&
            logouts === 1 &&
            JSON.stringify(await local.pending.toArray()) ===
              JSON.stringify(pending),
          'sign-out did not retain pending account operations',
        );
        s.close();
        s = await open();
        await load();
        await s.sync.exportCopyArchives!(false);
        const copies = JSON.parse(exported).copies;
        assert(
          copies.length === 2 &&
            copies.some(
              (copy: unknown) =>
                JSON.stringify(copy) === JSON.stringify(originalExport),
            ),
          'detached restart lost exact earlier copy',
        );
        const activated = (await local.device.get('session-activation'))!
          .value as Record<string, unknown>;
        await local.device.put({
          key: 'session-activation',
          value: { ...activated, account: await digest('different-account') },
        });
        await refuses(
          s.sync.exportCopyArchives!(false),
          'stale profile leaked archived notes',
        );
        return 'ok';
      }
      const merged = await load();
      const find = (key: string) => merged.items.find((i) => i.id === key);
      assert(
        find(sharedId)?.markdown === 'remote' &&
          (collision
            ? find(localNewer)?.markdown === 'newer local' &&
              find(tied)?.markdown === 'wins the timestamp tie'
            : find(id)?.markdown === 'local'),
        'distinct notes survive and overlapping notes use the last write',
      );
      assert(
        find(child)?.parentId === other &&
          find(child)?.markdown === 'nested\r\nsource' &&
          find(deleted)?.deletedAt != null &&
          merged.undoDeleteIds.includes(deleted) &&
          merged.drafts[0]?.markdown === 'unsent draft',
        'hierarchy, exact Markdown, Trash, Undo, and drafts survive',
      );
      assert(
        find(sharedId)?.position === 0 &&
          find(other)!.position > 0 &&
          (await remote.libraries.get(libraryId))?.epoch === epoch,
        'merge retains synced order and epoch and appends local siblings',
      );
      assert(
        JSON.parse(safety).library.items.some(
          (item: { markdown: string }) => item.markdown === 'local',
        ),
        'original local notes are in the safety backup',
      );
      assert(
        (await remote.purges.get([epoch, purged]))?.purgedAt === 123,
        'the local permanent deletion fact retains its timestamp',
      );
      const first = await remote.notes.toArray();
      s.close();
      s = await open();
      assert(
        (await load()).items.length === merged.items.length &&
          JSON.stringify(await remote.notes.toArray()) ===
            JSON.stringify(first),
        'merged notes reopen without duplication',
      );
      return 'ok';
    }
    if (which === 'empty-pointer') {
      await remote.libraries.put({ id: libraryId, epoch: 'empty-server' });
      await sign();
      assert(
        state.phase === 'signed-in' &&
          (await load()).items[0]?.markdown === 'local',
        'existing empty shared library receives exact local notes',
      );
      return 'ok';
    }
    if (which === 'pending-adoption-signout') {
      await sign();
      assert(
        state.phase === 'syncing' && state.authenticated && state.error,
        'sign-in waits for the authenticated cache',
      );
      await s.auth.signOut();
      assert(
        state.authenticated && state.error && logouts === 0,
        'sign-out cannot leave authenticated SDK readiness behind',
      );
      withheldResponse = false;
      adoptionGate.release();
      const count = constructs;
      await s.auth.signOut();
      assert(
        !state.authenticated &&
          logouts === 1 &&
          constructs === count &&
          (await load()).items[0].markdown === 'local',
        'logout drains the captured cache without adoption',
      );
      return 'ok';
    }
    if (which === 'transport-retry') {
      const accounts: (string | null)[] = [];
      const stop = s.observeDesktopUpdateAccess((access) =>
        accounts.push(access?.mode === 'alpha' ? access.account : null),
      );
      assert(
        accounts.length === 1 && accounts[0] === null,
        'local session is ineligible',
      );
      failAuto = true;
      await sign();
      assert(
        state.phase === 'syncing' && state.error,
        'failed reopen is retryable',
      );
      assert(
        accounts.length === 1,
        'authentication without sync is ineligible',
      );
      failAuto = false;
      let failSafety = false;
      let safety = '';
      await s.auth.retrySync();
      assert(
        state.phase === 'signed-in' &&
          (await load()).items[0]?.markdown === 'local',
        'retry completes existing adoption',
      );
      assert(
        accounts.at(-1) === libraryId,
        'the enabled account owns eligibility',
      );
      const signOut = s.auth.signOut();
      assert(
        accounts.at(-1) === null,
        'sign-out synchronously revokes eligibility',
      );
      await signOut;
      stop();
      return 'ok';
    }
    await sign();
    assert(state.phase === 'signed-in', 'sign in: ' + state.error);
    const epoch = (await remote.libraries.get(libraryId))!.epoch;
    if (which.startsWith('cache-race-')) {
      const key = 'compose';
      const markdown = 'Late account draft  \r\nsecond line';
      const write = () =>
        remote.drafts.put({
          epoch,
          key,
          markdown,
          revision: 100,
          updatedAt: Date.now(),
        });
      const saved = async () =>
        (await remote.drafts.get([epoch, key]))?.markdown;
      const activation = async () =>
        (await local.device.get('session-activation'))?.value as {
          mode: string;
          cleanupNeeded: boolean;
        };
      if (which === 'cache-race-live' || which === 'cache-race-expired') {
        // The second connection commits just after the original cache read.
        const repo = s['repo'];
        const prototype = Object.getPrototypeOf(repo) as typeof repo;
        const original = prototype.readTransfer;
        prototype.readTransfer = async function (...args) {
          const transfer = await original.apply(this, args);
          await write();
          return transfer;
        };
        try {
          if (which === 'cache-race-live') {
            await s.auth.signOut();
            assert(
              state.authenticated && !!state.error,
              'sign-out accepted a stale snapshot',
            );
          } else {
            s.close();
            user.isLoggedIn = false;
            await refuses(
              open().then((session) => session.close()),
              'startup accepted a stale snapshot',
            );
          }
        } finally {
          prototype.readTransfer = original;
        }
        assert(
          !logouts &&
            (await activation()).mode === 'attached' &&
            (await saved()) === markdown,
          'stale snapshot changed active data or cleared the late draft',
        );
        if (which === 'cache-race-live') await s.auth.signOut();
        else s = await open();
        assert(
          (await activation()).mode === 'detached' &&
            (await local.drafts.get([epoch, key]))?.markdown === markdown,
          'fresh detach did not protect the draft',
        );
        return 'ok';
      }
      if (which === 'cache-race-before-logout') {
        const original = s['logoutCache'].bind(s);
        s['logoutCache'] = async (...args) => {
          await write();
          return original(...args);
        };
        await s.auth.signOut();
        assert(
          !logouts && (await saved()) === markdown,
          'SDK cleared a newer account draft',
        );
      } else if (which === 'cache-race-expired-cleanup') {
        s.close();
        user.isLoggedIn = false;
        s = await open();
        await write();
      } else {
        hang = true;
        await s.auth.signOut();
        assert(logouts === 1, 'expected an interrupted cleanup');
        hang = false;
        if (which === 'cache-race-cleanup-account') user.userId = 'other-user';
        else await write();
        if (which === 'cache-race-new-epoch') {
          const otherEpoch = crypto.randomUUID();
          await seedRemote('changed epoch source', otherEpoch);
          const tagged = {
            ...(await remote.notes.get([otherEpoch, id]))!,
            epoch: crypto.randomUUID(),
            markdown: 'older epoch source',
            owner: who,
            realmId: who,
          };
          await remote.notes.add(tagged);
        }
      }
      assert(
        (await activation()).cleanupNeeded,
        'lost the durable cleanup barrier',
      );
      s.close();
      const before = { constructs, logouts };
      s = await open();
      observe();
      await load();
      assert(
        constructs === before.constructs,
        'local reopen started the cloud SDK',
      );
      await sign();
      assert(
        logouts === before.logouts &&
          !state.authenticated &&
          !!state.error &&
          (await activation()).cleanupNeeded,
        'cleanup accepted a stale cache or different account',
      );
      if (which !== 'cache-race-cleanup-account')
        assert(
          (await saved()) === markdown,
          'cleanup retry lost the late draft',
        );
      if (which !== 'cache-race-cleanup-account') {
        assert(
          syncStatus().copyConflict,
          'detached conflict has no review path',
        );
        s.auth.dismiss();
        const previous = (await s.sync.prepareCopyRecovery!(false))!;
        if (which === 'cache-race-new-epoch')
          assert(
            exported.includes('older epoch source') &&
              exported.includes('changed epoch source'),
            'review omitted a saved epoch',
          );
        assert(
          JSON.parse(exported).current.drafts.some(
            (d: { markdown: string }) => d.markdown === markdown,
          ),
          'review omitted the late draft',
        );
        await remote.drafts.update([epoch, key], {
          markdown: markdown + 'newer',
        });
        await refuses(
          previous.archive(),
          'a changed cache was cleared by an obsolete review',
        );
        const latest = (await s.sync.prepareCopyRecovery!(false))!;
        await latest.archive();
        assert(
          syncStatus().copyResolved && syncStatus().detachedCopy,
          'missing continuation after review',
        );
        await s.sync.exportCopyArchives!(false);
        assert(
          JSON.parse(exported).copies.some(
            (copy: { current: { drafts: { markdown: string }[] } }) =>
              copy.current.drafts.some(
                (d) => d.markdown === markdown + 'newer',
              ),
          ),
          'archive missing newest draft',
        );
        await s['cleanup']();
        assert(
          !(await activation()).cleanupNeeded,
          'reviewed cleanup did not finish',
        );
      }
      return 'ok';
    }
    if (which === 'paused-raw-recovery') {
      // A remote replacement can land before the engine announces overflow.
      // The closed cache still has the previous adopted view in memory.
      s['pauseTransport']();
      const incoming = 'over-capacity-replacement';
      await seedRemote('new epoch', incoming);
      const template = (await remote.notes.get([incoming, id]))!;
      const body = 'q'.repeat(1024 * 1024);
      await remote.notes.bulkAdd(
        Array.from({ length: 11 }, () => ({
          ...template,
          id: crypto.randomUUID(),
          markdown: body,
        })),
      );
      const traffic = { pulls, fetches, logouts };
      const opens = transportModes.length;
      await s.sync.exportOverflow();
      const raw = JSON.parse(exported);
      assert(
        raw.epoch === incoming &&
          raw.retired?.epoch === epoch &&
          raw.notes.length === 12 &&
          raw.notes.filter((n: { markdown: string }) => n.markdown === body)
            .length === 11,
        'paused export lost overflow rows',
      );
      const inspected = await s.sync.inspectOverflow!();
      assert(
        inspected.overflow &&
          inspected.epoch === incoming &&
          inspected.rows.length === 12,
        'paused inspection lost rows',
      );
      assert(
        s['needsCacheReopen'] &&
          !s['automatic'] &&
          !transportModes.slice(opens).some(Boolean) &&
          pulls === traffic.pulls &&
          fetches === traffic.fetches &&
          logouts === traffic.logouts,
        'recovery re-enabled transport',
      );
      return 'ok';
    }
    if (which === 'queued-recovery-export') {
      s['publish']({
        ...syncStatus(),
        confirmedStorage: { epoch, bytes: 1234 },
      });
      assert(
        syncStatus().confirmedStorage?.bytes === 1234,
        'confirmed while attached',
      );
      const markdown = 'preserve this exact alternative';
      await remote.recovery.add({
        id: crypto.randomUUID(),
        kind: 'draft',
        draftKey: id,
        originEpoch: epoch,
        reason: 'rejected',
        markdown,
        recordedAt: 1,
      });
      // A rebind queued immediately after the request must not slip between
      // picking the connection and reading its recovery data.
      const ordinary = s.sync.exportRecovery();
      const pause = s['lifecycle'](() =>
        s['rebindTransport'](libraryId, false),
      );
      const [result] = await Promise.all([ordinary, pause]);
      assert(
        syncStatus().confirmedStorage?.bytes === 1234,
        'same-epoch transport rebind retains confirmed usage',
      );
      assert(
        result === 'saved' &&
          JSON.parse(exported).recovery[0]?.markdown === markdown,
        'same-view rebind dropped the ordinary export',
      );
      exported = '';
      const raw = s.sync.exportOverflow();
      const resume = s['lifecycle'](() =>
        s['rebindTransport'](libraryId, true),
      );
      const inspect = s.sync.inspectOverflow!();
      const [, , inspection] = await Promise.all([raw, resume, inspect]);
      assert(
        inspection.epoch === epoch &&
          inspection.rows.some((row) => row.id === id),
        'inspection missed the rebound view',
      );
      assert(
        exported &&
          JSON.parse(exported).epoch === epoch &&
          JSON.parse(exported).recovery[0]?.markdown === markdown,
        'same-view rebind dropped the raw export',
      );
      exported = '';
      const gate = latch(),
        release = latch();
      const options = s['engine']['options'];
      const peer = options.peerBuffers!;
      options.peerBuffers = async () => {
        const buffers = await peer();
        gate.release();
        await release.wait;
        return buffers;
      };
      const interrupted = s.sync.exportRecovery().then(
        () => '',
        (error: Error) => error.message,
      );
      await gate.wait;
      s['pauseTransport']();
      release.release();
      assert(
        (await interrupted).includes('Retry') && !exported,
        'transport cutoff looked like a cancelled export',
      );
      assert(
        (await s.sync.exportRecovery()) === 'saved' &&
          JSON.parse(exported).recovery[0].markdown === markdown,
        'recovery retry lost text',
      );
      await s['restorePausedCache']();
      // The SDK can replace the pointer before the editor adopts that epoch.
      exported = '';
      const resumeRead = latch();
      const held = s['lifecycle'](async () => {
        await resumeRead.wait;
      });
      const pendingReads = [
        s.sync.exportRecovery(),
        s.sync.exportOverflow(),
        s.sync.inspectOverflow!(),
      ].map((request) =>
        request.then(
          () => false,
          () => true,
        ),
      );
      try {
        await remote.libraries.put({ id: libraryId, epoch: 'incoming' });
      } finally {
        resumeRead.release();
      }
      await held;
      const stale = await Promise.all(pendingReads);
      assert(
        stale.every(Boolean) && !exported,
        'stale reads used an incoming pointer ' + stale,
      );
      const prior = s['receiptState'];
      s['publish']({ ...prior, overflow: { epoch, items: 1 } });
      assert(
        (await s.sync.exportOverflow().then(
          () => false,
          () => true,
        )) && !exported,
        'stale displayed overflow exported a new library',
      );
      assert(
        (await s.sync.exportRecovery()) === 'saved',
        'ordinary recovery should be independent of stale overflow',
      );
      exported = '';
      s['publish'](prior);
      assert(
        (await s.sync.exportOverflow(epoch).then(
          () => false,
          () => true,
        )) && !exported,
        'stale clicked export followed the new status',
      );
      assert(
        await s.sync.inspectOverflow!(epoch).then(
          () => false,
          () => true,
        ),
        'stale clicked inspection followed the new status',
      );
      await s.sync.exportOverflow();
      assert(
        JSON.parse(exported).epoch === 'incoming',
        'new recovery request could not inspect incoming data',
      );
      await remote.libraries.put({ id: libraryId, epoch });
      // A queued change to a different epoch must not retarget the request.
      exported = '';
      const replace = s['lifecycle'](async () => {
        await seedRemote('replacement', 'new-epoch');
        await s['rebindTransport'](libraryId, false);
      });
      const refused = s.sync.exportRecovery().then(
        () => false,
        () => true,
      );
      await replace;
      assert(
        (await refused) && !exported,
        'stale export followed a replacement library',
      );
      assert(
        !syncStatus().confirmedStorage,
        'a replacement epoch retires confirmed usage',
      );
      s['publish']({
        ...syncStatus(),
        confirmedStorage: { epoch: 'new-epoch', bytes: 876 },
      });
      assert(
        syncStatus().confirmedStorage?.bytes === 876,
        'new epoch can confirm usage',
      );
      await remote.libraries.put({ id: libraryId, epoch: 'another-epoch' });
      await load();
      assert(
        !syncStatus().confirmedStorage,
        'newly loaded library cannot display the previous confirmation',
      );
      return 'ok';
    }
    if (staleRetry) {
      const entered = new Promise<void>((r) => {
        started = r;
      });
      const gate = new Promise<void>((r) => {
        released = r;
      });
      blockConfirmation = async () => {
        started();
        await gate;
      };
      const earlier = s.sync.retry();
      await entered;
      hang = which === 'queued-retry-interrupted';
      const closing = s.auth.signOut();
      // Allow the asynchronous controller flush to enqueue the sign-out lifecycle turn.
      await new Promise((r) => setTimeout(r, 0));
      window.dispatchEvent(new Event('focus'));
      const stale = s.sync.retry().catch(() => {});

      released();
      await Promise.all([closing, stale, earlier]);
      assert(
        !state.authenticated && logouts === 1 && user.isLoggedIn === hang,
        'public cleanup outcome',
      );
      assert(
        atLogout &&
          constructs === atLogout.constructs &&
          pulls === atLogout.pulls &&
          fetches === atLogout.fetches,
        'queued retry must never reopen cloud or access network after sign-out ' +
          JSON.stringify({ atLogout, constructs, pulls, fetches }),
      );
      await edit('only in protected notes');
      assert(
        (await local.notes.get([epoch, id]))?.markdown ===
          'only in protected notes' &&
          (await remote.notes.get([epoch, id]))?.markdown !==
            'only in protected notes',
        'queued retry retained plain binding',
      );
      return 'ok';
    }
    if (
      which === 'switch-preservation' ||
      which === 'rejoin-switch-preservation'
    ) {
      const rejoin = which === 'rejoin-switch-preservation';
      if (rejoin) {
        await s.auth.signOut();
        await edit('different detached source');
        await seedRemote('chosen shared source', epoch);
      }
      const controller = new WorkspaceController(s.repository);
      s.attachController(controller);
      try {
        await controller.start();
        await controller.refreshFromRepository();
        await controller.selectNote(id);
        const original = s.repository.refreshFromRemote!;
        const firstResult = latch(),
          publishView = latch(),
          transportBound = latch();
        if (rejoin) {
          // The old controlled connection closes only after Session binds the automatic one.
          onReopen = (previous, next) => {
            next.on('ready', () => firstResult.wait);
            previous.on('close', transportBound.release);
          };
        }
        let observed = false;
        s.repository.refreshFromRemote = async (buffers) => {
          const result = await original(buffers);
          if (result.replaced && !observed) {
            observed = true;
            firstResult.release();
            await publishView.wait;
          }
          return result;
        };
        const switching = rejoin ? sign() : s.auth.signOut();
        await firstResult.wait;
        if (rejoin) await transportBound.wait;
        const lateSource = 'typed before replacement was displayed';
        controller.editSource(lateSource);
        publishView.release();
        await switching;
        await controller.refreshFromRepository();
        const active = rejoin ? remote : local;
        assert(
          (await active.recovery.toArray()).some(
            (r) =>
              r.kind === 'draft' &&
              r.draftKey === id &&
              r.originEpoch === epoch &&
              r.markdown === lateSource,
          ),
          'second preservation pass archives late same-epoch input',
        );
        assert(
          controller.state.activeKey === 'compose' &&
            (await active.notes.get([epoch, id]))?.markdown ===
              (rejoin ? 'chosen shared source' : 'local'),
          'same-epoch adoption discards the retired editor only after preserving input',
        );
        if (rejoin) {
          await controller.selectNote(id);
          assert(
            controller.state.source === 'chosen shared source',
            'adopted editor source',
          );
          const ordinary = latch(),
            resume = latch();
          s.repository.refreshFromRemote = async (buffers) => {
            const result = await original(buffers);
            if (buffers.some((b) => b.key === id && !b.originEpoch)) {
              ordinary.release();
              await resume.wait;
            }
            return result;
          };
          controller.editSource('current editor');
          const refreshing = controller.refreshFromRepository();
          await ordinary.wait;
          controller.editSource('latest current edit');
          resume.release();
          assert(await refreshing, 'ordinary refresh after replacement');
          assert(
            controller.state.source === 'latest current edit' &&
              !(await active.recovery.toArray()).some(
                (r) =>
                  r.kind === 'draft' && r.markdown === 'latest current edit',
              ),
            'published generation keeps ordinary typing in the editor',
          );
        }
      } finally {
        controller.dispose();
      }
      return 'ok';
    }
    if (which === 'ordinary-refresh' || which === 'ordinary-refresh-capacity') {
      const near = which === 'ordinary-refresh-capacity';
      const prefix = near ? 'N'.repeat(512 * 1024) : 'dirty';
      if (near) {
        await edit(prefix + '0');
        await remote.recovery.bulkAdd(
          Array.from({ length: 9 }, () => ({
            kind: 'source' as const,
            reason: 'rejected' as const,
            id: crypto.randomUUID(),
            itemId: crypto.randomUUID(),
            markdown: 'f'.repeat(992 * 1024),
            originEpoch: epoch,
            recordedAt: 1,
          })),
        );
      }
      const controller = new WorkspaceController(s.repository);
      s.attachController(controller);
      try {
        await controller.start();
        await controller.refreshFromRepository();
        await controller.selectNote(id);
        const original = s.repository.refreshFromRemote!,
          passes: string[] = [];
        const entered = new Promise<void>((r) => {
          started = r;
        });
        const gate = new Promise<void>((r) => {
          released = r;
        });
        s.repository.refreshFromRemote = async (buffers) => {
          const result = await original(buffers);
          if (buffers.some((b) => b.key === id)) {
            passes.push(buffers[0].originEpoch ?? 'initial');
            if (passes.length === 1) {
              started();
              await gate;
            }
          }
          return result;
        };
        controller.editSource(prefix + '1');
        const ordinary = controller.refreshFromRepository();
        await entered;
        controller.editSource(prefix + '2');
        released();
        assert(
          await ordinary,
          'ordinary refresh must fit the complete envelope without an extra rejected draft',
        );
        assert(
          passes.includes(epoch) &&
            controller.state.activeKey === id &&
            controller.state.source === prefix + '2',
          'preservation loop keeps current editor and latest input',
        );
        assert(
          !(await remote.recovery.toArray()).some(
            (r) =>
              r.kind === 'draft' &&
              r.reason === 'rejected' &&
              r.draftKey === id,
          ),
          'ordinary current input cannot produce rejected recovery',
        );
        assert(
          (await controller.flush()) &&
            (await remote.notes.get([epoch, id]))?.markdown === prefix + '2',
          'latest revision saves normally',
        );
      } finally {
        controller.dispose();
      }
      return 'ok';
    }
    if (which === 'expired-retired-purge') {
      s.close();
      user.isLoggedIn = false;
      const incoming = crypto.randomUUID();
      const invalid = { id: groupRowId(epoch), epoch, invalid: 'malformed' };
      await remote.libraries.put(invalid);
      await remote.notes.delete([epoch, id]);
      await remote.purges.add({ epoch, id, purgedAt: Date.now() });
      await seedRemote('New active library', incoming, other);
      const traffic = { pulls, fetches, logouts };
      s = await open();
      observe();
      const status = syncStatus();
      assert(
        status.readOnlyRecovery &&
          status.overflow?.invalid &&
          !status.overflow.correctable &&
          status.overflow.epoch === incoming,
        'an unreadable retired library must keep read-only raw export reachable',
      );
      await s.sync.exportOverflow();
      const raw = JSON.parse(exported);
      assert(
        raw.epoch === incoming &&
          raw.notes[0].id === other &&
          raw.retired?.epoch === epoch &&
          raw.retired.purges[0].id === id &&
          raw.retired.groupRow.invalid === invalid.invalid &&
          JSON.stringify(traffic) ===
            JSON.stringify({ pulls, fetches, logouts }),
        'repair export must preserve both epochs and deletion evidence without transport',
      );
      return 'ok';
    }
    if (which === 'expired-overflow' || which === 'expired-token-overflow') {
      s.close();
      user.isLoggedIn = which === 'expired-token-overflow';
      if (user.isLoggedIn)
        Object.assign(user, {
          accessToken: 'expired-synthetic-token',
          accessTokenExpiration: new Date(0),
        });
      const template = (await remote.notes.get([epoch, id]))!;
      await remote.notes.bulkAdd(
        Array.from({ length: 11 }, () => ({
          ...template,
          id: crypto.randomUUID(),
          markdown: 'z'.repeat(1024 * 1024),
        })),
      );
      const traffic = { pulls, fetches, logouts };
      const connections = constructs;
      const activation = JSON.stringify(
        (await local.device.get('session-activation'))?.value,
      );
      s = await open();
      observe();
      await s.sync.retry();
      await s.sync.exportOverflow();
      assert(
        JSON.parse(exported).notes.length === 12,
        'first recovery export complete',
      );
      s.close();
      s = await open();
      observe();
      await s.sync.retry();
      let fenced = false;
      try {
        await s.sync.purgeOverflow!({ libraryId, epoch, rows: [template] });
      } catch {
        fenced = true;
      }
      assert(fenced, 'expired recovery cannot purge the bound cache');
      await s.sync.exportOverflow();
      const raw = JSON.parse(exported);
      assert(
        raw.format === 'scratchtree-raw-recovery' &&
          raw.notes.length === 12 &&
          raw.epoch === epoch,
        'expired cache can export every raw row',
      );
      assert(
        constructs === connections + 2 &&
          JSON.stringify(traffic) ===
            JSON.stringify({ pulls, fetches, logouts }) &&
          JSON.stringify(
            (await local.device.get('session-activation'))?.value,
          ) === activation &&
          (await remote.notes.count()) === 12,
        'recovery preserves attached binding without transport or logout',
      );
      return 'ok';
    }
    if (which === 'transport-replacement') {
      s.close();
      failAuto = true;
      s = await open();
      observe();
      const c = new WorkspaceController(s.repository);
      s.attachController(c);
      try {
        await c.start();
        await c.refreshFromRepository();
        await c.selectNote(id);
        const entered = latch(),
          proceed = latch(),
          rebound = latch();
        const original = s.repository.refreshFromRemote!;
        let intercept = true;
        s.repository.refreshFromRemote = async (buffers) => {
          if (intercept) {
            intercept = false;
            entered.release();
            await proceed.wait;
          }
          return original(buffers);
        };
        c.editSource('uncheckpointed E1 input');
        const refreshing = c.refreshFromRepository();
        await entered.wait;
        const queued = c.setNoteDone(id, true);
        failAuto = false;
        let failSafety = false;
        let safety = '';
        onReopen = (previous, next) => {
          next.on('ready', async () => {
            await seedRemote('E2 winner', 'next-epoch');
          });
          previous.on('close', rebound.release);
        };
        const retry = s.sync.retry();
        await rebound.wait;
        proceed.release();
        await Promise.all([refreshing, queued, retry]);
        await c.refreshFromRepository();
        const replacement = await remote.notes.get(['next-epoch', id]);
        assert(
          c.state.activeKey === 'compose' &&
            replacement?.markdown === 'E2 winner' &&
            !replacement.done,
          'handoff fences queued E1 command and resets same-ID editor',
        );
        assert(
          (await remote.recovery.toArray()).some(
            (r) =>
              r.kind === 'draft' &&
              r.draftKey === id &&
              r.originEpoch === epoch &&
              r.markdown === 'uncheckpointed E1 input',
          ),
          'dirty E1 source archived before replacement',
        );
      } finally {
        c.dispose();
      }
      return 'ok';
    }
    if (which === 'expired-cold') {
      s.close();
      user.isLoggedIn = false;
      const before = pulls;
      s = await open();
      observe();
      const ws = await load();
      assert(
        !state.authenticated &&
          ws.items[0].markdown === 'local' &&
          pulls === before,
        'expired session opens protected current cache without reusing stale credentials',
      );
      return 'ok';
    }
    if (which === 'pending-transport-signout') {
      s.close();
      const entered = latch(),
        proceed = latch();
      let spare: ScratchtreeDatabase | undefined;
      onReopen = (_old, next) => {
        withheldResponse = true;
        spare = next;
        next.on('ready', async () => {
          entered.release();
          await proceed.wait;
        });
      };
      s = await open();
      observe();
      await entered.wait;
      await s.auth.signOut();
      assert(
        state.authenticated &&
          state.error &&
          logouts === 0 &&
          (await load()).items[0].markdown === 'local',
        'blocked automatic open cannot outlive logout or detach the current cache',
      );
      withheldResponse = false;
      proceed.release();
      const until = performance.now() + 1500;
      while (spare?.isOpen() && performance.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert(
        !spare?.isOpen(),
        'unclaimed automatic transport closed after readiness',
      );
      const connections = constructs;
      await s.auth.signOut();
      assert(
        !state.authenticated &&
          logouts === 1 &&
          constructs === connections &&
          (await load()).items[0].markdown === 'local',
        'sign-out retained notes and did not reopen transport',
      );
      return 'ok';
    }
    if (which.startsWith('attached-cold-confirmation')) {
      assert(
        (await remote.pending.count()) === 0,
        'signed-in fixture starts without unconfirmed edits',
      );
      s.close();
      serveConfirmation = true;
      failAuto = which.endsWith('-retry');
      const opening = latch(),
        allowTransport = latch(),
        needsSync = latch(),
        cacheRechecked = latch(),
        confirmed = latch();
      onReopen = (_previous, next) => {
        next.on('ready', () => {
          opening.release();
          return allowTransport.wait;
        });
      };
      s = await open();
      const states: { value: SyncState; enabled: boolean }[] = [];
      let enabled = false;
      s.observeDesktopUpdateAccess(
        (access) => (enabled = access?.mode === 'alpha'),
      );
      s.sync.subscribe((value) => {
        states.push({ value, enabled });
        if (value.state === 'needs-sync') needsSync.release();
        if (value.recoveries === 1) cacheRechecked.release();
        if (enabled && value.state === 'up-to-date') confirmed.release();
      });
      try {
        await (failAuto ? needsSync.wait : opening.wait);
        const beforeTransport = fullReads;
        assert(
          (await load()).items[0]?.markdown === 'local' && !enabled,
          'the saved notes remain available while transport is unavailable',
        );
        allowTransport.release();
        if (failAuto) {
          const detail = states.at(-1)?.value.detail;
          await remote.recovery.add({
            id: crypto.randomUUID(),
            kind: 'source',
            itemId: id,
            originEpoch: epoch,
            reason: 'rejected',
            markdown: 'synthetic retained input',
            recordedAt: 1,
          });
          await cacheRechecked.wait;
          const status = states.at(-1)?.value;
          assert(
            detail &&
              status?.state === 'needs-sync' &&
              status.detail === detail,
            'cache revalidation must keep the transport failure and Retry',
          );
          failAuto = false;
          await s.sync.retry();
        }
        await confirmed.wait;
        assert(
          beforeTransport === 0 && fullReads === 1,
          'expected a single full confirmation after transport opens, saw ' +
            JSON.stringify({ beforeTransport, fullReads }),
        );
        assert(
          states.every(
            ({ value, enabled }) =>
              value.state !== 'local-only' &&
              (enabled ||
                (value.state !== 'up-to-date' && value.lastConfirmed === null)),
          ) && states.at(-1)?.value.lastConfirmed != null,
          'the signed-in workspace only confirms after transport binds',
        );
      } finally {
        allowTransport.release();
      }
      return 'ok';
    }
    if (which === 'attached-cold') {
      const before = pulls;
      s.close();
      s = await open();
      observe();
      assert(
        state.authenticated &&
          (await load()).items[0].markdown === 'local' &&
          pulls === before,
        'cached attached reopen does not await sync or OTP',
      );
      return 'ok';
    }
    if (which === 'purge-times') {
      const key = crypto.randomUUID();
      await capture('purge', key);
      await s.repository.deleteItem(key);
      await s.repository.purgeItem({
        id: key,
        location: { scope: 'trash', itemId: null },
        expectedSubtreeIds: [key],
      });
      const before = await remote.purges.get([epoch, key]);
      await s.auth.signOut();
      const after = await local.purges.get([epoch, key]);
      assert(
        before && after?.purgedAt === before.purgedAt,
        'detach preserves original tombstone timestamp',
      );
      return 'ok';
    }
    if (which === 'head' || which === 'sequence') {
      // Generate the original server obligation after binding the account.
      await edit('first account-bound source');
      const capture = (await remote.pending.toArray())[0];
      await edit('second');
      const saved = (await remote.pending.toArray()).find(
        (p) => p.id !== capture.id,
      )!;
      await resolveIntent(remote, saved, 'matching');
      if (which === 'sequence')
        await resolveIntent(remote, capture, 'matching');
      await s.auth.signOut();
      s.close();
      s = await open();
      observe();
      await load();
      const meta = await readJournalMetadata(local);
      assert(
        meta.sequence === saved.sequence,
        'empty-pending high-water persists',
      );
      if (which === 'head')
        assert(
          meta.sources[0].intentId === saved.id,
          'resolved latest source head retained for older unresolved command',
        );
      await seedRemote('second', epoch);
      await sign();
      const next = await readJournalMetadata(remote);
      assert(next.sequence === saved.sequence, 'rejoin ordering retained');
      if (which === 'head')
        assert(
          (await remote.pending.get(capture.id))?.sequence ===
            capture.sequence &&
            !(await remote.witnesses.get(capture.id)) &&
            next.sources[0].intentId === saved.id,
          'old unknown receipt retained without replay or a fabricated witness',
        );
      await s.repository.setItemDone(id, true);
      assert(
        (await readJournalMetadata(remote)).sequence > saved.sequence,
        'next monotonic sequence',
      );
      return 'ok';
    }
    if (which === 'barrier') {
      failBarrier = true;
      await s.auth.signOut();
      assert(state.authenticated && logouts === 0, 'barrier must veto logout');
      failBarrier = false;
      assert(
        (await edit('still on cloud')).items[0].markdown === 'still on cloud',
        'old cloud binding survives',
      );
      return 'ok';
    }
    if (which === 'detach') {
      holding = true;
      hook = new Promise((r) => {
        released = r;
      });
      const entered = new Promise<void>((r) => {
        started = r;
      });
      const out = s.auth.signOut();
      await entered;
      await edit('during logout');
      assert(
        (await local.notes.get([epoch, id]))?.markdown === 'during logout',
        'cloud network cannot hold local write',
      );
      released();
      await out;
      s.close();
      const count = constructs;
      s = await open();
      assert(
        (await load()).items[0].markdown === 'during logout' &&
          constructs === count,
        'cold detach persisted',
      );
      const localStates: string[] = [];
      const stopLocal = s.sync.subscribe((s) => localStates.push(s.state));
      await edit('local edit');
      stopLocal();
      assert(
        localStates.every((s) => s === 'local-only'),
        'local writes never start sync',
      );
      return 'ok';
    }
    hang = which === 'restart-cleanup';
    await s.auth.signOut();
    assert(!state.authenticated && logouts === 1, 'true logout');
    s.close();
    const count = constructs;
    s = await open();
    observe();
    await load();
    assert(constructs === count, 'detached open never constructs cloud');
    if (which === 'restart-cleanup') {
      hang = false;
      await sign();
      assert(
        logouts === 2 && state.authenticated,
        'fresh sign-in cleaned previous credentials',
      );
      return 'ok';
    }
    if (which === 'stale-purge') {
      const pointer = { id: libraryId, epoch };
      const original = await local.notes.get([epoch, id]);
      await s.repository.deleteItem(id);
      await s.repository.purgeItem({
        id,
        location: { scope: 'trash', itemId: null },
        expectedSubtreeIds: [id],
      });
      // Cloud independently promoted the target and added a child. The old purge must never remove either.
      await remote.libraries.put(pointer);
      await remote.notes.put({ ...original!, kind: 'tree' });
      await remote.notes.put({
        ...original!,
        id: other,
        placement: { ...original!.placement, parentId: id },
      });
      await sign();
      const w = await load();
      assert(
        w.items.length === 2 && !w.items[0].deletedAt,
        'stale subtree retained',
      );
      return 'ok';
    }
    if (which === 'creation') {
      const parent = crypto.randomUUID(),
        child = crypto.randomUUID();
      await capture('parent', parent);
      await s.repository.captureItem({
        id: child,
        markdown: 'child',
        location: { scope: 'live', itemId: parent },
        draft: { key: 'compose:' + parent, revision: 0 },
      });
      const original = await local.pending.toArray(),
        old = await local.notes.get([epoch, child]);
      await seedRemote('other change', epoch);
      await sign();
      const ws = await load();
      assert(
        ws.items.some(
          (i) =>
            i.id === child &&
            i.parentId === parent &&
            i.createdAt === old?.createdAt,
        ),
        'dependent creation at original owner and time',
      );
      for (const p of original.filter(
        (p) => p.command.kind === 'captureItem' && p.command.request.id !== id,
      )) {
        const actual = await remote.pending.get(p.id);
        assert(
          actual?.sequence === p.sequence &&
            actual?.recordedAt === p.recordedAt,
          'original capture journal',
        );
      }
      return 'ok';
    }
    if (which === 'late-buffer') {
      await seedRemote('winner', epoch);
      await edit('losing text');
      await s.repository.checkpointDraft(id, 'losing draft', 4);
      await sign();
      const r = await s.repository.refreshFromRemote!([
        { key: id, markdown: 'newer trailing buffer', revision: 5 },
      ]);
      assert(
        r.replaced &&
          !r.workspace.drafts.some((d) => d.key === id) &&
          r.workspace.items[0].markdown === 'winner',
        'same-epoch adoption resets view, losing overlay not active',
      );
      await s.repository.exportBackup();
      assert(
        exported.includes('newer trailing buffer') &&
          exported.includes('losing draft'),
        'both alternatives retained',
      );
      return 'ok';
    }
    if (which === 'offline-restore') {
      const old = (await local.notes.get([epoch, id]))!,
        orders = await local.orders.toArray();
      await s.repository.exportBackup();
      const b = JSON.parse(exported);
      b.library.items[0].markdown = 'restored';
      input = JSON.stringify(b);
      const preview = await s.repository.previewRestore();
      await s.repository.confirmRestore(preview!.token, true);
      const intent = (await local.pending.toArray()).find(
        (p) => p.command.kind === 'replaceLibrary',
      )!;
      await remote.libraries.put({ id: libraryId, epoch });
      await remote.notes.put(old);
      await remote.orders.bulkPut(orders);
      await sign();
      assert(
        state.phase === 'signed-in' &&
          (await load()).items[0].markdown === 'restored',
        'same-account offline restore uses original replacement',
      );
      assert(
        (await remote.libraries.get(libraryId))?.epoch === intent.epoch &&
          (await remote.witnesses.get(intent.id))?.recordedAt ===
            intent.recordedAt,
        'exact restore epoch and receipt',
      );
      return 'ok';
    }
    await edit('detached');
    await s.repository.setItemDone(id, true);
    await seedRemote(
      'remote change',
      which === 'epoch' ? 'replacement' : epoch,
    );
    if (which === 'rejoin-interrupted') {
      interruptActivation = true;
      await sign();
      assert(
        !!(await local.device.get('session-joining')),
        'missing durable rejoin fence',
      );
      s.close();
      interruptActivation = false;
      s = await open();
      observe();
      const reopened = await load();
      assert(
        !(await local.device.get('session-joining')) &&
          reopened.items[0].markdown === 'remote change',
        'rejoin did not finish on startup',
      );
      assert(
        !!(await local.device.get('draft-recovery:retired-local-source')),
        'rejoin missing late-draft baseline',
      );
      return 'ok';
    }
    if (which === 'account') who = 'different';
    await sign();
    if (which === 'account') {
      assert(
        (await load()).items[0].markdown === 'detached' && state.error,
        'different account retained local branch',
      );
      return 'ok';
    }
    assert(state.phase === 'signed-in', 'rejoin failed: ' + state.error);
    const item = (await load()).items[0];
    assert(
      item.markdown === 'remote change' && item.done === (which !== 'epoch'),
      'remote text and safe completion / epoch recovery',
    );
    await s.repository.exportBackup();
    assert(exported.includes('detached'), 'source backup recovery');
    if (which === 'rejoin-late-draft' || which === 'rejoin-no-marker') {
      const localEpoch = (await local.libraries.get('local'))!.epoch;
      if (which === 'rejoin-no-marker')
        await local.device.delete('draft-recovery:retired-local-source');
      const row = {
        key: 'compose',
        epoch: localEpoch,
        markdown: 'Later draft after rejoin',
        revision: 318,
        updatedAt: Date.now(),
      };
      await local.drafts.put(row);
      await s.auth.signOut();
      assert(
        syncStatus().copyConflict &&
          (await local.drafts.get([localEpoch, 'compose']))?.markdown ===
            row.markdown,
        'later local input must block sign-out after reattachment',
      );
      const reviewed = (await s.sync.prepareCopyRecovery!(false))!;
      await reviewed.archive();
      await s.auth.signOut();
      assert(
        state.phase === 'signed-out',
        'failed to sign out after reviewing both copies',
      );
      return 'ok';
    }
    if (which === 'archives') {
      await s.auth.signOut();
      await s.sync.exportRecovery();
      assert(
        exported.includes('saveItemSource') &&
          exported.includes('detached-conflict'),
        'ordinary recovery retains exact archived command across a second logout',
      );
    }
    return 'ok';
  } finally {
    s.close();
    local.close();
    remote.close();
    await new ScratchtreeDatabase({ name: localName }).delete();
    await new ScratchtreeDatabase({ name: cloudName }).delete();
  }
}
