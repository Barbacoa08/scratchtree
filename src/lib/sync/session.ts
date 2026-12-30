import { liveQuery } from 'dexie';
import { LOCAL_INPUT_PREFIX } from './local-capture';
import { countPeerBuffers, readPeerBuffers } from './peer-recovery';
import {
  archiveChunks,
  copyArchives,
  countCopyArchives,
  exportCopies,
  inspectCopies,
} from './copy-recovery';
import { recoveryChunks } from './recovery';
import { hasGroupData } from './group-metadata';
import type { BackupFiles } from '../platform/backup-files';
import type { DesktopUpdateAccess } from '../platform/desktop-update-policy';
import {
  RefreshRebound,
  type RemoteBuffer,
  type Repository,
} from '../platform/workspace';
import type { WorkspaceController } from '../workspace/controller';
import { CloudAuthController, type AuthHost } from './auth';
import { createAccountPreflight } from './account-preflight';
import { refreshCredentials, renewAccountToken } from './account-token';
import { ScratchtreeDatabase, type DatabaseOptions } from './database-core';
import { DexieRepository } from './repository';
import { MetadataAttempts } from './metadata-attempts';
import {
  bindSessionRepository,
  inactiveSession as inactive,
  sessionWriteQueue,
} from './repository-facade';
import { SyncEngine } from './engine';
import {
  OverflowReviewError,
  type SyncPort,
  type SyncState,
  type AuthState,
} from './service-types';
import {
  CacheChanged,
  cacheCleanupKey,
  bindCandidate,
  copyAccount,
  cacheSource,
  inspectCache,
  cacheTables,
  cleanupReceipt,
  type CacheCleanup,
  LocalCopyConflict,
  readActivation,
  setActivation,
  type Activation,
} from './detached';
import { digest, libraryIdForUser } from './intents';
import { pendingHandoff, settleHandoff, type Handoff } from './handoff';
import { checkStagingSeed } from './staging-seed';
import { reconcileTransfer } from './rejoin';
import {
  createStagingAccount,
  checkingFirstPayment,
  type StagingBillingPort,
  type StagingGrant,
} from './staging-account';
interface Options {
  guardStagingSeed?: boolean;
  /** Optional read model over the same Session command and recovery boundary. */
  present?: (authority: Repository, owner: () => object | null) => Repository;
  files: BackupFiles;
  databaseUrl: string;
  accountCheckUrl?: string;
  accountUrl?: string;
  register?: boolean;
  prepareTransport?: () => Promise<void>;
  localName?: string;
  cloudName?: string;
  useLocalRecovery?: boolean;
  fetch?: typeof fetch;
  createDatabase?: (options: DatabaseOptions) => ScratchtreeDatabase;
  timeoutMs?: number;
  signal?: AbortSignal;
  beforeOpenCloudCache?: () => Promise<void>;
}
type Controller = Pick<
  WorkspaceController,
  'flush' | 'refreshFromRepository' | 'state'
>;
const firstPaymentInterval = 10_000;
const firstPaymentWindow = 120_000;
const slowCheckInterval = 60_000;
function paymentCheckDelay(grant: StagingGrant, deadline: number, now: number) {
  if (grant.firstPaymentSyncUntil && grant.trialEndsAt) {
    const due =
      deadline -
      (Date.parse(grant.firstPaymentSyncUntil) - Date.parse(grant.trialEndsAt));
    if (grant.state === 'trial' && now < due) return due - now;
    return now - due < firstPaymentWindow
      ? firstPaymentInterval
      : slowCheckInterval;
  }
  if (grant.state !== 'trial') return;
  const remaining = deadline - now;
  // The daily timer will rearm long trials. Leave a second opportunity if
  // the first preflight was unavailable or had no verified schedule yet.
  if (remaining > 86400000 + slowCheckInterval) return;
  if (remaining > slowCheckInterval + firstPaymentInterval)
    return remaining - slowCheckInterval;
  if (remaining > 3 * firstPaymentInterval)
    return remaining - 2 * firstPaymentInterval;
}
class SyncPaused extends Error {
  constructor() {
    super('Sync is paused. You can keep editing.');
  }
}
const cacheWaitMessage =
  'The local sync storage is still opening. Finish any permission prompt, then retry.';
// Startup may recover a signed-out SDK cache under a verified device binding.
// A logged-in SDK must match the account, including after asynchronous reads.
async function cacheIdentity(
  db: ScratchtreeDatabase,
  account: string,
  requireLogin = false,
) {
  const { isLoggedIn, userId } = db.cloud.currentUser.getValue();
  if (requireLogin && !isLoggedIn) throw inactive();
  if (isLoggedIn && (!userId || (await libraryIdForUser(userId)) !== account))
    throw inactive();
  const check = () => {
    const current = db.cloud.currentUser.getValue();
    if (
      !db.isOpen() ||
      current.isLoggedIn !== isLoggedIn ||
      current.userId !== userId
    )
      throw inactive();
  };
  check();
  return check;
}
/** One local activation record decides which durable database is allowed to serve notes. */
export class PersistentSession {
  readonly repository: Repository;
  readonly auth: CloudAuthController;
  readonly sync: SyncPort;
  readonly billing?: StagingBillingPort;
  private readonly lifecycle = sessionWriteQueue();
  private readonly writes = sessionWriteQueue();
  private controller?: Controller;
  private repo!: DexieRepository;
  private readonly metadataAttempts = new MetadataAttempts();
  private engine!: SyncEngine;
  private stopPeerRecovery?: () => void;
  private peerRecoveries = 0;
  private candidate?: ScratchtreeDatabase;
  private opening?: {
    db: ScratchtreeDatabase;
    ready: Promise<unknown>;
    automaticSync: boolean;
    cacheOnly: boolean;
    abandoned: boolean;
  };
  private closed = false;
  private priorEpoch: string | null = null;
  // A controller can preserve several revisions before it publishes the replacement.
  private preservingSwitch?: { epoch: string; generation: number };
  private join: string | null = null;
  private automatic = false;
  private needsCacheReopen = false;
  private paused = false;
  private transportError: string | null = null;
  private expiredRecovery = false;
  private copyConflict = false;
  private copyResolved = false;
  private hasCopyArchives = false;
  private review?: object;
  private accountService?: ReturnType<typeof createStagingAccount>;
  private grant?: StagingGrant;
  private grantRequestedAtMonotonic?: number;
  private grantListeners = new Set<
    Parameters<StagingBillingPort['subscribe']>[0]
  >();
  private grantTimer?: ReturnType<typeof setTimeout>;
  private grantDeadline?: number;
  private paymentTimer?: ReturnType<typeof setTimeout>;
  private pausedCheckStart?: number;
  private statusEpoch?: string;
  private statusAccount?: string;
  private statusScope = {};
  private receiptState: SyncState = {
    state: 'local-only',
    lastConfirmed: null,
    detail: null,
    recoveries: 0,
  };
  private stopAuth: () => void;
  private syncState: SyncState = {
    state: 'local-only',
    lastConfirmed: null,
    detail: null,
    recoveries: 0,
  };
  private listeners = new Set<(s: SyncState) => void>();
  private constructor(
    private options: Options,
    private plain: ScratchtreeDatabase,
    private activation: Activation,
    private readonly joining?: Handoff,
  ) {
    if (options.accountUrl && !joining) {
      const service = createStagingAccount(options.accountUrl, options.fetch);
      this.accountService = service;
      this.billing = {
        environment: service.environment,
        subscribe: (listener) => {
          this.grantListeners.add(listener);
          listener(this.grant, this.grantRequestedAtMonotonic);
          return () => {
            this.grantListeners.delete(listener);
          };
        },
        refresh: () => this.lifecycle(() => this.refreshGrant(true)),
        resumeSetup: () => this.resumeSetup(),
        cancelEarly: (id) =>
          this.lifecycle(async () => {
            await this.restorePausedCache();
            const identity = this.identity(this.billingDatabase());
            if (
              !this.grant ||
              this.grant.subject !== identity.subject ||
              this.grant.earlyId !== id
            )
              throw inactive();
            await service.cancelEarly(identity, id);
            this.check();
            if (
              this.identity(this.billingDatabase()).subject !== identity.subject
            )
              throw inactive();
            await this.refreshGrant(true);
          }),
        checkout: (quote, stillEligible) =>
          this.paymentLink(
            'checkout',
            (identity) => service.checkout(identity, quote),
            () => {
              if (!stillEligible()) throw inactive();
            },
          ),
        manage: () =>
          this.paymentLink('manage', (identity) => service.manage(identity)),
      };
    }
    const host: AuthHost = {
      replyAddress: () => {
        if (
          this.closed ||
          this.expiredRecovery ||
          this.activation.mode !== 'attached' ||
          !this.repo?.db.cloudEnabled ||
          !this.repo.db.isOpen()
        )
          return;
        const user = this.repo.db.cloud.currentUser.getValue();
        return user.isLoggedIn ? user.email : undefined;
      },
      configured:
        !joining &&
        !!options.databaseUrl &&
        !!(options.accountUrl || options.accountCheckUrl),
      accountExists: options.accountCheckUrl
        ? createAccountPreflight(options.accountCheckUrl, options.fetch)
        : undefined,
      loginIntent: options.register ? 'register' : 'login',
      prepareSignIn: () => this.lifecycle(() => this.prepare()),
      cancelSignIn: () =>
        this.lifecycle(async () => {
          if (this.candidate) await this.cleanup();
          else this.abandonOpening();
        }),
      finishSignIn: () => this.finish(false),
      mergeNotes: () => this.finish(true),
      signOut: () => this.signOut(),
    };
    this.auth = new CloudAuthController(
      host,
      !joining && activation.mode === 'attached',
    );
    this.stopAuth = this.auth.subscribe(() => this.presentStatus());
    this.sync = {
      subscribe: (fn) => {
        this.listeners.add(fn);
        fn(this.syncState);
        return () => {
          this.listeners.delete(fn);
        };
      },
      retry: async () => {
        if (this.expiredRecovery) return;
        if (this.auth.state.phase === 'syncing') {
          this.auth.showSignIn();
          return;
        }
        const { mode, account } = this.activation;
        const binding = this.repo;
        const engine =
          mode === 'attached' && account
            ? await this.lifecycle(async () => {
                // Sign-out may have finished while this request waited for confirmation.
                if (
                  this.closed ||
                  this.activation.mode !== 'attached' ||
                  this.activation.account !== account ||
                  this.repo !== binding
                )
                  return null;
                if (
                  this.automatic &&
                  this.grantDeadline !== undefined &&
                  Date.now() >= this.grantDeadline
                )
                  this.pauseTransport();
                if (!this.automatic) await this.enableTransport(account);
                await this.bound(
                  this.repo.db.cloud.sync({ purpose: 'pull', wait: true }),
                  'Sync timed out.',
                );
                return this.engine;
              })
            : this.engine;
        await engine?.retry();
      },
      prepareCopyRecovery: (browser) => this.prepareCopyRecovery(browser),
      exportCopyArchives: (browser) => this.exportCopyArchives(browser),
      exportRecovery: () =>
        this.readRecovery((engine, epoch) =>
          engine.writeRecoveryInTurn(false, epoch),
        ),
      exportOverflow: async (displayed) => {
        await this.readRecovery(
          (engine, epoch) => engine.writeRecoveryInTurn(true, epoch),
          displayed ?? this.receiptState.overflow?.epoch,
        );
      },
      inspectOverflow: (displayed) =>
        this.readRecovery(
          (engine, epoch) => engine.inspectOverflowInTurn(epoch),
          displayed ?? this.receiptState.overflow?.epoch,
        ),
      purgeOverflow: (r) =>
        this.expiredRecovery
          ? Promise.reject(
              Error(
                'This expired cache is read-only. Export the full raw library.',
              ),
            )
          : this.engine.purgeOverflow(r),
    };
    const authority = bindSessionRepository({
      current: () => this.repo,
      writes: (work) =>
        this.writes(async () => {
          const result = await work();
          this.checkStorageEpoch();
          return result;
        }),
      closed: () => this.closed,
      recoveryOnly: () => this.expiredRecovery,
      preservingInput: () =>
        !!this.controller &&
        (this.priorEpoch !== null ||
          this.preservingSwitch?.generation ===
            this.controller.state.cacheGeneration),
      plainLocal: () => this.activation.mode === 'local',
      load: () => this.engine.loadWorkspace(),
      refresh: (buffers) => this.refresh(buffers),
    });
    this.repository =
      options.present?.(authority, () =>
        this.closed || this.expiredRecovery ? null : this.repo,
      ) ?? authority;
  }
  static async open(options: Options) {
    const make =
      options.createDatabase ?? ((opts) => new ScratchtreeDatabase(opts));
    let plain = make({ name: options.localName ?? 'scratchtree-local-v8' });
    let s: PersistentSession | undefined;
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(options.signal!.reason);
    });
    const initialize = async () => {
      options.signal?.throwIfAborted();
      await plain.open();
      options.signal?.throwIfAborted();
      // The activation and cloud cache form one profile. Recovery must never
      // log out, clear, or adopt the original profile's unconfirmed cache.
      const recoveryKey = 'startup-local-recovery';
      if (options.useLocalRecovery)
        await plain.device.put({ key: recoveryKey, value: true });
      options.signal?.throwIfAborted();
      if ((await plain.device.get(recoveryKey))?.value === true) {
        options.signal?.throwIfAborted();
        const localName = plain.name + '-recovery';
        plain.close();
        options = {
          ...options,
          localName,
          cloudName:
            (options.cloudName ?? 'scratchtree-cloud-v8') + '-recovery',
        };
        plain = make({ name: localName });
        await plain.open();
      }
      const pending = await pendingHandoff(plain);
      if (pending) {
        await options.beforeOpenCloudCache?.();
        options.signal?.throwIfAborted();
        const createCache =
          options.createDatabase ??
          ((opts: DatabaseOptions) => new Cache(opts));
        const Cache = options.createDatabase
          ? ScratchtreeDatabase
          : (await import('./database')).ScratchtreeDatabase;
        const cache = createCache({
          name: options.cloudName ?? 'scratchtree-cloud-v8',
          databaseUrl: options.databaseUrl,
          automaticSync: false,
          cacheOnly: true,
        });
        try {
          await cache.open();
          const check = await cacheIdentity(cache, pending.account);
          await settleHandoff(plain, cache, pending, check);
        } catch (error) {
          if (!(error instanceof LocalCopyConflict)) throw error;
          options.signal?.throwIfAborted();
          // Keep the durable joining fence intact. This instance can only
          // inspect the verified cache, never serve an editor or start sync.
          s = new PersistentSession(
            options,
            plain,
            {
              version: 1,
              mode: 'attached',
              account: pending.account,
              cleanupNeeded: false,
              baseline: null,
            },
            pending,
          );
          return s.openCopyRecovery(
            new DexieRepository(cache, options.files, pending.account),
          );
        } finally {
          if (!s?.repo || s.repo.db !== cache) cache.close();
        }
      }
      const a = await readActivation(plain);
      options.signal?.throwIfAborted();
      s = new PersistentSession(options, plain, a);
      if (a.mode === 'attached') {
        await options.beforeOpenCloudCache?.();
        options.signal?.throwIfAborted();
        const db = await s.cloud('startup');
        const cached = new DexieRepository(db, options.files, a.account!);
        const user = db.cloud.currentUser.getValue();
        const check = await cacheIdentity(db, a.account!);
        const expired =
          user.accessTokenExpiration !== undefined &&
          !(+user.accessTokenExpiration > Date.now());
        if (!user.isLoggedIn || expired) {
          // Expired credentials never unlock a different account. Preserve the previously
          // bound cache before asking for fresh OTP (including all unconfirmed edits).
          if (!(await db.libraries.get(a.account!)))
            throw Error('The saved shared library is unavailable.');
          try {
            await cached.loadWorkspace();
          } catch (error) {
            const assessment = await cached.assessView();
            if (
              assessment.kind !== 'shared-capacity' &&
              assessment.kind !== 'device-capacity' &&
              assessment.kind !== 'invalid-shared'
            )
              throw error;
            // No SDK sync, login, logout, or cache mutation in this recovery session.
            s.check();
            s.expiredRecovery = true;
            s.candidate = undefined;
            s.bind(cached);
            s.publish({
              state: 'needs-sync',
              lastConfirmed: null,
              recoveries: await db.recovery.count(),
              readOnlyRecovery: true,
              detail:
                assessment.kind === 'invalid-shared'
                  ? 'Sign-in expired and the shared notes contain invalid data. Export the full raw library for repair before signing in again.'
                  : 'Sign-in expired and these notes exceed local capacity. Export the full raw library for repair before signing in again.',
              overflow: {
                ...(assessment.kind === 'invalid-shared' && { invalid: true }),
                epoch: assessment.shared.epoch,
                items: assessment.shared.notes.length,
                correctable: false,
              },
            });
            return s;
          }
          // A still-logged-in account can use the SDK's normal refresh path
          // once we know its cache fits. A signed-out SDK needs a detached copy.
          if (!user.isLoggedIn) {
            const t = await cached.readTransfer(true);
            let detached: Activation;
            try {
              detached = await cached.detachCache(plain, t, a, check);
            } catch (error) {
              if (!(error instanceof LocalCopyConflict)) throw error;
              return s.openCopyRecovery(cached);
            }
            db.close();
            s.stopAuth();
            s.check();
            s = new PersistentSession(options, plain, detached);
            s.bind(new DexieRepository(plain, options.files));
            return s;
          }
        }
        s.check();
        s.bind(cached);
        s.candidate = undefined;
        // Serve the existing cache before transport setup. Reopen failure leaves every
        // Repository operation available; Retry can re-enable the network later.
        const session = s;
        void s
          .lifecycle(() => session.enableTransport(a.account!))
          .catch((error) => {
            if (session.closed || session.automatic) return;
            if (!session.grant) session.scheduleGrantCheck();
            session.paused = error instanceof SyncPaused;
            session.transportError = session.paused
              ? null
              : error instanceof Error && error.message === cacheWaitMessage
                ? cacheWaitMessage
                : 'Could not start sync. Retry when connected.';
            session.presentStatus();
          });
      } else {
        const local = new DexieRepository(
          plain,
          options.files,
          undefined,
          a.mode === 'local',
        );
        await local.settleLocalWrites();
        s.check();
        s.bind(local);
      }
      s.check();
      return s;
    };
    options.signal?.addEventListener('abort', abort);
    try {
      // A mounted route owns this startup; an entered platform call can
      // remain pending after Dexie closes, so explicitly release the caller.
      return await Promise.race([initialize(), cancelled]);
    } catch (error) {
      s?.close();
      plain.close();
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', abort);
    }
  }
  attachController(controller: Controller) {
    this.controller = controller;
    if (this.automatic && this.grant?.state === 'setup')
      void this.engine.retry('setup');
  }
  observeDesktopUpdateAccess(listener: (access: DesktopUpdateAccess) => void) {
    let previousAccount: string | null | undefined;
    let previousGrant: StagingGrant | undefined;
    let previousAutomatic: boolean | undefined;
    return this.sync.subscribe(() => {
      const account = this.desktopUpdateAccount();
      const grant = account ? this.grant : undefined;
      if (
        account === previousAccount &&
        grant === previousGrant &&
        this.automatic === previousAutomatic
      )
        return;
      previousAccount = account;
      previousGrant = grant;
      previousAutomatic = this.automatic;
      if (!account || !this.accountService) {
        listener(account ? { mode: 'alpha', account } : null);
        return;
      }
      let paidUntil: number | null = null;
      if (this.automatic && grant?.canSync && grant.automaticUpdates) {
        if (grant.state === 'lifetime') paidUntil = Infinity;
        else if (grant.state === 'paid') paidUntil = this.grantDeadline ?? null;
      }
      listener({ mode: 'billing', account, paidUntil });
    });
  }
  refreshDesktopUpdateAccess(account: string) {
    return this.lifecycle(async () => {
      if (!this.accountService || account !== this.desktopUpdateAccount())
        return;
      await this.refreshGrant();
    });
  }
  private desktopUpdateAccount() {
    // Keep watching the attached billing account if its coverage pauses transport.
    return !this.closed &&
      !this.expiredRecovery &&
      (this.automatic || !!this.accountService) &&
      this.activation.mode === 'attached' &&
      this.auth.state.phase === 'signed-in' &&
      this.auth.state.authenticated
      ? this.activation.account
      : null;
  }
  private check() {
    if (this.closed) throw Error('Session closed.');
  }
  private async bound<T>(promise: Promise<T>, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, rej) => {
          timer = setTimeout(
            () => rej(Error(message)),
            this.options.timeoutMs ?? 10000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  private async cloud(mode: 'startup' | 'manual' | 'automatic' | 'cache') {
    this.check();
    if (this.activation.mode !== 'attached') {
      const active = await readActivation(this.plain);
      if (
        active.mode !== this.activation.mode ||
        active.account !== this.activation.account
      )
        throw inactive();
      this.check();
    }
    const automaticSync = mode === 'automatic';
    const cacheOnly =
      mode === 'cache' || (mode === 'startup' && !!this.accountService);
    if (!this.opening) {
      const opts = {
        name: this.options.cloudName ?? 'scratchtree-cloud-v8',
        databaseUrl: this.options.databaseUrl,
        automaticSync,
        ...(cacheOnly && { cacheOnly: true }),
      };
      const make = this.options.createDatabase;
      const CloudDatabase = make
        ? null
        : (await import('./database')).ScratchtreeDatabase;
      this.check();
      if (!this.opening) {
        const db = make?.(opts) ?? new CloudDatabase!(opts);
        const ready = db.open();
        this.opening = {
          db,
          automaticSync,
          cacheOnly,
          ready,
          abandoned: false,
        };
        void ready.catch(() => {
          if (this.opening?.db === db) {
            this.opening = undefined;
            db.close();
          }
        });
      }
    }
    const opening = this.opening;
    if (
      opening.automaticSync !== automaticSync ||
      opening.cacheOnly !== cacheOnly
    )
      throw inactive();
    opening.abandoned = false;
    // Startup waits for the cache to settle. Route disposal aborts the Session open.
    if (mode === 'startup') await opening.ready;
    else {
      try {
        await this.bound(opening.ready, cacheWaitMessage);
      } catch (error) {
        // An idle automatic connection must not start serving transport
        // unchecked when a timed-out caller is no longer there to bind it.
        if (automaticSync && this.opening === opening) this.abandonOpening();
        throw error;
      }
    }
    this.check();
    if (this.opening !== opening || opening.abandoned) throw inactive();
    this.opening = undefined;
    this.candidate = opening.db;
    return opening.db;
  }
  private abandonOpening() {
    const opening = this.opening;
    if (!opening || opening.abandoned) return;
    // Let the entered SDK ready handler drain. Only the same, still-abandoned
    // opening may be disposed; a newer explicit retry can claim it meanwhile.
    opening.abandoned = true;
    void opening.ready.then(
      () => {
        if (this.opening === opening && opening.abandoned) {
          this.opening = undefined;
          opening.db.close();
        }
      },
      () => {},
    );
  }
  private async requireUser(db: ScratchtreeDatabase, expected: string | null) {
    const u = db.cloud.currentUser.getValue();
    if (!u.isLoggedIn || !u.userId)
      throw Error('The saved sign-in is unavailable.');
    const account = await libraryIdForUser(u.userId);
    if (expected && account !== expected)
      throw Error(
        'These notes belong to another account. Sign out and use the original account.',
      );
    return account;
  }
  private identity(db: ScratchtreeDatabase, checkAction?: () => void) {
    const user = db.cloud.currentUser.getValue();
    if (!user.isLoggedIn || !user.userId || !user.accessToken)
      throw new Error('Your saved sign-in could not be verified.');
    const activation = this.activation;
    const subject = user.userId;
    const refreshToken = user.refreshToken;
    const checkBinding = () => {
      this.check();
      const current = db.cloud.currentUser.getValue();
      if (
        !db.isOpen() ||
        this.activation !== activation ||
        !current.isLoggedIn ||
        current.userId !== subject ||
        current.refreshToken !== refreshToken
      )
        throw inactive();
      checkAction?.();
    };
    return {
      subject,
      checkBinding,
      token: user.accessToken,
      expiresAt: user.accessTokenExpiration?.getTime(),
      renew: (signal: AbortSignal) => {
        checkBinding();
        return renewAccountToken(
          this.options.databaseUrl,
          user,
          checkBinding,
          signal,
          this.options.fetch ?? fetch,
        );
      },
    };
  }
  private paymentLink(
    action: 'checkout' | 'manage',
    request: (
      identity: ReturnType<PersistentSession['identity']>,
    ) => Promise<string>,
    checkAction?: () => void,
  ) {
    const grant = this.grant;
    return this.lifecycle(async () => {
      await this.restorePausedCache();
      // Recheck the storage sample on dispatch, including after token renewal.
      const identity = this.identity(this.billingDatabase(), checkAction);
      const current = this.grant;
      // A background status check may have returned an equivalent reservation
      // while Manage waited in the queue. Checkout still needs the exact quote.
      const sameReservation =
        action === 'manage' &&
        grant?.canManage &&
        current?.canManage &&
        grant.earlyId &&
        grant.earlyId === current.earlyId &&
        grant.subject === current.subject &&
        grant.version === current.version &&
        grant.state === current.state &&
        grant.earlyStatus === current.earlyStatus;
      if (
        !grant ||
        (!sameReservation && current !== grant) ||
        grant.subject !== identity.subject
      )
        throw inactive();
      const url = await request(identity);
      if (this.grant !== current) throw inactive();
      return url;
    });
  }
  private billingDatabase() {
    this.check();
    const db =
      this.activation.mode === 'attached' ? this.repo.db : this.candidate;
    if (!this.auth.state.authenticated || !db?.isOpen())
      throw new Error('Sign in to manage your account.');
    return db;
  }
  private setGrant(
    grant?: StagingGrant,
    requestedAt = Date.now(),
    requestedAtMonotonic = performance.now(),
  ) {
    // A failed provider read cannot supersede a confirmed decline for this attempt.
    if (
      grant?.earlyStatus === 'unknown' &&
      grant.earlyId &&
      this.grant?.earlyStatus === 'failed' &&
      this.grant.earlyId === grant.earlyId &&
      this.grant.subject === grant.subject
    ) {
      grant = { ...grant, earlyStatus: 'failed' };
    }
    this.grant = grant;
    this.grantRequestedAtMonotonic = requestedAtMonotonic;
    const syncUntil = grant?.firstPaymentSyncUntil ?? grant?.accessUntil;
    this.grantDeadline =
      grant && syncUntil
        ? requestedAt + Date.parse(syncUntil) - Date.parse(grant.serverTime)
        : undefined;
    this.scheduleGrantCheck();
    for (const listener of this.grantListeners)
      listener(grant, requestedAtMonotonic);
    this.presentStatus();
  }
  private scheduleGrantCheck() {
    clearTimeout(this.grantTimer);
    clearTimeout(this.paymentTimer);
    if (this.automatic || this.activation.mode !== 'attached')
      this.pausedCheckStart = undefined;
    const grant = this.grant;
    const deadline = this.grantDeadline;
    const account = this.activation.account;
    if (
      this.closed ||
      !this.accountService ||
      this.activation.mode !== 'attached' ||
      !account
    )
      return;
    const current = () =>
      !this.closed &&
      this.grant === grant &&
      this.activation.mode === 'attached' &&
      this.activation.account === account;

    const recheck = () => {
      void this.lifecycle(async () => {
        if (!current() || this.automatic) return;
        await this.refreshGrant();
      }).catch((error) => {
        if (!current() || this.automatic) return;
        this.paused = false;
        this.scheduleGrantCheck();
        this.transportError =
          this.needsCacheReopen && error instanceof Error
            ? error.message
            : 'Could not check sync access. Your work is retained.';
        this.presentStatus();
      });
    };
    if (!this.automatic) {
      // An offline startup may have no grant, and another device can subscribe
      // while we still hold the original trial. Keep the timer through a paid
      // response until the transport actually reopens.
      if (
        grant &&
        !checkingFirstPayment(grant) &&
        grant.state !== 'trial' &&
        grant.state !== 'paid'
      )
        return;
      const now = Date.now();
      this.pausedCheckStart ??= Math.min(now, deadline ?? now);
      const elapsed = now - this.pausedCheckStart;
      this.grantTimer = setTimeout(
        recheck,
        elapsed < firstPaymentWindow ? firstPaymentInterval : slowCheckInterval,
      );
      return;
    }
    if (!grant?.canSync || deadline === undefined) return;
    // Check near the end of a trial even when a different device subscribed.
    // The hard stop below remains armed independently of any in-flight read.
    const delay = paymentCheckDelay(grant, deadline, Date.now());
    if (delay !== undefined) {
      this.paymentTimer = setTimeout(() => {
        void this.lifecycle(async () => {
          if (!current() || !this.automatic || Date.now() >= deadline) return;
          await this.refreshGrant();
        }).catch(() => {
          if (current() && this.automatic) this.scheduleGrantCheck();
        });
      }, delay);
    }
    const wait = Math.min(86400000, Math.max(0, deadline - Date.now()));
    this.grantTimer = setTimeout(() => {
      if (!current() || !this.automatic) return;
      if (Date.now() < deadline) {
        this.scheduleGrantCheck();
        return;
      }
      // Close before waiting on the lifecycle queue or IndexedDB. Both may
      // be busy or fail while the old SDK client would otherwise keep syncing.
      this.pauseTransport();
      recheck();
    }, wait);
  }
  private pauseTransport() {
    this.automatic = false;
    this.needsCacheReopen = true;
    this.paused = true;
    this.engine.close();
    this.repo.close();
    this.transportError = null;
    this.presentStatus();
  }
  private async restorePausedCache() {
    if (!this.needsCacheReopen) return;
    this.check();
    try {
      await this.rebindTransport(this.activation.account!, false);
    } catch (cause) {
      this.transportError =
        'Could not reopen your saved notes. Your work is retained.';
      this.presentStatus();
      throw Error(this.transportError, {
        cause,
      });
    }
    this.transportError = null;
    this.presentStatus();
  }
  private openCopyRecovery(repo: DexieRepository) {
    this.check();
    this.expiredRecovery = true;
    this.copyConflict = true;
    this.candidate = undefined;
    this.bind(repo);
    this.publish({
      state: 'needs-sync',
      lastConfirmed: null,
      recoveries: 0,
      readOnlyRecovery: true,
      detail: null,
    });
    return this;
  }

  // Bind both reads and the later explicit decision to this exact account
  // and repository. A signed-out SDK cache is readable only through the
  // existing read-only startup recovery path.
  private async copyBinding() {
    const activation = this.activation;
    const account = await copyAccount(this.plain, activation);
    const repo = this.repo;
    const cache = repo.db;
    const attached = activation.mode === 'attached';
    if (
      !account ||
      this.needsCacheReopen ||
      this.closed ||
      (attached &&
        (repo.libraryId !== account ||
          (!cache.cloud.currentUser.getValue().isLoggedIn &&
            !this.expiredRecovery)))
    )
      throw inactive();
    const verifyIdentity = attached
      ? await cacheIdentity(cache, account)
      : undefined;
    const check = () => {
      verifyIdentity?.();
      if (
        this.closed ||
        !cache.isOpen() ||
        this.repo !== repo ||
        this.activation !== activation ||
        (!attached && this.auth.state.phase !== 'signed-out')
      )
        throw inactive();
    };
    check();
    return { plain: this.plain, cache, account, joining: this.joining, check };
  }

  private async prepareCopyRecovery(browser: boolean) {
    if (!this.copyConflict) throw inactive();
    const review = {};
    this.review = review;
    const binding = await this.copyBinding();
    if (!this.expiredRecovery) await this.flush();
    const check = () => {
      binding.check();
      if (this.review !== review || !this.copyConflict) throw inactive();
    };
    const active = this.activation;
    const inspect = (proof?: Parameters<typeof inspectCopies>[1]) =>
      this.lifecycle(() =>
        this.writes(async () => {
          check();
          if (active.mode === 'attached')
            return inspectCopies({ ...binding, check }, proof);
          if (!active.cleanupNeeded) throw inactive();
          // Only a user-requested export or archive can open the retained cache
          // while signed out. Never construct transport or reuse this connection.
          const cache = await this.cloud('cache');
          try {
            const identity = await cacheIdentity(cache, binding.account);
            return await inspectCopies(
              {
                ...binding,
                cache,
                detached: active,
                check() {
                  check();
                  identity();
                },
              },
              proof,
            );
          } finally {
            cache.close();
            if (this.candidate === cache) this.candidate = undefined;
          }
        }),
      );
    const { copy, proof } = await inspect();
    check();
    const result = await exportCopies(
      this.options.files,
      browser,
      recoveryChunks(copy),
      check,
    );
    if (!result) return null;
    check();
    return {
      ...result,
      archive: async () => {
        check();
        if (!this.expiredRecovery) await this.flush();
        await inspect(proof);
        check();
        this.review = undefined;
        this.copyConflict = false;
        this.copyResolved = true;
        this.hasCopyArchives = !this.joining;
        this.presentStatus();
      },
    };
  }

  private async exportCopyArchives(browser: boolean) {
    const { check } = await this.copyBinding();
    const activation = this.activation;
    const keys = await copyArchives(this.plain, activation);
    check();
    return exportCopies(
      this.options.files,
      browser,
      archiveChunks(this.plain, activation, keys),
      check,
    );
  }

  private readRecovery<T>(
    read: (engine: SyncEngine, epoch: string) => Promise<T>,
    displayed?: string,
  ) {
    const activation = this.activation;
    const { libraryId, viewEpoch } = this.repo;
    // A displayed overflow may describe a view that the editor cannot adopt.
    // Otherwise bind the request to the durable pointer before entering the queue.
    const pointer =
      displayed !== undefined
        ? Promise.resolve(displayed)
        : this.needsCacheReopen
          ? undefined
          : this.repo.db.libraries.get(libraryId).then(
              (row) => row?.epoch,
              () => undefined,
            );
    return this.lifecycle(async () => {
      const epoch = await pointer;
      if (pointer && !epoch)
        throw Error('The library is unavailable. Retry recovery.');
      if (
        this.closed ||
        this.activation !== activation ||
        this.repo.libraryId !== libraryId ||
        (viewEpoch !== null && this.repo.viewEpoch !== viewEpoch)
      )
        throw inactive();
      if (!this.needsCacheReopen) {
        if (!epoch) throw inactive();
        return read(this.engine, epoch);
      }

      // Recovery must remain available when a paused cache cannot pass normal
      // adoption. Never start observers, publish this binding, or enable sync.
      const { account, mode } = activation;
      if (mode !== 'attached' || account !== libraryId) throw inactive();
      const db = await this.cloud('cache');
      let reader: SyncEngine | undefined;
      try {
        await this.requireUser(db, account);
        this.check();
        reader = new SyncEngine({
          db,
          repository: new DexieRepository(db, this.options.files, account),
          files: this.options.files,
          serialize: this.lifecycle,
          onInvalidation: () => {},
          confirmServer: false,
          peerBuffers: async () => {
            const buffers = await readPeerBuffers(this.plain, account, mode);
            this.check();
            return buffers;
          },
        });
        // Without a displayed result or an open cache the first durable
        // observation is here. The recovery read rechecks it transactionally.
        const observed = epoch ?? (await db.libraries.get(libraryId))?.epoch;
        if (!observed)
          throw Error('The library is unavailable. Retry recovery.');
        const result = await read(reader, observed);
        this.check();
        return result;
      } finally {
        reader?.close();
        if (this.candidate === db) this.candidate = undefined;
        db.close();
      }
    });
  }
  private async requestGrant(
    db: ScratchtreeDatabase,
    account: string | null,
    refreshSubscription = false,
  ) {
    const identity = this.identity(db);
    const requestedAt = Date.now();
    const requestedAtMonotonic = performance.now();
    const grant = await this.accountService!.status(
      identity,
      refreshSubscription,
    );
    this.check();
    await this.requireUser(db, account);
    if (this.identity(db).subject !== identity.subject) throw inactive();
    const pause = !grant.canSync && this.automatic;
    if (pause) this.pauseTransport();
    this.setGrant(grant, requestedAt, requestedAtMonotonic);
    if (pause) await this.restorePausedCache();
    return grant;
  }
  private async refreshGrant(refreshSubscription = false) {
    this.check();
    await this.restorePausedCache();
    await this.options.prepareTransport?.();
    const account = this.activation.account;
    const grant = await this.requestGrant(
      this.billingDatabase(),
      account,
      refreshSubscription,
    );
    if (this.activation.mode !== 'attached' || !account) return;
    if (grant.canSync && !this.automatic) await this.enableTransport(account);
    else if (!grant.canSync) {
      this.transportError = null;
      this.presentStatus();
    }
  }
  private async resumeSetup() {
    const retrySignIn = await this.lifecycle(async () => {
      this.check();
      await this.restorePausedCache();
      await this.options.prepareTransport?.();
      const db = this.billingDatabase();
      const account = this.activation.account;
      const identity = this.identity(db);
      const requestedAt = Date.now();
      const requestedAtMonotonic = performance.now();
      const grant = await this.accountService!.resumeSetup(identity);
      this.check();
      await this.requireUser(db, account);
      if (
        this.billingDatabase() !== db ||
        this.identity(db).subject !== identity.subject
      )
        throw inactive();
      if (grant.state !== 'setup' || !grant.canSync)
        throw new Error('Sync setup could not restart. Your work is retained.');
      this.setGrant(grant, requestedAt, requestedAtMonotonic);
      if (this.activation.mode === 'attached') {
        await this.enableTransport(account!);
        return false;
      }
      return true;
    });
    if (retrySignIn && !this.closed) await this.auth.retrySync();
  }
  private async checkAccess(db: ScratchtreeDatabase, account: string) {
    if (!this.accountService) return;
    const grant = await this.requestGrant(db, account);
    if (!grant.canSync) throw new SyncPaused();
  }
  private async confirmAccess(
    repo: DexieRepository,
    epoch: string,
    signal: AbortSignal,
  ) {
    if (this.grant?.state !== 'setup') return;
    const checkReady = () => {
      if (
        this.repo !== repo ||
        this.closed ||
        this.priorEpoch !== null ||
        !this.controller?.state.loaded ||
        repo.viewEpoch !== epoch
      )
        throw new Error('Open your notes before starting the trial.');
    };
    checkReady();
    const identity = this.identity(repo.db, checkReady);
    const requestedAt = Date.now();
    const requestedAtMonotonic = performance.now();
    const grant = await this.accountService!.ready(
      identity,
      {
        libraryId: repo.libraryId,
        epoch,
      },
      signal,
    );
    signal.throwIfAborted();
    this.check();
    if (this.repo !== repo || repo.viewEpoch !== epoch) throw inactive();
    if (grant.state === 'setup' || !grant.canSync)
      throw new Error('Could not confirm the trial. Your work is retained.');
    this.setGrant(grant, requestedAt, requestedAtMonotonic);
  }
  private async mark(next: Activation) {
    this.check();
    await setActivation(this.plain, next, this.activation);
    this.activation = next;
  }
  private async prepare() {
    this.check();
    if (this.activation.mode === 'attached') throw inactive();
    await this.options.prepareTransport?.();
    this.check();
    if (this.activation.cleanupNeeded) await this.cleanup();
    if (this.accountService) {
      const cached = await this.cloud('cache');
      try {
        if (
          cached.cloud.currentUser.getValue().isLoggedIn ||
          (
            await Promise.all(
              [
                cached.libraries,
                cached.notes,
                cached.orders,
                cached.purges,
                cached.witnesses,
                cached.pending,
              ].map((table) => table.count()),
            )
          ).some(Boolean)
        )
          throw new Error(
            'Previously saved sync data must be recovered before another sign-in.',
          );
      } finally {
        cached.close();
        this.candidate = undefined;
      }
    }
    const db = await this.cloud('manual');
    // No credentials can be created until we hand the ready API to login.
    try {
      await this.mark({ ...this.activation, cleanupNeeded: true });
    } catch (error) {
      db.close();
      this.candidate = undefined;
      throw error;
    }
    if (db.cloud.currentUser.getValue().isLoggedIn)
      throw Error('Finish the previous sign-out before signing in.');
    return db.cloud;
  }
  private async logoutCache(
    db: ScratchtreeDatabase,
    receipt: CacheCleanup | null,
  ) {
    const timeout =
      'Previous sign-out still needs cleanup. Retry when connected.';
    const account =
      receipt?.account ?? (await copyAccount(this.plain, this.activation));
    const verify = account ? await cacheIdentity(db, account) : undefined;
    const tables = cacheTables(db);
    // The pinned addon's public logout starts a nested read/write transaction
    // on Dexie's vip connection. Keep the comparison and clear in that same
    // transaction. Await the anonymous login observer only after it commits.
    const { done } = await db.vip.transaction('rw', db.tables, async (tx) => {
      const counts = await Promise.all(
        tables.map((table) => tx.table(table.name).count()),
      );
      const empty = counts.every((count) => count === 0);
      const signedIn = !!db.cloud.currentUser.getValue().isLoggedIn;
      if (empty && !signedIn) return { done: Promise.resolve() };
      // Login itself can trigger a pull before the application gets control.
      // Never infer ownership from the current SDK identity alone.
      if (!empty && !account) throw new CacheChanged();
      if (receipt) {
        if (
          receipt.signedIn !== signedIn ||
          receipt.epoch !==
            ((await tx.table(db.libraries.name).get(receipt.account))?.epoch ??
              null) ||
          receipt.source !== (await cacheSource(db, tx, receipt.account))
        )
          throw new CacheChanged();
      } else if (
        !empty &&
        (this.activation.mode === 'detached' ||
          (await tx.table(db.drafts.name).count()) ||
          (await tx.table(db.pending.name).count()) ||
          (await tx.table(db.recovery.name).count()) ||
          (await tx
            .table(db.device.name)
            .where('key')
            .startsWith(LOCAL_INPUT_PREFIX)
            .count()) ||
          (await tx
            .table(db.device.name)
            .where('key')
            .startsWith('draft-recovery:[')
            .count()) ||
          (await tx
            .table(db.device.name)
            .where('key')
            .startsWith('raw-buffer:')
            .count()))
      ) {
        // Earlier builds could leave an interrupted sign-out without a proof.
        throw new CacheChanged();
      }
      if (!receipt && account && !empty) {
        // A partial first pull has no active library to compare against.
        // Require the reviewed archive before clearing these shared rows.
        const copy = await inspectCache(db, tx, account);
        if (copy.partialPull) throw new CacheChanged();
      }
      this.check();
      verify?.();
      const done = db.cloud.logout({ force: true });
      // An abort can reject both the outer transaction and the SDK promise.
      void done.catch(() => {});
      return { done };
    });
    if (db.cloud.options?.databaseUrl) {
      await this.bound(done, timeout);
      return;
    }
    // A cache-only logout can clear successfully and then wait for a pull.
    // Observe its durable result without opening transport.
    let stop = () => {};
    const cleared = new Promise<void>((resolve, reject) => {
      let anonymous = !db.cloud.currentUser.getValue().isLoggedIn,
        empty = false;
      const check = () => {
        if (anonymous && empty) resolve();
      };
      const user = db.cloud.currentUser.subscribe((next) => {
        anonymous = !next.isLoggedIn;
        check();
      });
      const rows = liveQuery(async () =>
        (await Promise.all(tables.map((table) => table.count()))).every(
          (count) => count === 0,
        ),
      ).subscribe({
        next(value) {
          empty = value;
          check();
        },
        error: reject,
      });
      stop = () => {
        user.unsubscribe();
        rows.unsubscribe();
      };
    });
    try {
      const logout = done.then(() => cleared);
      await this.bound(Promise.race([logout, cleared]), timeout);
    } finally {
      stop();
    }
  }
  private async cleanup() {
    if (this.activation.mode === 'attached')
      throw Error('Protect the local library before signing out.');
    if (this.accountService && this.candidate?.cloud.options?.databaseUrl) {
      this.candidate.close();
      this.candidate = undefined;
    }
    const db = this.candidate?.isOpen()
      ? this.candidate
      : await this.cloud(this.accountService ? 'cache' : 'manual');
    try {
      const active = this.activation;
      const receipt = await cleanupReceipt(this.plain, active);
      if (
        active.mode === 'local' &&
        !receipt &&
        !(await copyAccount(this.plain, active)) &&
        db.cloud.currentUser.getValue().isLoggedIn
      ) {
        // A process may have stopped after the first SDK pull and before
        // finishSignIn. Recover only a verified private library binding.
        const account = await this.requireUser(db, null);
        const check = await cacheIdentity(db, account, true);
        const matched = await db.transaction(
          'r',
          cacheTables(db),
          async (tx) => (await inspectCache(db, tx, account)).verifiedCandidate,
        );
        check();
        this.check();
        if (matched) await bindCandidate(this.plain, account);
        check();
      }
      this.check();
      await this.logoutCache(db, receipt);
      if (db.cloud.currentUser.getValue().isLoggedIn)
        throw Error('Sign-out has not finished.');
      const next = { ...active, cleanupNeeded: false };
      await this.plain.transaction('rw', this.plain.device, async () => {
        this.check();
        if (
          this.activation !== active ||
          JSON.stringify(await cleanupReceipt(this.plain, active)) !==
            JSON.stringify(receipt)
        )
          throw inactive();
        await setActivation(this.plain, next, active);
        if (receipt) await this.plain.device.delete(cacheCleanupKey);
      });
      this.activation = next;
      if (next.mode === 'local') this.hasCopyArchives = false;
      this.copyConflict = false;
      this.copyResolved = false;
      this.presentStatus();
    } catch (error) {
      if (
        error instanceof CacheChanged &&
        (await copyAccount(this.plain, this.activation))
      ) {
        this.copyConflict = true;
        this.copyResolved = false;
        this.presentStatus();
      }
      throw error;
    } finally {
      db.close();
      this.candidate = undefined;
    }
  }
  private async flush() {
    if (this.controller && !(await this.controller.flush()))
      throw Error('Save your current input before switching notes.');
  }
  private async signOut() {
    if (this.expiredRecovery)
      throw Error(
        'Export the full raw library before repairing this expired cache.',
      );
    await this.flush();
    const account = this.activation.account;
    await this.lifecycle(async () => {
      this.check();
      if (this.activation.account !== account) throw inactive();
      await this.restorePausedCache();
      // Drain SDK startup before logout. An attached view owns a separate
      // transport candidate; an authenticated, unadopted view needs its
      // controlled connection to finish the actual logout.
      if (this.opening?.automaticSync) {
        const spare = await this.cloud('automatic');
        spare.close();
        this.candidate = undefined;
      } else if (
        this.activation.mode !== 'attached' &&
        this.activation.cleanupNeeded &&
        !this.candidate?.isOpen()
      ) {
        await this.cloud(this.accountService ? 'cache' : 'manual');
      }
      const leaving = this.repo;
      if (this.activation.mode === 'attached') {
        await this.writes(async () => {
          if (this.repo !== leaving) throw inactive();
          const check = await cacheIdentity(
            leaving.db,
            this.activation.account!,
          );
          const t = await leaving.readTransfer(true);
          let a: Activation;
          try {
            a = await leaving.detachCache(
              this.plain,
              t,
              this.activation,
              check,
            );
          } catch (error) {
            if (error instanceof LocalCopyConflict) {
              this.copyConflict = true;
              this.copyResolved = false;
              this.presentStatus();
            }
            throw error;
          }
          this.copyConflict = false;
          this.copyResolved = false;
          this.activation = a;
          this.automatic = false;
          this.candidate = leaving.db;
          const local = new DexieRepository(this.plain, this.options.files);
          local.bindTransferredEpoch(t.epoch);
          this.adoptView(local, t.epoch);
        });
      }
      if (this.activation.cleanupNeeded)
        try {
          await this.cleanup();
        } catch {
          /* The durable marker blocks reuse until explicit cleanup succeeds. */
        }
      this.setGrant();
      this.join = null;
    });
    // The durable detached marker is authoritative even if a later view refresh needs retry.
    void this.refreshController().catch(() =>
      this.publish({
        ...this.receiptState,
        detail: 'Refresh your local notes to continue.',
      }),
    );
  }
  private async finish(
    consented: boolean,
  ): Promise<NonNullable<AuthState['join']> | null> {
    await this.flush();
    const result = await this.lifecycle(async () => {
      this.check();
      if (this.activation.mode === 'attached') {
        await this.enableTransport(this.activation.account!);
        return null;
      }
      let db = this.candidate;
      if (!db?.isOpen())
        db = await this.cloud(this.accountService ? 'cache' : 'manual');
      const account = await this.requireUser(db, this.activation.account);
      if (this.activation.mode === 'local') {
        const check = await cacheIdentity(db, account, true);
        await bindCandidate(this.plain, account);
        check();
      }
      await this.checkAccess(db, account);
      // Reopen after the first authenticated sync. Fresh services learn public primary-key
      // metadata on a real subsequent write; a no-change sync cannot register that schema.
      db.close();
      this.candidate = undefined;
      db = await this.cloud('manual');
      await this.requireUser(db, account);
      const identity = await cacheIdentity(db, account, true);
      const check = () => {
        this.check();
        identity();
      };
      await this.bound(
        db.cloud.sync({ purpose: 'pull', wait: true }),
        'Could not retrieve synced notes. Retry when connected.',
      );
      const localRepo = this.repo;
      const outcome = await this.writes(async () => {
        this.check();
        check();
        if (this.repo !== localRepo) throw inactive();
        const local = await localRepo.readTransfer(),
          pointer = await db.libraries.get(account);
        const repo = new DexieRepository(db, this.options.files, account);
        let remote = null;
        if (pointer) {
          await repo.loadWorkspace();
          remote = await repo.readTransfer(true);
        }
        const expectedCache =
          remote?.cacheSource ??
          (await db.transaction('r', cacheTables(db), async (tx) => {
            if (await db.libraries.get(account)) throw new CacheChanged();
            // A first pull can bring shared rows before their active pointer.
            // Keep the original library until a retry can identify the peer's
            // library and request merge consent, or recovery archives the copy.
            const copy = await inspectCache(db, tx, account);
            if (copy.partialPull)
              throw Error(
                'The synced library is incomplete. Your local notes are unchanged. Retry sync in a moment.',
              );
            return copy.source;
          }));
        // A newly pulled account should contain shared data only. Never
        // overwrite a previously active editor's unresolved local branches.
        if (
          (await db.drafts.count()) ||
          (await db.pending.count()) ||
          (await db.recovery.count()) ||
          (await db.device
            .where('key')
            .startsWith(LOCAL_INPUT_PREFIX)
            .count()) ||
          (await db.device
            .where('key')
            .startsWith('draft-recovery:[')
            .count()) ||
          (await db.device.where('key').startsWith('raw-buffer:').count())
        )
          throw new CacheChanged();
        const preview = {
          localNotes: local.backup.library.items.length,
          cloudNotes: remote?.backup.library.items.length ?? 0,
        };
        if (
          !this.activation.baseline &&
          remote &&
          (local.backup.library.items.length ||
            local.backup.device.drafts.length ||
            hasGroupData(local.backup.library) ||
            local.backup.library.purgedIds.length) &&
          (remote.backup.library.items.length ||
            hasGroupData(remote.backup.library) ||
            remote.backup.library.purgedIds.length)
        ) {
          const signature = await digest([
            account,
            local.epoch,
            local.backup.library,
            local.backup.device,
            remote.epoch,
            remote.backup.library,
          ]);
          check();
          if (!consented || signature !== this.join) {
            this.join = signature;
            return { preview };
          }
          await this.options.files.writeSafety(JSON.stringify(local.backup));
        }
        check();
        const { transfer, admitted, seeded } = reconcileTransfer(
          local,
          remote,
          this.activation.baseline,
          account,
        );
        if (seeded && this.options.guardStagingSeed)
          checkStagingSeed(account, transfer);
        const installCache = (handoff?: Handoff) =>
          repo.adoptTransfer(
            remote
              ? { epoch: remote.epoch, library: remote.backup.library }
              : null,
            transfer,
            // Fresh seeding writes the complete captured snapshot. Any remaining
            // never-bound intents lacked a proven local completion at startup.
            this.activation.mode === 'local' ? [] : admitted,
            handoff,
            check,
            expectedCache,
          );
        // Only the final plain marker permits future attached opens.
        this.check();
        const attached: Activation = {
          version: 1,
          mode: 'attached',
          cleanupNeeded: false,
          account,
          baseline: null,
        };
        await localRepo.finishTransfer(
          local,
          attached,
          db,
          transfer.epoch,
          installCache,
          check,
          this.activation,
        );
        this.activation = attached;
        check();
        this.candidate = undefined;
        this.adoptView(repo, local.epoch);
        this.join = null;
        return { preview: null };
      });
      if (outcome.preview) return outcome.preview;
      // Reopen using public SDK configuration so future writes and remote changes sync automatically.
      await this.enableTransport(account);
      return null;
    });
    if (!result) {
      await this.refreshController();
      if (this.grant?.state === 'setup') void this.engine.retry('setup');
    }
    return result;
  }
  private async enableTransport(account: string) {
    await this.restorePausedCache();
    if (this.automatic) return;
    await this.options.prepareTransport?.();
    this.check();
    if (
      this.accountService &&
      (!this.grant?.canSync ||
        (this.grantDeadline !== undefined && Date.now() >= this.grantDeadline))
    )
      await this.checkAccess(this.repo.db, account);
    if (this.grantDeadline !== undefined && Date.now() >= this.grantDeadline)
      throw new SyncPaused();
    await this.rebindTransport(account, true);
  }
  private async rebindTransport(account: string, automatic: boolean) {
    if (
      this.activation.mode !== 'attached' ||
      this.activation.account !== account
    )
      throw inactive();
    const old = this.repo;
    const db = await this.cloud(automatic ? 'automatic' : 'cache');
    try {
      await this.requireUser(db, account);
      await this.writes(async () => {
        this.check();
        if (this.repo !== old) throw inactive();
        const repo = new DexieRepository(db, this.options.files, account);
        const previousEpoch = old.viewEpoch;
        await repo.loadWorkspace();
        if (
          previousEpoch &&
          previousEpoch !== repo.viewEpoch &&
          !this.priorEpoch
        ) {
          const preserving = this.preservingSwitch;
          this.priorEpoch =
            preserving &&
            preserving.generation === this.controller?.state.cacheGeneration
              ? preserving.epoch
              : previousEpoch;
        }
        this.automatic = automatic;
        this.needsCacheReopen = false;
        this.transportError = null;
        this.bind(repo);
        this.scheduleGrantCheck();
        this.candidate = undefined;
        old.close();
      });
      // A cold cache may already be visible when automatic transport opens.
      // Refresh its page against the new binding even if no rows changed.
      // A sign-in adoption has its own awaited refresh outside the lifecycle.
      if (this.options.present && !this.priorEpoch && this.controller)
        void this.refreshController().catch(() => this.presentStatus());
    } catch (error) {
      db.close();
      this.candidate = undefined;
      throw error;
    }
  }
  private adoptView(repo: DexieRepository, prior: string) {
    this.priorEpoch = prior;
    this.preservingSwitch = undefined;
    this.bind(repo);
  }
  private async pullOnReturn(db: ScratchtreeDatabase, subject: string) {
    const user = db.cloud.currentUser.getValue();
    const now = Date.now();
    const pull = () => db.cloud.sync({ purpose: 'pull', wait: true });
    const timeout = 'Sync timed out.';
    if (
      !user.accessTokenExpiration ||
      +user.accessTokenExpiration > now ||
      !refreshCredentials(user, now)
    ) {
      await this.bound(pull(), timeout);
      return;
    }
    // Dexie publishes the renewed login and completed pull through independent
    // observables. Give both the same deadline and release on rejection.
    let finish!: () => void;
    const renewed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const subscription = db.cloud.currentUser.subscribe((next) => {
      if (
        !next.isLoggedIn ||
        next.userId !== subject ||
        (next.accessToken &&
          next.accessTokenExpiration &&
          +next.accessTokenExpiration > Date.now())
      )
        finish();
    });
    try {
      await this.bound(Promise.all([pull(), renewed]), timeout);
    } finally {
      subscription.unsubscribe();
    }
  }
  // Reopening transport serves the same view, including any unfinished controller preservation.
  private bind(repo: DexieRepository) {
    this.engine?.close();
    repo.bindMetadataAttempts(this.metadataAttempts);
    this.repo = repo;
    if (this.automatic || this.activation.mode !== 'attached') {
      this.paused = false;
      this.transportError = null;
    }
    const { account, mode } = this.activation;
    const subject = this.automatic
      ? repo.db.cloud.currentUser.getValue().userId
      : undefined;
    this.stopPeerRecovery?.();
    this.peerRecoveries = 0;
    this.hasCopyArchives = false;
    const peerRecovery = liveQuery(() =>
      Promise.all([
        countPeerBuffers(this.plain, account),
        copyAccount(this.plain, this.activation).then((owner) =>
          countCopyArchives(this.plain, owner),
        ),
      ]),
    ).subscribe({
      next: ([count, archives]) => {
        if (
          this.closed ||
          this.repo !== repo ||
          (count === this.peerRecoveries && this.hasCopyArchives === !!archives)
        )
          return;
        this.peerRecoveries = count;
        this.hasCopyArchives = !!archives;
        this.presentStatus();
      },
      error: () => {
        if (!this.closed && this.repo === repo)
          this.publish({
            ...this.receiptState,
            state: 'needs-sync',
            detail: 'Reopen Scratchtree to check local recovery.',
          });
      },
    });
    this.stopPeerRecovery = () => peerRecovery.unsubscribe();
    this.engine = new SyncEngine({
      repository: repo,
      peerBuffers: () => readPeerBuffers(this.plain, account, mode),
      db: repo.db,
      files: this.options.files,
      fetch: this.options.fetch,
      serialize: this.lifecycle,
      confirmServer: this.automatic,
      // A cold oversized cache cannot complete a transport rebind. Allow
      // user-scoped recovery reads only while this binding still has access.
      overflowDatabaseUrl: () => {
        if (
          this.closed ||
          this.repo !== repo ||
          this.expiredRecovery ||
          this.activation.mode !== 'attached' ||
          this.activation.account !== repo.libraryId ||
          this.auth.state.phase !== 'signed-in' ||
          !this.auth.state.authenticated ||
          (this.accountService && !this.grant?.canSync) ||
          (this.grantDeadline !== undefined && Date.now() >= this.grantDeadline)
        )
          throw new OverflowReviewError('access');
        return this.options.databaseUrl;
      },
      pullOnResume:
        this.automatic && account && subject
          ? async () => {
              const user = repo.db.cloud.currentUser.getValue();
              if (
                this.closed ||
                this.repo !== repo ||
                !this.automatic ||
                this.activation.mode !== 'attached' ||
                this.activation.account !== account ||
                !user.isLoggedIn ||
                user.userId !== subject ||
                (this.grantDeadline !== undefined &&
                  Date.now() >= this.grantDeadline)
              )
                return;
              await this.pullOnReturn(repo.db, subject);
            }
          : undefined,
      beforeUpToDate: this.accountService
        ? (epoch, signal) =>
            this.grant?.state === 'setup'
              ? this.confirmAccess(repo, epoch, signal)
              : undefined
        : undefined,
      refreshLocal:
        this.activation.mode === 'local'
          ? async () => {
              if (!this.controller || this.repo !== repo || this.closed)
                return false;
              return this.controller.refreshFromRepository();
            }
          : undefined,
      onInvalidation: () => {
        if (this.repo === repo && !this.closed)
          void this.refreshController().catch(() => {});
      },
    });
    this.engine.subscribe((s) => {
      if (this.repo === repo && !this.closed) this.publish(s);
    });
    if (!this.expiredRecovery) this.engine.start();
  }
  // A replacement can reach the controller before the next confirmation turn.
  private checkStorageEpoch() {
    if (
      this.receiptState.confirmedStorage &&
      this.repo.viewEpoch !== this.receiptState.confirmedStorage.epoch
    )
      this.publish(this.receiptState);
  }
  private publish(s: SyncState) {
    // A transport-only rebind can reopen the same library. Rotate the
    // observer scope only when the validated library actually changes.
    const epoch = this.repo.viewEpoch;
    const account =
      this.activation.mode === 'attached'
        ? (this.activation.account ?? undefined)
        : undefined;
    const sameOwner =
      !!account && account === this.statusAccount && epoch === this.statusEpoch;
    if (
      (epoch && epoch !== this.statusEpoch) ||
      account !== this.statusAccount
    ) {
      this.statusAccount = account;
      this.statusScope = {};
      this.statusEpoch = epoch ?? undefined;
    }
    this.receiptState = {
      ...s,
      scope: this.statusScope,
      confirmedStorage:
        account && s.confirmedStorage?.epoch === epoch
          ? s.confirmedStorage
          : sameOwner
            ? this.receiptState.confirmedStorage
            : undefined,
    };
    this.presentStatus();
  }
  private presentStatus() {
    const a = this.auth.state;
    const paused =
      this.activation.mode === 'attached' &&
      !this.automatic &&
      (this.paused || this.grant?.canSync === false) &&
      !this.transportError &&
      (this.needsCacheReopen || this.receiptState.state !== 'needs-sync');
    this.syncState = paused
      ? {
          ...this.receiptState,
          state: 'local-only',
          pending: false,
          issue: undefined,
          detail: this.needsCacheReopen
            ? 'Reopening your saved notes with sync paused.'
            : 'Sync is paused. You can keep editing.',
        }
      : a.phase === 'syncing'
        ? {
            ...this.receiptState,
            state: a.canCancel ? 'needs-sync' : 'syncing',
            attempt: undefined,
            issue: a.canCancel && !a.error ? 'syncAdoption' : undefined,
            quiet: !!a.join && !a.error,
            detail:
              a.error ??
              (a.join
                ? 'Review and confirm the note merge.'
                : 'Retrieving your synced notes.'),
          }
        : this.transportError &&
            (this.needsCacheReopen || this.receiptState.state !== 'needs-sync')
          ? {
              ...this.receiptState,
              state: 'needs-sync',
              attempt: undefined,
              issue: undefined,
              quiet: false,
              detail: this.transportError,
            }
          : this.receiptState;
    if (this.peerRecoveries)
      this.syncState = {
        ...this.syncState,
        recoveries: this.receiptState.recoveries + this.peerRecoveries,
      };
    if (this.hasCopyArchives && !this.joining)
      this.syncState = { ...this.syncState, hasCopyArchives: true };
    if (this.copyConflict || this.copyResolved)
      this.syncState = {
        ...this.syncState,
        copyConflict: this.copyConflict,
        copyResolved: this.copyResolved,
        detachedCopy: this.activation.mode !== 'attached',
      };
    for (const f of this.listeners) f(this.syncState);
  }
  private async refreshController() {
    if (
      this.controller &&
      !this.closed &&
      !(await this.controller.refreshFromRepository())
    )
      throw Error('Could not refresh your notes. Your input is retained.');
  }
  private refresh(buffers: RemoteBuffer[]) {
    if (this.expiredRecovery) return Promise.reject(inactive());
    const repo = this.repo;
    const activation = this.activation;
    return this.writes(async () => {
      if (this.closed) throw inactive();
      if (this.repo !== repo) {
        if (
          this.options.present &&
          activation === this.activation &&
          activation.mode === 'attached' &&
          !this.priorEpoch &&
          repo.viewEpoch &&
          this.repo.viewEpoch === repo.viewEpoch &&
          this.repo.libraryId === repo.libraryId
        )
          throw new RefreshRebound('Transport changed before refresh.');
        throw inactive();
      }
      const generation = this.controller?.state.cacheGeneration;
      if (this.preservingSwitch?.generation !== generation)
        this.preservingSwitch = undefined;
      const switched = this.priorEpoch;
      const remaining: RemoteBuffer[] = [];
      const retired: RemoteBuffer[] = [];
      for (const b of buffers) {
        if (
          switched ||
          (this.preservingSwitch &&
            b.originEpoch === this.preservingSwitch.epoch)
        )
          retired.push(b);
        else remaining.push(b);
      }
      const old = switched ?? this.preservingSwitch?.epoch;
      if (old && retired.length)
        await repo.archiveSwitchedBuffers(retired, old);
      // Repository handles ordinary origin labels and cross-epoch remote changes.
      const result = await repo.refreshFromRemote(remaining);
      this.checkStorageEpoch();
      if (switched) {
        result.replaced = true;
        result.originEpoch = switched;
        if (generation !== undefined)
          this.preservingSwitch = { epoch: switched, generation };
        this.priorEpoch = null;
      }
      return result;
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.options.present) this.repository.workspaceIndex?.dispose();
    this.stopAuth();
    this.stopPeerRecovery?.();
    clearTimeout(this.grantTimer);
    clearTimeout(this.paymentTimer);
    this.grantListeners.clear();
    this.engine?.close();
    this.opening?.db.close();
    this.opening = undefined;
    this.candidate?.close();
    this.repo?.close();
    this.plain.close();
    this.listeners.clear();
    this.controller = undefined;
  }
}
