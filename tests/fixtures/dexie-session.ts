import { observeMacAutomaticUpdates } from '../../src/lib/platform/desktop-update-policy';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import { PersistentSession } from '../../src/lib/sync/session';
import { ScratchtreeDatabase } from '../../src/lib/sync/database';
import { resolveIntent } from '../../src/lib/sync/recovery';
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
    holding = false,
    who = 'synthetic',
    failBarrier = false,
    pulls = 0,
    failAuto = false;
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
  const staging =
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
      safety = text;
    },
  };
  const local = new ScratchtreeDatabase({ name: localName }),
    remote = new ScratchtreeDatabase({ name: cloudName });
  let exported = '',
    input: string | null = null;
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
      )
        db.on('ready', () => adoptionGate.wait);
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
      db.device.hook('updating', (changes) => {
        if (failBarrier && JSON.stringify(changes).includes('detached'))
          throw Error('Simulated disk full');
      });
    }
    return db;
  };
  const open = () =>
    PersistentSession.open({
      localName,
      cloudName,
      ...{ useLocalRecovery: recovering },
      files: {
        ...files,
        chooseRead: async () => input,
        chooseRecoveryWrite: async (chunks) => {
          exported = '';
          for await (const chunk of chunks) exported += chunk;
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
      timeoutMs: 300,
    });
  let s = await open(),
    state!: AuthState;
  const observe = () =>
    s.auth.subscribe((x) => {
      state = x;
    });
  observe();
  const load = () => s.repository.loadWorkspace();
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
        await billing.checkout({
          mode: 'deferred',
          offer: 'standard-monthly',
          dueTodayCents: 0,
          firstChargeAt: new Date(end).toISOString(),
          cancelBefore: new Date(end - 1800000).toISOString(),
        });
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
        (await billing.checkout({
          offer: 'standard-monthly',
          mode: 'immediate',
          dueTodayCents: 200,
          firstChargeAt: null,
        })) === 'https://account.example.invalid/payments/#synthetic',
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
    if (['join', 'changed-join', 'join-conflicts'].includes(which)) {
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
      await s.auth.mergeNotes();
      assert(state.phase === 'signed-in', 'merge failed: ' + state.error);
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
        await s.sync.purgeOverflow!({ epoch, ids: [id] });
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
