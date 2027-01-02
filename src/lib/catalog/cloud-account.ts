import type { WebWorkspace } from '../platform/web-workspace';
import { beginSyncCheck } from '../diagnostics/runtime';
import { CloudAuthController } from '../sync/auth';
import type { SyncPort, SyncState } from '../sync/service-types';
import type { syncProfile } from '../sync/sync-profile';
import type { WorkspaceController } from '../workspace/controller';
import { recordSync } from './records/profile';
import { recordWarmup } from './records/warmup';
import { readLedger } from './cloud-journal';
import { catalogAccountAccess } from './cloud-account-access';
import {
  CatalogAccountMismatch,
  confirmCatalogAccount,
  sameContent,
  savedRevision,
  type Confirmation,
} from './cloud-account-confirmation';
import {
  CatalogAccessError,
  catalogGrantService,
  CatalogSetupExpired,
} from './cloud-account-grant';
import { catalogBilling } from './cloud-billing';
import { LegacyLibraryPresent } from './cloud-rest';
import { CatalogConflict } from './cloud-pass';
import {
  CatalogSyncError,
  catalogFailureCategory,
} from './cloud-diagnostic-error';
import { ALLOWANCE } from './cloud-protocol';
import type { JoinReview } from './cloud-sync';
import type { CatalogDatabase } from './database';
import type { openCatalogProfile } from './workspace';

type Binding = Awaited<ReturnType<typeof openCatalogProfile>>;
type Review = Pick<JoinReview, 'localNotes' | 'cloudNotes'>;
type Trigger = 'setup' | 'restart' | 'retry' | 'automatic';
interface PassOwner {
  session: Binding['session'];
  epoch: string;
  account: string | null;
  grantRemaining?: () => number;
}
const cleanupMessage =
  'Sign-out did not finish. Retry sync to finish signing out.';
const retryMessage =
  'Sync could not finish. Your notes are saved locally. Retry sync.';
const saveFirst = 'Save your changes before continuing.';

function local(recoveries: number): SyncState {
  return {
    state: 'local-only',
    scope: {},
    lastConfirmed: null,
    detail: null,
    recoveries,
  };
}

// The local catalog is always the editor's writable store. Account work owns
// a single cancellable pass and never occupies the repository's write queue.
export async function attachCatalogAccount(
  db: CatalogDatabase,
  binding: Binding,
  profile: NonNullable<typeof syncProfile>,
  signal: AbortSignal,
  beforeSavedSession?: () => Promise<void | AbortSignal>,
): Promise<WebWorkspace> {
  const lifetime = new AbortController();
  const alive = lifetime.signal;
  const { workspace } = binding;
  let observed = savedRevision(binding.session.info);
  let generation = binding.session.bound.revision;
  let state = local(binding.session.info.recovery ?? 0);
  let billing: ReturnType<typeof catalogBilling> | undefined;
  const listeners = new Set<(state: SyncState) => void>();
  function publish(patch: Partial<SyncState>) {
    if (alive.aborted) return;
    state = { ...state, ...patch, setupRestart: setupRestart() };
    for (const listener of listeners) listener(state);
    billing?.updateEligibility();
  }

  const connection = await (async () => {
    const authorize = catalogGrantService(
      profile.accountUrl,
      fetch,
      profile.policy.setup === true,
      profile.policy.billing === true
        ? (receipt) => billing?.accept(receipt)
        : undefined,
    );
    const access = await catalogAccountAccess(db, profile, alive);
    return { access, authorize };
  })().catch(() => null);
  signal.throwIfAborted();
  if (!connection) {
    // Never send notes from an unknown issuer or an unreadable activation.
    // Leave the unmodified local editor and its backup controls available.
    return {
      ...workspace,
      sync: {
        subscribe(listener) {
          listener({
            ...state,
            detail:
              'The saved sync configuration could not be verified. Local notes are available.',
          });
          return () => {};
        },
        async retry() {},
        exportRecovery: () => workspace.repository.exportBackup(),
        async exportOverflow() {
          throw Error('Use Export backup for these notes.');
        },
      },
    };
  }

  const { access, authorize } = connection;
  // Reveal the existing Mac startup explanation before a retained login can
  // request its key. The SDK may initialize identity metadata online.
  // The controller owns the later grant check and all note transfers.
  if (beforeSavedSession && access.marker?.mode === 'attached') {
    let localOnly: AbortSignal | void = undefined;
    try {
      localOnly = await beforeSavedSession();
      const opening = localOnly ? AbortSignal.any([signal, localOnly]) : signal;
      opening.throwIfAborted();
      const subject = access.marker.account;
      if (!(await readLedger(db, subject, binding.session.info)))
        throw new CatalogAccountMismatch();
      opening.throwIfAborted();
      const identity = await access.open(opening, 'mac-resume');
      opening.throwIfAborted();
      if (identity.subject() !== subject) throw new CatalogAccountMismatch();
    } catch (error) {
      lifetime.abort();
      access.release();
      signal.throwIfAborted();
      if (localOnly?.aborted) return workspace;
      throw error;
    }
  }
  let login: AbortController | undefined;
  let cleanupRequired = false;
  let controller: WorkspaceController | undefined;
  let unsubscribe: (() => void) | undefined;
  let quiescing = false;
  let active:
    | { cancel: AbortController; done: Promise<Review | null>; saved: boolean }
    | undefined;
  let review: JoinReview | undefined;
  let verified: (Confirmation & { stale?: true }) | undefined;
  let expiredSetup: { owner: PassOwner; canRestart: boolean } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleanup: Promise<void> | undefined;

  const warmup = recordWarmup();

  function localOnly() {
    warmup.cancel();
    verified = undefined;
    review = undefined;
    expiredSetup = undefined;
    cleanupRequired = false;
    billing?.clear();
    state = local(binding.session.info.recovery ?? 0);
    publish({});
  }
  function needsCleanup() {
    warmup.cancel();
    expiredSetup = undefined;
    billing?.clear();
    publish({
      state: 'needs-sync',
      issue: 'syncSignIn',
      detail: cleanupMessage,
      pending: false,
    });
  }
  function finishCleanup() {
    cleanup ??= access
      .cleanup()
      .then(localOnly)
      .catch(() => {
        needsCleanup();
        throw Error(cleanupMessage);
      })
      .finally(() => {
        cleanup = undefined;
      });
    return cleanup;
  }

  async function setup(consent?: JoinReview) {
    // A Retry in the sign-in dialog must finish a held publication too.
    // Capture the new binding only after the exact handoff has completed.
    if (controller?.state?.catalogRecovery) {
      const account = access.marker?.account;
      if (!(await controller.flush())) throw Error(saveFirst);
      if (
        !account ||
        access.marker?.account !== account ||
        access.subject !== account
      )
        throw new CatalogAccountMismatch();
    }
    return start('setup', consent);
  }

  const auth = new CloudAuthController(
    {
      configured: true,
      loginIntent:
        profile.policy.setup && profile.register ? 'register' : 'login',
      prepareSignIn: async () => {
        if (!controller || quiescing)
          throw Error('Wait for the editor to finish opening.');
        login = new AbortController();
        const attempt = AbortSignal.any([alive, login.signal]);
        try {
          if (cleanup) await cleanup;
          attempt.throwIfAborted();
          return await access.prepare(attempt);
        } catch {
          if (access.marker?.mode === 'cleanup') needsCleanup();
          throw Error('Could not prepare sign-in. Please try again.');
        }
      },
      cancelSignIn: finishCleanup,
      finishSignIn: () => setup(),
      mergeNotes: () => setup(review),
      signOut: async () => {
        quiescing = true;
        warmup.cancel();
        clearTimeout(timer);
        active?.cancel.abort();
        billing?.cancel();
        billing?.changed();
        try {
          await active?.done.catch(() => {});
          if (!(await controller?.flush().catch(() => false))) {
            if (access.marker?.mode === 'attached') schedule(1000);
            throw Error(saveFirst);
          }
          cleanupRequired = true;
          await finishCleanup();
        } finally {
          quiescing = false;
          billing?.changed();
        }
      },
    },
    access.marker?.mode === 'attached',
  );
  if (profile.policy.billing === true) {
    billing = catalogBilling({
      service: authorize.billing,
      signal: alive,
      account: () =>
        !alive.aborted &&
        !quiescing &&
        !cleanupRequired &&
        auth.state.authenticated &&
        (auth.state.phase === 'signed-in' || auth.state.phase === 'syncing') &&
        access.marker?.account === access.subject
          ? access.subject
          : null,
      open: access.open,
      activeSync: () => active?.done.catch(() => {}),
      savedBytes: () => binding.session.info.bytes,
      canUpdate: () =>
        auth.state.phase === 'signed-in' &&
        access.marker?.mode === 'attached' &&
        verified?.saved.epoch === binding.session.bound.epoch &&
        state.issue !== 'syncSignIn' &&
        state.issue !== 'syncIncoming' &&
        state.issue !== 'syncDenied',
      syncResumed: () => {
        if (auth.state.phase === 'syncing') return auth.retrySync();
        if (automatic()) schedule(0);
      },
      async resumeSetup() {
        if (!sync.restartSetup)
          throw Error('Sync setup is unavailable in this build.');
        await sync.restartSetup();
      },
    });
  }
  // The generic auth controller waits for provider login before cleanup.
  // Release an abandoned OTP first, including requests still awaiting a prompt.
  const stopAuth = auth.subscribe((next) => {
    billing?.changed();
    if (!login) return;
    if (next.authenticated) login = undefined;
    else if (next.phase === 'signed-out' || next.phase === 'email') {
      login.abort();
      login = undefined;
      if (!cleanup) access.release();
    }
  });
  if (access.marker?.mode === 'attached') publish({ state: 'syncing' });
  if (access.marker?.mode === 'cleanup') needsCleanup();

  function automatic() {
    return (
      !alive.aborted &&
      !quiescing &&
      !cleanupRequired &&
      !!controller &&
      !controller.state?.catalogRecovery &&
      auth.state.phase === 'signed-in' &&
      access.marker?.mode === 'attached'
    );
  }
  function schedule(ms: number) {
    clearTimeout(timer);
    warmup.cancel();
    timer = setTimeout(() => void background(), ms);
  }
  function background(manual = false) {
    if (!automatic()) return;
    if (billing?.busy) {
      schedule(350);
      return;
    }
    if (navigator.onLine === false) {
      publish({ state: 'offline' });
      schedule(30_000);
      return;
    }
    if (active?.cancel.signal.aborted) {
      schedule(350);
      return;
    }
    return start(manual ? 'retry' : 'automatic').catch(() => {});
  }

  function start(trigger: Trigger, consent?: JoinReview) {
    alive.throwIfAborted();
    if (quiescing || cleanupRequired) throw Error(cleanupMessage);
    if (active) return active.done;
    // A status refresh may be waiting on a prior sync. Do not admit
    // another grant writer until that account operation has settled.
    if (billing?.busy)
      return Promise.reject(
        Error('Wait for the current account request to finish.'),
      );
    clearTimeout(timer);
    const cancel = new AbortController();
    const caller = AbortSignal.any([alive, cancel.signal]);
    const owner: PassOwner = {
      session: binding.session,
      epoch: binding.session.bound.epoch,
      account: access.marker?.account ?? access.subject,
    };
    const done = Promise.resolve()
      .then(() => pass(caller, trigger, owner, consent))
      .finally(() => {
        warmup.cancel();
        const superseded = active?.saved && state.issue === 'syncFailed';
        active = undefined;
        if (caller.aborted || review || access.marker?.mode !== 'attached')
          return;
        const interval =
          superseded || state.state === 'syncing' ? 1000 : 30_000;
        const remaining = owner.grantRemaining?.() ?? Infinity;
        schedule(Math.min(interval, Math.max(1000, remaining)));
      });
    active = { cancel, done, saved: false };
    return done;
  }

  function sameOwner(owner: PassOwner) {
    return (
      binding.session === owner.session &&
      binding.session.bound.epoch === owner.epoch &&
      access.marker?.account === owner.account
    );
  }

  function setupRestart(): SyncState['setupRestart'] {
    if (!expiredSetup || !sameOwner(expiredSetup.owner)) return;
    if (!expiredSetup.canRestart) return 'exhausted';
    return binding.session.info.bytes <= ALLOWANCE ? 'available' : 'over-limit';
  }

  async function pass(
    caller: AbortSignal,
    trigger: Trigger,
    owner: PassOwner,
    consent?: JoinReview,
  ): Promise<Review | null> {
    caller.throwIfAborted();
    const check = beginSyncCheck();
    let detail = retryMessage;
    let issue: SyncState['issue'] = 'syncFailed';
    const attempt = { manual: trigger !== 'automatic' };
    const setup = trigger === 'setup';
    const restart = trigger === 'restart';
    try {
      if (!owner.account) throw new CatalogAccountMismatch();
      if (setup && access.marker?.account === null)
        await access.identify(owner.account);
      caller.throwIfAborted();
      if (
        !controller ||
        controller.state?.catalogRecovery ||
        ((setup || restart) && !(await controller.flush()))
      ) {
        detail = saveFirst;
        throw new CatalogSyncError('local-write', detail);
      }
      if (!sameOwner(owner)) throw new CatalogAccountMismatch();
      const result = await confirmCatalogAccount({
        db,
        binding,
        controller,
        access,
        authorize,
        takePrepared: warmup.take,
        url: profile.databaseUrl,
        signal: caller,
        verified: verified?.stale ? undefined : verified,
        consent,
        restartSetup: restart,
        progress: check?.stage,
        granted: (remaining) => {
          owner.grantRemaining = remaining;
        },
        merged: () => {
          review = undefined;
          auth.clearJoinReview();
        },
        transferring: (reason) => {
          // Keep the confirmed binding for desktop update eligibility, but
          // retry an interrupted discovery from the durable receipt.
          if (reason === 'peer' && verified)
            verified = { ...verified, stale: true };
          expiredSetup = undefined;
          publish({
            state: 'syncing',
            pending: true,
            detail: null,
            issue: undefined,
            attempt,
          });
        },
      });
      caller.throwIfAborted();
      expiredSetup = undefined;
      if (result.status === 'merge') {
        review = result.review;
        const counts = {
          localNotes: review.localNotes,
          cloudNotes: review.cloudNotes,
        };
        publish({
          state: 'needs-sync',
          pending: true,
          detail: 'Review both sets of notes before merging.',
          issue: 'syncSignIn',
        });
        auth.requestJoin(counts);
        check?.finish('merge');
        return counts;
      }
      review = undefined;
      const latest = binding.session.info;
      if (
        result.status === 'confirmed' &&
        sameContent(result.confirmation.saved, latest)
      ) {
        verified = result.confirmation;
        publish({
          state: 'up-to-date',
          pending: false,
          detail: null,
          attempt,
          lastConfirmed: Date.now(),
          issue: undefined,
          confirmedStorage: { epoch: latest.epoch, bytes: verified.head.bytes },
          recoveries: latest.recovery ?? 0,
        });
        check?.finish('confirmed');
      } else if (result.status === 'paused') {
        publish({
          state: 'needs-sync',
          issue: 'syncCapacity',
          pending: true,
          detail:
            'Sync is paused above 36 MB. Keep writing locally or reduce your saved text to resume.',
        });
        check?.finish('paused');
      } else {
        // A peer may have advanced. Rediscover its head before another proposal.
        verified = undefined;
        publish({ state: 'syncing', pending: true });
        check?.finish('pending');
      }
      return null;
    } catch (error) {
      caller.throwIfAborted();
      // Once the grant has passed, a downstream worker failure does not
      // invalidate billing or restart the updater's hourly schedule.
      if (!owner.grantRemaining || error instanceof CatalogAccessError)
        billing?.invalidateUpdates();
      let category = catalogFailureCategory(error);
      if (error instanceof CatalogAccountMismatch) {
        category = 'sign-in';
        issue = 'syncSignIn';
        detail = error.message;
      } else if (error instanceof CatalogAccessError) {
        category = (
          {
            syncSignIn: 'sign-in',
            syncDenied: 'denied',
            syncUnavailable: 'unavailable',
          } as const
        )[error.issue];
        issue = error.issue;
        detail = error.message;
      } else if (
        error instanceof CatalogConflict ||
        error instanceof LegacyLibraryPresent
      ) {
        category = error instanceof CatalogConflict ? 'conflict' : 'legacy';
        issue = 'syncIncoming';
        detail = error.message;
      }
      if (error instanceof CatalogSetupExpired) {
        review = undefined;
        auth.clearJoinReview();
      }
      expiredSetup =
        error instanceof CatalogSetupExpired
          ? { owner, canRestart: error.canRestart }
          : undefined;
      publish({
        state: 'needs-sync',
        detail,
        issue,
        pending: true,
        attempt,
      });
      check?.finish('failed', category);
      throw Error(detail);
    }
  }

  function changed() {
    if (controller?.state?.catalogRecovery) return;
    const { revision, epoch } = binding.session.bound;
    if (revision === generation && epoch === observed.epoch) return;
    generation = revision;
    const next = binding.session.info;
    const saved = !sameContent(observed, next);
    const recoveries = next.recovery ?? 0;
    observed = savedRevision(next);
    if (recoveries !== state.recoveries) publish({ recoveries });
    if (!saved) return;
    if (setupRestart() !== state.setupRestart) publish({});
    if (!automatic() || state.issue === 'syncDenied') return;
    publish({
      state: navigator.onLine === false ? 'offline' : 'syncing',
      pending: true,
      detail: null,
    });
    if (active) active.saved = true;
    else {
      schedule(350);
      // For small libraries the normal worker already finishes quickly.
      // Reserve speculative local processing for multi-megabyte saves.
      if (
        recordSync &&
        verified &&
        !verified.stale &&
        verified.saved.epoch === next.epoch &&
        verified.head.account === access.marker?.account &&
        next.bytes >= 4_000_000 &&
        next.bytes <= ALLOWANCE &&
        navigator.onLine !== false
      )
        warmup.schedule({
          kind: 'prepare',
          name: db.name,
          epoch: next.epoch,
          base: verified.head,
        });
    }
  }

  const sync: SyncPort = {
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
      };
    },
    async retry() {
      if (quiescing || alive.aborted) return;
      if (controller?.state?.catalogRecovery && !(await controller.flush()))
        return;
      if (cleanupRequired) return auth.signOut();
      if (auth.state.phase === 'syncing') return auth.showSignIn();
      if (access.marker?.mode === 'cleanup') {
        if (auth.state.authenticated) return auth.signOut();
        if (auth.state.phase === 'signed-out') await finishCleanup();
        return;
      }
      await background(true);
    },
    ...(profile.policy.setup === true && {
      async restartSetup() {
        const owner = expiredSetup?.owner;
        const marker = access.marker;
        const stillEligible = () =>
          owner &&
          sameOwner(owner) &&
          marker === access.marker &&
          !alive.aborted &&
          !quiescing &&
          !cleanupRequired &&
          setupRestart() === 'available' &&
          state.state === 'needs-sync' &&
          auth.state.authenticated;
        if (!stillEligible()) return;
        if (active) await active.done.catch(() => {});
        if (!stillEligible()) return;
        if (auth.state.phase === 'syncing')
          await auth.restartSetup(() => start('restart'));
        else if (auth.state.phase === 'signed-in')
          await start('restart').catch(() => {});
      },
    }),
    exportRecovery: () => workspace.repository.exportBackup(),
    async exportOverflow() {
      throw Error('Use Export backup for these notes.');
    },
  };

  function resume() {
    if (document.visibilityState !== 'hidden') void background();
  }
  function offline() {
    warmup.cancel();
    if (!automatic()) return;
    active?.cancel.abort();
    publish({ state: 'offline' });
    schedule(30_000);
  }
  function close() {
    if (alive.aborted) return;
    lifetime.abort();
    warmup.cancel();
    clearTimeout(timer);
    signal.removeEventListener('abort', close);
    window.removeEventListener('focus', resume);
    window.removeEventListener('online', resume);
    window.removeEventListener('offline', offline);
    document.removeEventListener('visibilitychange', resume);
    unsubscribe?.();
    stopAuth();
    listeners.clear();
    billing?.clear();
    access.release();
    workspace.close();
  }
  signal.addEventListener('abort', close, { once: true });
  return {
    ...workspace,
    auth,
    sync,
    ...(billing && {
      billing: billing.port,
      observeDesktopUpdateAccess: billing.observeDesktopUpdateAccess,
      refreshDesktopUpdateAccess: billing.refreshDesktopUpdateAccess,
    }),
    close,
    attachController(value) {
      if (controller || alive.aborted) return;
      controller = value;
      unsubscribe = controller.subscribe(changed);
      window.addEventListener('focus', resume);
      window.addEventListener('online', resume);
      window.addEventListener('offline', offline);
      document.addEventListener('visibilitychange', resume);
      void background();
    },
  };
}
