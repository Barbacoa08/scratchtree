import type {
  StagingBillingPort,
  StagingGrant,
} from '../../src/lib/sync/staging-account';
import type {
  AuthPort,
  AuthState,
  OverflowSelection,
  SyncPort,
  SyncState,
} from '../../src/lib/sync/service-types';
let authState: AuthState = {
  phase: 'signed-out',
  open: false,
  email: '',
  error: null,
  canCancel: true,
  authenticated: false,
  configured: true,
};
let syncState: SyncState = {
  state: 'local-only',
  lastConfirmed: null,
  detail: null,
  recoveries: 0,
};
const authListeners = new Set<(state: AuthState) => void>();
let billingDelay: Promise<void> | undefined;
let finishBilling: (() => void) | undefined;
let failRecovery = false;
let recoveryDelay: Promise<void> | undefined;
let finishRecovery: (() => void) | undefined;
let failSignOut = false;
let signOutAttempts = 0;
let replaceAfterPurge = false;
let lastPurge: OverflowSelection | null = null;
let overflowEpoch = 'captured-epoch';
let overflowRows = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    markdown: 'Synthetic oversized note',
  },
];
const syncListeners = new Set<(state: SyncState) => void>();
function setAuth(patch: Partial<AuthState>) {
  authState = { ...authState, ...patch };
  authListeners.forEach((fn) => fn(authState));
}
function setSync(patch: Partial<SyncState>) {
  syncState = { ...syncState, ...patch };
  syncListeners.forEach((fn) => fn(syncState));
}
export const auth: AuthPort = {
  replyAddress: () => (authState.authenticated ? authState.email : undefined),
  subscribe(fn) {
    authListeners.add(fn);
    fn(authState);
    return () => authListeners.delete(fn);
  },
  showSignIn() {
    if (authState.authenticated && authState.phase === 'syncing') {
      setAuth({ open: true });
      return;
    }
    setAuth({
      open: true,
      phase: 'email',
      error: null,
      canCancel: true,
      pendingRecovery: false,
    });
  },
  async submitEmail(email) {
    setAuth({ phase: 'sending-code', email });
  },
  async submitCode() {
    setAuth({ phase: 'verifying', canCancel: false });
  },
  restartSignIn() {
    setAuth({ phase: 'email', error: null });
  },
  dismiss() {
    if (authState.canCancel)
      setAuth({
        open: false,
        ...(!authState.authenticated
          ? { phase: 'signed-out', pendingRecovery: false }
          : {}),
      });
  },
  async signOut() {
    signOutAttempts++;
    setAuth({ phase: 'signing-out', canCancel: false, error: null });
    if (failSignOut) {
      setAuth({
        phase: 'signed-in',
        authenticated: true,
        canCancel: true,
        error: 'Synthetic sign-out failure',
      });
      return;
    }
    setAuth({
      phase: 'signed-out',
      authenticated: false,
      canCancel: true,
      error: null,
    });
  },
  async mergeNotes() {
    setAuth({ join: null, error: 'Note merge requested.' });
  },
  async retrySync() {
    setAuth({ error: null });
  },
};
export const sync: SyncPort = {
  subscribe(fn) {
    syncListeners.add(fn);
    fn(syncState);
    return () => syncListeners.delete(fn);
  },
  async retry() {
    setSync({ state: 'syncing' });
  },
  async prepareCopyRecovery() {
    return {
      file: new Blob(['{"synthetic":"both copies"}']),
      async archive() {
        if (failRecovery) throw Error('Stale review');
        setSync({
          copyConflict: false,
          copyResolved: true,
          hasCopyArchives: true,
        });
      },
    };
  },
  async exportCopyArchives() {
    return { file: new Blob(['{"synthetic":"archived copies"}']) };
  },
  async exportRecovery() {
    await recoveryDelay;
    if (failRecovery) throw new Error('Synthetic export failure');
    return 'scratchtree-recovery.json';
  },
  async exportOverflow() {
    if (failRecovery) throw new Error('Synthetic export failure');
    setSync({ detail: 'Full raw library export requested.' });
  },
  async inspectOverflow() {
    return {
      libraryId: 'fixture-account',
      epoch: overflowEpoch,
      overflow: true,
      rows: overflowRows.map((row) => ({
        ...row,
        epoch: overflowEpoch,
        kind: 'note',
        color: null,
        done: false,
        createdAt: 1,
        updatedAt: 1,
        placement: {
          parentId: null,
          deletedAt: null,
          restoreParentId: null,
          restoreIndex: null,
        },
      })),
    };
  },
  async purgeOverflow(request) {
    lastPurge = structuredClone(request);
    if (request.epoch !== overflowEpoch) throw new Error('Wrong epoch');
    if (replaceAfterPurge) {
      overflowEpoch = 'replacement-epoch';
      overflowRows = [{ id: overflowRows[0].id, markdown: 'New epoch note' }];
      return;
    }
    overflowRows = overflowRows.filter(
      (row) => !request.rows.some((selected) => selected.id === row.id),
    );
    setSync({ detail: 'Selected raw notes removed.', overflow: undefined });
  },
};
export function install() {
  Object.assign(window, {
    authUiFixture: {
      setAuth,
      setSync,
      async setStorageUsage(localBytes: number | undefined, trashBytes = 0) {
        const { attachSavedUsage } =
          await import('../../src/lib/domain/saved-usage');
        const { repo, controller } = (window as any).__test;
        const original = repo.loadWorkspace;
        repo.loadWorkspace = async () => {
          const snapshot = await original.call(repo);
          attachSavedUsage(snapshot, () =>
            localBytes === undefined ? undefined : { localBytes, trashBytes },
          );
          return snapshot;
        };
        try {
          await controller.start();
        } finally {
          repo.loadWorkspace = original;
        }
      },
      setGrant(patch: Partial<StagingGrant>) {
        currentGrant = { ...currentGrant, ...patch };
        for (const listener of grantListeners) listener(currentGrant);
      },
      delayBilling() {
        billingDelay = new Promise<void>(
          (resolve) => (finishBilling = resolve),
        );
      },
      finishBilling() {
        finishBilling?.();
        billingDelay = undefined;
        finishBilling = undefined;
      },
      failSignOut(value: boolean) {
        failSignOut = value;
      },
      signOutAttempts() {
        return signOutAttempts;
      },
      setRows(rows: typeof overflowRows) {
        overflowRows = rows;
      },
      lastPurge() {
        return lastPurge;
      },
      replaceDuringPurge() {
        replaceAfterPurge = true;
      },
      failRecovery(value: boolean) {
        failRecovery = value;
      },
      delayRecovery() {
        recoveryDelay = new Promise<void>(
          (resolve) => (finishRecovery = resolve),
        );
      },
      finishRecovery() {
        finishRecovery?.();
        recoveryDelay = undefined;
        finishRecovery = undefined;
      },
    },
  });
}

const grantListeners = new Set<(grant: StagingGrant) => void>();
let currentGrant: StagingGrant = {
  canCheckout: true,
  subject: 'verified-identity',
  email: 'staging@example.invalid',
  state: 'expired',
  canSync: false,
  accessUntil: '2026-12-01T00:00:00.000Z',
  trialEndsAt: '2026-12-01T00:00:00.000Z',
  retainUntil: '2027-06-01T00:00:00.000Z',
  automaticUpdates: false,
  version: 2,
  serverTime: '2026-12-02T00:00:00.000Z',
  canManage: true,
};
export const stagedBilling: StagingBillingPort = {
  environment:
    new URLSearchParams(location.search).get('billingMode') === 'live'
      ? 'live'
      : 'sandbox',
  subscribe(listener) {
    grantListeners.add(listener);
    listener(currentGrant);
    return () => {
      grantListeners.delete(listener);
    };
  },
  async refresh() {},
  async resumeSetup() {},
  async cancelEarly(id) {
    if (id !== 'synthetic') throw Error();
    currentGrant = {
      ...currentGrant,
      earlyId: undefined,
      earlyStatus: undefined,
      firstChargeAt: null,
      offer: null,
      canSubscribeEarly: true,
    };
    for (const listener of grantListeners) listener(currentGrant);
  },
  async checkout({ offer, ...quote }) {
    if (
      quote.mode === 'deferred' &&
      (quote.firstChargeAt !== currentGrant.trialEndsAt ||
        quote.dueTodayCents !== 0 ||
        'country' in quote ||
        'postalCode' in quote)
    )
      throw Error('Wrong quote.');
    await billingDelay;
    if (offer !== 'generous-annual') throw Error('Wrong offer.');
    return 'https://account.example.invalid/payments/#synthetic';
  },
  async manage() {
    await billingDelay;
    return 'https://sandbox-customer-portal.paddle.com/session/synthetic';
  },
};
