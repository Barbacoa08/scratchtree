import { observeMacAutomaticUpdates } from '../../src/lib/platform/desktop-update-policy';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { attachCatalogAccount } from '../../src/lib/catalog/cloud-account';
import { CatalogSyncError } from '../../src/lib/catalog/cloud-diagnostic-error';
import { attachment } from '../../src/lib/diagnostics/model';
import {
  detachDiagnostics,
  diagnostics,
} from '../../src/lib/diagnostics/runtime';
import type { SyncCheckProgress } from '../../src/lib/diagnostics/sync-check';
import type { CatalogIdentity } from '../../src/lib/catalog/cloud-identity';
import type { CatalogDatabase, Manifest } from '../../src/lib/catalog/database';
import type { Head } from '../../src/lib/catalog/cloud-protocol';
import type { PassRequest } from '../../src/lib/catalog/cloud-pass';
import type { JoinReview, SyncResult } from '../../src/lib/catalog/cloud-sync';
import type { AuthState, SyncState } from '../../src/lib/sync/service-types';
import type { WorkspaceController } from '../../src/lib/workspace/controller';

const mocks = vi.hoisted(() => ({
  open: vi.fn<(...args: [string, AbortSignal]) => Promise<CatalogIdentity>>(),
  prepare: vi.fn(async (_policy: string) => {}),
  pass: vi.fn<
    (
      request: PassRequest,
      signal: AbortSignal,
      identity: CatalogIdentity,
      adopt: (activate: () => Promise<Manifest>) => Promise<boolean>,
      progress?: SyncCheckProgress,
    ) => Promise<SyncResult>
  >(),
  head: vi.fn<() => Promise<Head | null>>(),
  status: vi.fn<typeof fetch>(),
}));
vi.mock('../../src/lib/catalog/cloud-identity', () => ({
  openCatalogIdentity: mocks.open,
}));
vi.mock('../../src/lib/platform/browser-offline', () => ({
  prepareSyncNetwork: mocks.prepare,
}));
vi.mock('../../src/lib/catalog/cloud-pass', () => ({
  runCatalogPass: mocks.pass,
  readCatalogHead: mocks.head,
  CatalogConflict: class extends Error {},
}));
const profile = {
  databaseUrl: 'https://fixture.dexie.cloud',
  accountUrl: 'https://catalog.invalid',
  register: false,
  policy: { id: 'fixture-policy' },
};
const email = 'fixture@example.test';
const account = 'fixture-user';
const id = () => crypto.randomUUID();
const sessionKey = 'catalog-session-v1';
const ledgerKey = 'catalog-account-v1';
const validHead: Head = {
  account,
  library: id(),
  id: id(),
  base: 0,
  chunks: ['0'.repeat(64)],
  size: 512,
  bytes: 4,
  revision: 1,
};
function grant(patch: object = {}) {
  return Response.json({
    subject: account,
    email,
    state: 'lifetime',
    canSync: true,
    accessUntil: null,
    retainUntil: null,
    automaticUpdates: true,
    version: 1,
    serverTime: new Date().toISOString(),
    ...patch,
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture() {
  let info: Manifest = {
    key: 'active',
    profile: { kind: 'local' },
    epoch: id(),
    sequence: 0,
    revision: 0,
    bytes: 4,
    items: 1,
    draftBytes: 0,
    drafts: 0,
    purges: 0,
    pending: 0,
    undoDeleteIds: [],
  };
  const rows = new Map<string, unknown>();
  const table = {
    get: async (key: string) =>
      structuredClone(key === 'active' ? info : rows.get(key)),
    put: vi.fn(async (record: { key: string }) => {
      rows.set(record.key, structuredClone(record));
    }),
    delete: async (key: string) => {
      rows.delete(key);
    },
  };
  const db = {
    name: 'scratchtree-synthetic-catalog-editor',
    table: () => table,
    manifest: table,
  } as unknown as CatalogDatabase;
  const session = {
    get info() {
      return structuredClone(info);
    },
    get bound() {
      return info;
    },
  };
  let notify = () => {};
  const change = (patch: Partial<Manifest>) => {
    info = { ...info, ...patch };
    notify();
  };
  const save = () =>
    change({ sequence: info.sequence + 1, revision: info.revision + 1 });
  const flush = vi.fn(async () => true);
  const adopt = vi.fn(async (next: Manifest) => {
    change(next);
    return {};
  });
  const adoptCatalog = vi.fn(async (activate: () => Promise<unknown>) => {
    await activate();
    return true;
  });
  const controller = {
    flush,
    adoptCatalog,
    subscribe(listener: () => void) {
      notify = () => listener();
      notify();
      return () => {
        notify = () => {};
      };
    },
  } as unknown as WorkspaceController;
  const close = vi.fn();
  const exportBackup = vi.fn(async () => 'scratchtree-backup.jsonl');
  const binding = {
    session,
    adopt,
    adoptionOptions: () => ({
      incoming: adopt,
      async interrupted(read: () => Promise<Manifest | null>) {
        const next = await read();
        return next ? adopt(next) : null;
      },
    }),
    workspace: { close, repository: { exportBackup } },
  } as unknown as Parameters<typeof attachCatalogAccount>[1];
  const marker = () => rows.get(sessionKey);
  const login = vi.fn(async () => {
    subject = account;
  });
  const logout = vi.fn(async () => {
    subject = null;
  });
  const release = vi.fn();
  let subject: string | null = null;
  mocks.open.mockImplementation(async () => ({
    subject: () => subject,
    login: {
      currentUser: {
        getValue: () => ({
          userId: subject ?? undefined,
          isLoggedIn: !!subject,
          claims: {},
          lastLogin: new Date(),
        }),
      },
      userInteraction: { subscribe: () => ({ unsubscribe() {} }) },
      login,
    },
    token: async () => 'fixture-token',
    addSlot: async () => {},
    logout,
    close: release,
  }));
  const confirmed = async (): Promise<SyncResult> => {
    const head = { ...validHead, bytes: info.bytes };
    rows.set(ledgerKey, {
      key: ledgerKey,
      account,
      epoch: info.epoch,
      stamp: id(),
      baseline: head,
      pending: null,
    });
    return { status: 'confirmed', head };
  };
  const paused = async (): Promise<SyncResult> => {
    rows.set(ledgerKey, {
      key: ledgerKey,
      account,
      epoch: info.epoch,
      stamp: id(),
      baseline: null,
      pending: null,
    });
    return { status: 'paused', head: null };
  };
  mocks.head.mockResolvedValue(validHead);
  mocks.pass.mockImplementation(confirmed);
  async function open(
    accountProfile: Parameters<typeof attachCatalogAccount>[2] = profile,
    beforeSavedSession?: () => Promise<void | AbortSignal>,
  ) {
    const lifetime = new AbortController();
    const workspace = await attachCatalogAccount(
      db,
      binding,
      accountProfile,
      lifetime.signal,
      beforeSavedSession,
    );
    const auth = workspace.auth!;
    const sync = workspace.sync!;
    let state!: SyncState;
    let authState!: AuthState;
    auth?.subscribe((next) => {
      authState = next;
    });
    sync?.subscribe((next) => {
      state = next;
    });
    workspace.attachController?.(controller);
    async function signIn() {
      auth.showSignIn();
      await auth.submitEmail(email);
    }
    return {
      auth,
      sync,
      billing: workspace.billing,
      observeUpdates: workspace.observeDesktopUpdateAccess,
      refreshUpdates: workspace.refreshDesktopUpdateAccess,
      signIn,
      get state() {
        return state;
      },
      get authState() {
        return authState;
      },
      close: workspace.close,
      lifetime,
    };
  }
  return {
    open,
    controller,
    marker,
    rows,
    table,
    login,
    logout,
    release,
    flush,
    close,
    change,
    save,
    adopt,
    adoptCatalog,
    confirmed,
    paused,
    exportBackup,
    switchSubject: (value: string | null) => {
      subject = value;
    },
    get info() {
      return info;
    },
    review: (): JoinReview => ({
      account,
      epoch: info.epoch,
      revision: info.revision,
      head: validHead,
      localNotes: info.items,
      cloudNotes: 2,
    }),
  };
}
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), { visibilityState: 'visible' }),
  );
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('fetch', mocks.status);
  mocks.status.mockImplementation(async (url, options) => {
    if (
      url !== profile.accountUrl + '/api/account/status' ||
      options?.method !== 'POST' ||
      options.body !== '{}' ||
      new Headers(options.headers).get('Authorization') !==
        'Bearer fixture-token'
    )
      throw Error('Unexpected request');
    return grant();
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const setupProfile = {
  ...profile,
  policy: { id: 'fixture-setup', setup: true },
};

const billingProfile = {
  ...profile,
  policy: { id: 'fixture-billing', billing: true },
};

test('Catalog rehearsal profiles do not expose billing or updater access', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  expect(editor.billing).toBeUndefined();
  expect(editor.observeUpdates).toBeUndefined();
  expect(editor.refreshUpdates).toBeUndefined();
  editor.close();
});

test('billing publishes trial and paid status and starts automatic updates after a confirmed paid grant', async () => {
  const f = fixture();
  const editor = await f.open(billingProfile);
  const status = vi.fn();
  const update = vi.fn();
  const trialEndsAt = new Date(Date.now() + 14 * 86_400_000).toISOString();
  const paidUntil = Date.now() + 30 * 86_400_000;
  const requests: unknown[] = [];
  let paid = false;
  mocks.status.mockImplementation(async (url, options) => {
    expect(url).toBe(profile.accountUrl + '/api/account/status');
    requests.push(JSON.parse(String(options?.body)));
    return paid
      ? grant({
          state: 'paid',
          accessUntil: new Date(paidUntil).toISOString(),
          canManage: true,
        })
      : grant({
          state: 'trial',
          accessUntil: trialEndsAt,
          trialEndsAt,
          trialTerm: '14-days',
          automaticUpdates: false,
        });
  });
  editor.billing!.subscribe(status);
  editor.observeUpdates!(update);
  expect(status).toHaveBeenLastCalledWith(undefined, undefined);
  expect(update).toHaveBeenLastCalledWith(null);
  await editor.signIn();
  expect(status).toHaveBeenLastCalledWith(
    expect.objectContaining({ state: 'trial', trialEndsAt }),
    expect.any(Number),
  );
  expect(update).toHaveBeenLastCalledWith({
    mode: 'billing',
    account,
    paidUntil: null,
  });
  paid = true;
  await editor.billing!.refresh();
  expect(status).toHaveBeenLastCalledWith(
    expect.objectContaining({ state: 'paid', canManage: true }),
    expect.any(Number),
  );
  expect(update).toHaveBeenLastCalledWith({
    mode: 'billing',
    account,
    paidUntil,
  });
  await editor.refreshUpdates!(account);
  expect(requests).toEqual([{}, { refreshSubscription: true }, {}]);
  await editor.auth.signOut();
  expect(status).toHaveBeenLastCalledWith(undefined, undefined);
  expect(update).toHaveBeenLastCalledWith(null);
  editor.close();
});

test('management requires the exact account and a verified portal and discards a response after sign-out', async () => {
  const f = fixture();
  const editor = await f.open(billingProfile);
  const portal = 'https://sandbox-customer-portal.paddle.com/session/fixture';
  const late = deferred<Response>();
  const links = vi
    .fn()
    .mockResolvedValueOnce('https://untrusted.invalid/')
    .mockResolvedValueOnce(portal);
  let delayed = false;
  mocks.status.mockImplementation(async (url, options) => {
    expect(new Headers(options?.headers).get('Authorization')).toBe(
      'Bearer fixture-token',
    );
    if (String(url).endsWith('/manage')) {
      if (delayed) return late.promise;
      return Response.json({ url: await links() });
    }
    expect(String(url).endsWith('/status')).toBe(true);
    return grant({
      state: 'paid',
      accessUntil: new Date(Date.now() + 86_400_000).toISOString(),
      canManage: true,
    });
  });
  await editor.signIn();
  await expect(editor.billing!.manage()).rejects.toThrow(
    'payment link could not be verified',
  );
  await expect(editor.billing!.manage()).resolves.toBe(portal);
  delayed = true;
  const rejected = expect(editor.billing!.manage()).rejects.toMatchObject({
    name: 'AbortError',
  });
  await advance();
  expect(mocks.status).toHaveBeenLastCalledWith(
    profile.accountUrl + '/api/account/manage',
    expect.any(Object),
  );
  await editor.auth.signOut();
  late.resolve(Response.json({ url: portal }));
  await rejected;
  await expect(editor.billing!.manage()).rejects.toThrow('Sign in');
  editor.close();
});

test('a paused account can manage its subscription before first Catalog attachment', async () => {
  const f = fixture();
  const editor = await f.open(billingProfile);
  const accountUpdates = vi.fn();
  const portal = 'https://sandbox-customer-portal.paddle.com/session/fixture';
  editor.observeUpdates!(accountUpdates);
  let renewed = false;
  mocks.status.mockImplementation(async (url) => {
    if (String(url).endsWith('/manage')) return Response.json({ url: portal });
    return renewed
      ? grant({
          state: 'paid',
          canManage: true,
          accessUntil: new Date(Date.now() + 86_400_000).toISOString(),
        })
      : grant({
          state: 'expired',
          canSync: false,
          automaticUpdates: false,
          canManage: true,
          accessUntil: new Date(Date.now() - 1).toISOString(),
        });
  });
  await editor.signIn();
  expect(editor.authState.phase).toBe('syncing');
  expect(accountUpdates).toHaveBeenLastCalledWith(null);
  expect(mocks.pass).not.toHaveBeenCalled();
  await expect(editor.billing!.manage()).resolves.toBe(portal);
  expect(f.marker()).toMatchObject({ mode: 'cleanup', account });
  renewed = true;
  await editor.billing!.refresh();
  expect(editor.authState.phase).toBe('signed-in');
  expect(f.marker()).toMatchObject({ mode: 'attached', account });
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  editor.close();
});

test('a checkout rejection cannot retry after the captured storage changes', async () => {
  const f = fixture();
  const editor = await f.open(billingProfile);
  const late = deferred<Response>();
  const checkout = vi.fn(async () => late.promise);
  const trialEndsAt = new Date(Date.now() + 14 * 86_400_000).toISOString();
  mocks.status.mockImplementation(async (url) => {
    if (String(url).endsWith('/checkout')) return checkout();
    return grant({
      state: 'trial',
      trialEndsAt,
      accessUntil: trialEndsAt,
      canSubscribeEarly: true,
      automaticUpdates: false,
    });
  });
  await editor.signIn();
  const rejected = expect(
    editor.billing!.checkout(
      {
        mode: 'deferred',
        offer: 'standard-monthly',
        dueTodayCents: 0,
        firstChargeAt: trialEndsAt,
        cancelBefore: new Date(
          Date.parse(trialEndsAt) - 30 * 60_000,
        ).toISOString(),
      },
      () => true,
    ),
  ).rejects.toThrow('Checkout is unavailable.');
  await advance();
  expect(checkout).toHaveBeenCalledTimes(1);
  f.change({ bytes: 36_000_001 });
  late.resolve(new Response(null, { status: 401 }));
  await rejected;
  expect(checkout).toHaveBeenCalledTimes(1);
  editor.close();
});

function expiredSetup() {
  const end = new Date(Date.now() - 1_000).toISOString();
  return grant({
    state: 'expired',
    canSync: false,
    canResumeSetup: true,
    accessUntil: end,
    setupEndsAt: end,
    automaticUpdates: false,
  });
}

test('expired first sign-in preserves its binding until a deliberate restart and exact readiness', async () => {
  const f = fixture();
  const editor = await f.open(setupProfile);
  const requests: string[] = [];
  const end = new Date(Date.now() + 3_600_000).toISOString();
  mocks.status.mockImplementation(async (url) => {
    const action = new URL(String(url)).pathname.split('/').pop()!;
    requests.push(action);
    if (action === 'status') return expiredSetup();
    if (action === 'setup')
      return grant({ state: 'setup', accessUntil: end, setupEndsAt: end });
    if (action === 'ready') return grant({ state: 'trial', accessUntil: end });
    throw Error('Unexpected account request');
  });
  await editor.signIn();
  expect(editor.authState.phase).toBe('syncing');
  expect(editor.state.setupRestart).toBe('available');
  expect(f.marker()).toMatchObject({ mode: 'cleanup', account });
  await editor.auth.retrySync();
  await advance(60_000);
  expect(requests).toEqual(['status', 'status']);
  expect(mocks.pass).not.toHaveBeenCalled();
  await editor.sync.restartSetup!();
  expect(requests).toEqual(['status', 'status', 'status', 'setup', 'ready']);
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  expect(f.marker()).toMatchObject({ mode: 'attached', account });
  expect(editor.authState.phase).toBe('signed-in');
  expect(editor.state.state).toBe('up-to-date');
  expect(editor.state.setupRestart).toBeUndefined();
  editor.close();
});

test('canceling an initial setup restart aborts the request and suppresses late transport', async () => {
  const f = fixture();
  const editor = await f.open(setupProfile);
  const restart = deferred<Response>();
  const requests = mocks.status.mockImplementation(async (url) =>
    String(url).endsWith('/setup') ? restart.promise : expiredSetup(),
  );
  await editor.signIn();
  const pending = editor.sync.restartSetup!();
  await advance();
  expect(requests.mock.lastCall?.[0]).toBe(
    profile.accountUrl + '/api/account/setup',
  );
  expect(editor.authState.restartingSetup).toBe(true);
  const signal = requests.mock.lastCall?.[1]?.signal;
  await editor.auth.signOut();
  expect(signal?.aborted).toBe(true);
  restart.resolve(grant());
  await pending;
  await advance(60_000);
  expect(f.logout).toHaveBeenCalledTimes(1);
  expect(mocks.pass).not.toHaveBeenCalled();
  expect(editor.authState.phase).toBe('signed-out');
  editor.close();
});

test('an attached expired setup stays writable over capacity and sign-out cancels the restart before transport', async () => {
  const f = fixture();
  f.change({ bytes: 36_000_001 });
  const first = await f.open(setupProfile);
  const end = new Date(Date.now() + 3_600_000).toISOString();
  mocks.status.mockResolvedValueOnce(
    grant({ state: 'setup', accessUntil: end, setupEndsAt: end }),
  );
  mocks.pass.mockImplementationOnce(f.paused);
  await first.signIn();
  expect(first.state.issue).toBe('syncCapacity');
  first.close();
  const restart = deferred<Response>();
  const requests = vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith('/setup')) return restart.promise;
    if (String(url).endsWith('/status')) return expiredSetup();
    throw Error('Unexpected account request');
  });
  mocks.status.mockImplementation(requests);
  const editor = await f.open(setupProfile);
  await advance();
  expect(editor.state.setupRestart).toBe('over-limit');
  expect(f.marker()).toMatchObject({ mode: 'attached', account });
  f.change({ sequence: 1, revision: 1, bytes: 36_000_002 });
  await editor.sync.restartSetup!();
  await editor.sync.retry();
  expect(
    requests.mock.calls.map(([url]) => String(url).split('/').pop()),
  ).toEqual(['status', 'status']);
  f.change({ sequence: 2, revision: 2, bytes: 36_000_000 });
  expect(editor.state.setupRestart).toBe('available');
  const pending = editor.sync.restartSetup!();
  await advance();
  expect(requests.mock.lastCall?.[0]).toBe(
    profile.accountUrl + '/api/account/setup',
  );
  const signal = requests.mock.lastCall?.[1]?.signal;
  await editor.auth.signOut();
  expect(signal?.aborted).toBe(true);
  restart.resolve(grant());
  await pending;
  await advance(60_000);
  expect(f.logout).toHaveBeenCalledTimes(1);
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  expect(editor.state.state).toBe('local-only');
  expect(editor.state.setupRestart).toBeUndefined();
  editor.close();
});

test('an interrupted operator login stays offline until explicit sign-in and cannot attach itself', async () => {
  const f = fixture();
  f.switchSubject('prior-operator');
  const editor = await f.open();
  await advance(60_000);
  expect(mocks.open).not.toHaveBeenCalled();
  expect(f.logout).not.toHaveBeenCalled();
  f.logout.mockImplementationOnce(async () => {
    expect(f.marker()).toMatchObject({ mode: 'cleanup', account: null });
    expect(f.login).not.toHaveBeenCalled();
    expect(mocks.pass).not.toHaveBeenCalled();
    f.switchSubject(null);
  });
  await editor.signIn();
  expect(f.logout).toHaveBeenCalledTimes(1);
  expect(f.login).toHaveBeenCalledTimes(1);
  expect(f.marker()).toMatchObject({ mode: 'attached', account });
  editor.close();
});

test('dismissing sign-in during operator logout cannot start login or attach that session', async () => {
  const f = fixture();
  f.switchSubject(account);
  const wait = deferred<void>();
  f.logout.mockImplementationOnce(async () => {
    await wait.promise;
    f.switchSubject(null);
  });
  const editor = await f.open();
  const request = editor.signIn();
  await advance();
  expect(f.logout).toHaveBeenCalledTimes(1);
  editor.auth.dismiss();
  wait.resolve();
  await request;
  await advance();
  expect(editor.authState.authenticated).toBe(false);
  expect(f.login).not.toHaveBeenCalled();
  expect(mocks.pass).not.toHaveBeenCalled();
  expect(f.marker()).toBeUndefined();
  await editor.signIn();
  expect(f.login).toHaveBeenCalledTimes(1);
  expect(f.marker()).toMatchObject({ mode: 'attached', account });
  editor.close();
});

test('another Send code in the same editor retries interrupted operator logout', async () => {
  const f = fixture();
  f.switchSubject(account);
  f.logout.mockRejectedValueOnce(Error('offline'));
  const editor = await f.open();
  await editor.signIn();
  expect(editor.authState.phase).toBe('email');
  expect(f.login).not.toHaveBeenCalled();
  await editor.auth.submitEmail(email);
  expect(f.logout).toHaveBeenCalledTimes(2);
  expect(f.login).toHaveBeenCalledTimes(1);
  expect(f.marker()).toMatchObject({ mode: 'attached', account });
  editor.close();
});

test('failed operator logout retains the barrier and blocks a new login until reopen and sign-in', async () => {
  const f = fixture();
  f.switchSubject(account);
  f.logout.mockRejectedValueOnce(Error('offline'));
  const editor = await f.open();
  await editor.signIn();
  expect(f.marker()).toMatchObject({ mode: 'cleanup', account: null });
  expect(editor.authState.authenticated).toBe(false);
  expect(f.login).not.toHaveBeenCalled();
  expect(mocks.pass).not.toHaveBeenCalled();
  editor.close();
  const next = await f.open();
  expect(f.logout).toHaveBeenCalledTimes(1);
  await next.signIn();
  expect(f.logout).toHaveBeenCalledTimes(2);
  expect(f.login).toHaveBeenCalledTimes(1);
  expect(f.marker()).toMatchObject({ mode: 'attached', account });
  next.close();
});

test('writes the cleanup barrier before login, resumes only the same subject, and cold starts locally after logout', async () => {
  const f = fixture();
  const notice = vi.fn(async () => {
    expect(mocks.open).toHaveBeenCalledTimes(1);
  });
  const first = await f.open(profile, notice);
  expect(notice).not.toHaveBeenCalled();
  await advance(60000);
  expect(first.state.state).toBe('local-only');
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.status).not.toHaveBeenCalled();
  f.login.mockImplementationOnce(async () => {
    expect(f.marker()).toMatchObject({ mode: 'cleanup' });
    f.switchSubject(account);
  });
  await first.signIn();
  expect(first.authState.phase).toBe('signed-in');
  expect(first.state).toMatchObject({
    state: 'up-to-date',
    pending: false,
    confirmedStorage: { epoch: f.info.epoch, bytes: 4 },
  });
  expect(f.marker()).toMatchObject({
    mode: 'attached',
    account,
    url: profile.databaseUrl,
  });
  expect(mocks.prepare).toHaveBeenCalledWith(profile.policy.id);
  first.close();
  expect(f.release).toHaveBeenCalledTimes(1);
  const original = mocks.open.getMockImplementation()!;
  let release!: () => void;
  const key = new Promise<void>((resolve) => {
    release = resolve;
  });
  mocks.open.mockImplementationOnce(async (...args) => {
    await key;
    return original(...args);
  });
  let settled = false;
  const reopening = f.open(profile, notice).then((editor) => {
    settled = true;
    return editor;
  });
  await advance();
  expect(notice).toHaveBeenCalledTimes(1);
  expect(mocks.open).toHaveBeenCalledTimes(2);
  expect(settled).toBe(false);
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  release();
  const resumed = await reopening;
  expect(notice).toHaveBeenCalledTimes(1);
  await advance();
  expect(mocks.pass).toHaveBeenCalledTimes(2);
  expect(resumed.state.state).toBe('up-to-date');
  await resumed.auth.signOut();
  expect(f.logout).toHaveBeenCalledTimes(1);
  expect(resumed.authState.phase).toBe('signed-out');
  expect(f.marker()).toBeUndefined();
  expect(f.rows.get(ledgerKey)).toMatchObject({ account, baseline: validHead });
  resumed.close();
  const opens = mocks.open.mock.calls.length;
  const cold = await f.open(profile, notice);
  expect(notice).toHaveBeenCalledTimes(1);
  f.save();
  await advance(60000);
  expect(cold.state.state).toBe('local-only');
  expect(mocks.open).toHaveBeenCalledTimes(opens);
  expect(mocks.pass).toHaveBeenCalledTimes(2);
  cold.close();
});

test('checks entitlement after sign-in, leaves setup local, and retries only after a verified grant', async () => {
  const f = fixture();
  const editor = await f.open();
  mocks.status.mockImplementationOnce(async () => {
    expect(f.marker()).toMatchObject({ mode: 'cleanup', account });
    expect(f.login).toHaveBeenCalledTimes(1);
    return grant({
      state: 'setup',
      automaticUpdates: false,
      accessUntil: new Date(Date.now() + 60_000).toISOString(),
    });
  });
  await editor.signIn();
  expect(mocks.status).toHaveBeenCalledTimes(1);
  expect(mocks.pass).not.toHaveBeenCalled();
  expect(editor.state).toMatchObject({
    issue: 'syncDenied',
    lastConfirmed: null,
  });
  expect(f.marker()).toMatchObject({ mode: 'cleanup', account });

  f.save();
  expect(f.info.sequence).toBe(1);
  await editor.auth.retrySync();
  expect(mocks.status).toHaveBeenCalledTimes(2);
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  expect(mocks.pass.mock.calls[0][0].expectedEpoch).toBe(f.info.epoch);
  expect(editor.state.state).toBe('up-to-date');
  editor.close();
});

test('a renewal outage keeps local saves and suppresses cloud traffic until a later grant succeeds', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  const lastConfirmed = editor.state.lastConfirmed;
  mocks.status.mockRejectedValueOnce(Error('service unavailable'));
  f.save();
  await advance(350);
  expect(f.info.sequence).toBe(1);
  expect(editor.state).toMatchObject({
    issue: 'syncUnavailable',
    lastConfirmed,
  });
  expect(mocks.head).not.toHaveBeenCalled();
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  await advance(30_000);
  expect(mocks.pass).toHaveBeenCalledTimes(2);
  expect(editor.state.state).toBe('up-to-date');
  editor.close();
});

test('Catalog attempts annotate only the selected troubleshooting timeline with a safe phase and cause', async () => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const f = fixture();
  const editor = await f.open();
  const d = diagnostics();
  try {
    await editor.signIn();
    expect(mocks.pass.mock.calls[0][4]).toBeUndefined();
    expect(d.sessions).toEqual([]);

    d.start();
    const privateValue = 'raw upstream message with account and note data';
    mocks.pass.mockImplementationOnce(
      async (_request, _signal, _identity, _adopt, progress) => {
        progress?.('publication');
        throw new CatalogSyncError('network', privateValue);
      },
    );
    f.save();
    await advance(350);
    expect(editor.state.issue).toBe('syncFailed');
    await advance(30_000);
    expect(editor.state.state).toBe('up-to-date');
    d.stop();

    const report = attachment('troubleshooting.json', d.sessions[0].events);
    expect(JSON.parse(report.text)).toMatchObject([
      {
        result: 'Sync check failed · Publishing changes · Connection failed',
        sync: {
          outcome: 'failed',
          failure: { stage: 'publication', category: 'network' },
        },
      },
      { result: 'Sync check confirmed', sync: { outcome: 'confirmed' } },
    ]);
    expect(report.text).not.toContain(privateValue);
    expect(report.text).not.toContain(account);
    expect(report.text).not.toContain(f.info.epoch);
  } finally {
    detachDiagnostics();
    editor.close();
  }
});

test('an expiring grant cuts off credentials and prevents a late pass from confirming', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  const lastConfirmed = editor.state.lastConfirmed;
  mocks.status.mockImplementationOnce(async () =>
    grant({
      state: 'trial',
      automaticUpdates: false,
      accessUntil: new Date(Date.now() + 2000).toISOString(),
    }),
  );
  const wait = deferred<SyncResult>();
  mocks.pass.mockReturnValueOnce(wait.promise);
  f.save();
  await advance(350);
  const [, signal, identity] = mocks.pass.mock.calls[1];
  expect(signal.aborted).toBe(false);
  await advance(2000);
  expect(signal.aborted).toBe(true);
  await expect(identity.token(account, signal)).rejects.toMatchObject({
    issue: 'syncDenied',
  });
  wait.resolve(await f.confirmed());
  await advance();
  expect(editor.state).toMatchObject({ issue: 'syncDenied', lastConfirmed });
  expect(f.marker()).toMatchObject({ mode: 'attached', account });
  await advance(1000);
  expect(editor.state.state).toBe('up-to-date');
  editor.close();
});

test('sign-out drains a canceled grant check without allowing its late reply to authorize transport', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  const wait = deferred<Response>();
  mocks.status.mockReturnValueOnce(wait.promise);
  f.save();
  await advance(350);
  expect(mocks.status).toHaveBeenCalledTimes(2);
  const signal = mocks.status.mock.calls[1][1]?.signal;
  await editor.auth.signOut();
  expect(signal?.aborted).toBe(true);
  expect(f.logout).toHaveBeenCalledTimes(1);
  wait.resolve(grant());
  await advance(60_000);
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  expect(mocks.head).not.toHaveBeenCalled();
  expect(editor.state.state).toBe('local-only');
  editor.close();
});
test('checks the retained ledger before sending notes and refuses a cache switched to another account on reopen', async () => {
  const f = fixture();
  const first = await f.open();
  await first.signIn();
  first.close();
  f.switchSubject('different-user');
  const resumed = await f.open();
  await advance();
  expect(resumed.state.state).toBe('needs-sync');
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  await resumed.auth.signOut();
  f.login.mockImplementationOnce(async () => {
    f.switchSubject('different-user');
  });
  await resumed.signIn();
  expect(resumed.authState.error).toBeTruthy();
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  resumed.close();
});
test('retains exact consent through review, rechecks changed counts, and installs incoming notes behind the editor barrier', async () => {
  const f = fixture();
  const editor = await f.open();
  const review = f.review();
  mocks.pass.mockResolvedValueOnce({ status: 'merge', review });
  await editor.signIn();
  expect(editor.authState.join).toEqual({ localNotes: 1, cloudNotes: 2 });
  expect(f.marker()).toMatchObject({ mode: 'cleanup' });
  editor.auth.dismiss();
  f.change({ sequence: 1, revision: 1, items: 3 });
  await advance(60000);
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  await editor.sync.retry();
  expect(editor.authState.open).toBe(true);
  const revised = f.review();
  mocks.pass.mockResolvedValueOnce({ status: 'merge', review: revised });
  await editor.auth.mergeNotes!();
  expect(mocks.pass.mock.calls[1][0].consent).toEqual(review);
  expect(editor.authState.join?.localNotes).toBe(3);
  const incoming = {
    ...f.info,
    epoch: id(),
    sequence: 0,
    revision: 0,
    items: 5,
    bytes: 12,
    recovery: 1,
  };
  mocks.pass.mockImplementationOnce(async (_, __, ___, adopt) => {
    if (!(await adopt(async () => incoming))) throw Error('Editor unavailable');
    return f.confirmed();
  });
  await editor.auth.mergeNotes!();
  expect(mocks.pass.mock.calls[2][0].consent).toEqual(revised);
  expect(f.adoptCatalog).toHaveBeenCalledTimes(1);
  expect(f.adopt).toHaveBeenCalledWith(incoming);
  expect(editor.authState.phase).toBe('signed-in');
  expect(editor.state).toMatchObject({
    state: 'up-to-date',
    recoveries: 1,
    confirmedStorage: { epoch: incoming.epoch, bytes: 12 },
  });
  await editor.sync.exportRecovery();
  expect(f.exportBackup).toHaveBeenCalledTimes(1);
  editor.close();
});
test('flush failure prevents logout, and a timed out logout stays offline until explicit cleanup with a fresh adapter', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  f.flush.mockResolvedValueOnce(false);
  await editor.auth.signOut();
  expect(editor.authState.authenticated).toBe(true);
  expect(f.logout).not.toHaveBeenCalled();
  expect(f.marker()).toMatchObject({ mode: 'attached' });
  f.logout.mockImplementationOnce(async () => {
    expect(f.marker()).toMatchObject({ mode: 'cleanup', account });
    throw Error('timeout');
  });
  await editor.auth.signOut();
  expect(editor.authState.error).toBeTruthy();
  f.save();
  await advance(60000);
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  editor.close();
  const reopened = await f.open();
  await advance(60000);
  expect(mocks.open).toHaveBeenCalledTimes(1);
  expect(reopened.state.state).toBe('needs-sync');
  await reopened.sync.retry();
  expect(mocks.open).toHaveBeenCalledTimes(2);
  expect(f.logout).toHaveBeenCalledTimes(2);
  expect(reopened.state.state).toBe('local-only');
  reopened.close();
});
test('aborts an in-flight pass before logout, drains it, and suppresses queued retries and late installs', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  const wait = deferred<SyncResult>();
  mocks.pass.mockReturnValueOnce(wait.promise);
  f.save();
  await advance(1500);
  const [, signal, , adopt] = mocks.pass.mock.calls[1];
  const retry = editor.sync.retry();
  const logout = editor.auth.signOut();
  await advance();
  expect(signal.aborted).toBe(true);
  expect(f.logout).not.toHaveBeenCalled();
  await adopt(async () => f.info).catch(() => false);
  expect(f.adopt).not.toHaveBeenCalled();
  wait.resolve(await f.confirmed());
  await Promise.all([retry, logout]);
  await advance(60000);
  expect(f.logout).toHaveBeenCalledTimes(1);
  expect(mocks.pass).toHaveBeenCalledTimes(2);
  expect(editor.state.state).toBe('local-only');
  editor.close();
});
test('a late login completion after cancellation cannot start sync or attach the account', async () => {
  const f = fixture();
  const editor = await f.open();
  const wait = deferred<void>();
  f.login.mockImplementationOnce(async () => {
    await wait.promise;
    f.switchSubject(account);
  });
  const request = editor.signIn();
  await advance();
  expect(f.login).toHaveBeenCalledTimes(1);
  editor.auth.dismiss();
  wait.resolve();
  await request;
  await advance();
  expect(editor.authState.authenticated).toBe(false);
  expect(mocks.pass).not.toHaveBeenCalled();
  expect(f.marker()).toBeUndefined();
  editor.close();
});
test.each(['sequence', 'incomingRevision', 'epoch'] as const)(
  'never confirms a newer %s, even with equal byte counts',
  async (field) => {
    const f = fixture();
    const editor = await f.open();
    const wait = deferred<SyncResult>();
    mocks.pass.mockReturnValueOnce(wait.promise);
    const signIn = editor.signIn();
    await advance();
    const reply = await f.confirmed();
    f.change({ revision: 1, [field]: field === 'epoch' ? id() : 1 });
    wait.resolve(reply);
    await signIn;
    expect(editor.state.state).not.toBe('up-to-date');
    expect(editor.state.lastConfirmed).toBeNull();
    expect(editor.state.confirmedStorage).toBeUndefined();
    editor.close();
  },
);
test('overage stays pending while local saves continue, and a later first join requests new consent', async () => {
  const f = fixture();
  f.change({ bytes: 36_000_001 });
  const editor = await f.open();
  mocks.pass.mockImplementationOnce(f.paused);
  await editor.signIn();
  expect(editor.authState.phase).toBe('signed-in');
  expect(editor.state).toMatchObject({
    state: 'needs-sync',
    pending: true,
    issue: 'syncCapacity',
  });
  f.change({ sequence: 1, revision: 1, bytes: 36_000_000 });
  const review = f.review();
  mocks.pass.mockResolvedValueOnce({ status: 'merge', review });
  await advance(1500);
  expect(editor.authState).toMatchObject({
    open: true,
    phase: 'syncing',
    join: { localNotes: 1, cloudNotes: 2 },
  });
  await editor.auth.mergeNotes!();
  expect(editor.state).toMatchObject({
    state: 'up-to-date',
    confirmedStorage: { bytes: 36_000_000 },
  });
  editor.close();
});
test('draft-only changes are local, unchanged heads poll cheaply, and reconnect checks for new work', async () => {
  const f = fixture();
  const editor = await f.open();
  vi.setSystemTime(new Date('2026-07-02T12:00:00Z'));
  await editor.signIn();
  // The initial upload has no common baseline yet. One full check on the
  // next grant makes overdue Trash eligible before cheap polling begins.
  f.change({ revision: 1, drafts: 1 });
  await advance(60000);
  expect(mocks.pass).toHaveBeenCalledTimes(2);
  expect(mocks.pass.mock.calls[0][0]).not.toHaveProperty('sweepAt');
  expect(mocks.pass.mock.calls[1][0].sweepAt).toBe(
    Date.parse('2026-07-02T12:00:30Z'),
  );
  expect(mocks.head).toHaveBeenCalledWith(
    expect.anything(),
    account,
    profile.databaseUrl,
    expect.any(AbortSignal),
    validHead,
    expect.objectContaining({ manifest: f.table }),
  );
  vi.stubGlobal('navigator', { onLine: false });
  window.dispatchEvent(new Event('offline'));
  expect(editor.state.state).toBe('offline');
  vi.stubGlobal('navigator', { onLine: true });
  mocks.head.mockResolvedValueOnce({
    ...validHead,
    id: id(),
    revision: 2,
    base: 1,
  });
  window.dispatchEvent(new Event('online'));
  await advance();
  expect(mocks.pass).toHaveBeenCalledTimes(3);
  editor.close();
});
test('dismissing an unresolved provider login releases the adapter before the provider responds', async () => {
  const f = fixture();
  const editor = await f.open();
  const wait = deferred<void>();
  f.login.mockReturnValueOnce(wait.promise);
  const old = editor.signIn();
  await advance();
  editor.auth.dismiss();
  await advance();
  expect(f.release).toHaveBeenCalled();
  expect(f.logout).toHaveBeenCalled();
  expect(editor.state.state).toBe('local-only');
  await editor.signIn();
  expect(editor.authState.phase).toBe('signed-in');
  wait.resolve();
  await old;
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  editor.close();
});

test('an offline transition during a head probe keeps its previous timestamp until a successful reconnect', async () => {
  const f = fixture();
  const editor = await f.open();
  vi.setSystemTime(new Date('2026-07-02T12:00:00Z'));
  await editor.signIn();
  await editor.sync.retry();
  const confirmed = editor.state.lastConfirmed;
  const wait = deferred<Head>();
  mocks.head.mockReturnValueOnce(wait.promise);
  await advance(1000);
  const pending = editor.sync.retry();
  await advance();
  vi.stubGlobal('navigator', { onLine: false });
  window.dispatchEvent(new Event('offline'));
  wait.resolve(validHead);
  await pending;
  expect(editor.state).toMatchObject({
    state: 'offline',
    lastConfirmed: confirmed,
  });
  vi.stubGlobal('navigator', { onLine: true });
  window.dispatchEvent(new Event('online'));
  await advance();
  expect(editor.state.state).toBe('up-to-date');
  editor.close();
});

test('a missing retained account ledger cannot turn an attached session into a first upload', async () => {
  const f = fixture();
  const first = await f.open();
  await first.signIn();
  first.close();
  f.rows.delete(ledgerKey);
  const notice = vi.fn(async () => {});
  await expect(f.open(profile, notice)).rejects.toThrow();
  expect(notice).toHaveBeenCalledTimes(1);
  expect(f.marker()).toMatchObject({ mode: 'attached' });
  const second = await f.open();
  await advance();
  expect(mocks.open).toHaveBeenCalledTimes(1);
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  expect(second.state).toMatchObject({
    state: 'needs-sync',
    issue: 'syncSignIn',
  });
  second.close();
});

test('the failed sign-out marker write prevents logout and blocks automatic reconnection', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  f.table.put.mockRejectedValueOnce(Error('local storage full'));
  await editor.auth.signOut();
  expect(editor.authState.error).toBeTruthy();
  expect(f.logout).not.toHaveBeenCalled();
  f.save();
  window.dispatchEvent(new Event('focus'));
  await advance(60000);
  expect(mocks.open).toHaveBeenCalledTimes(1);
  await editor.sync.retry();
  expect(editor.authState.phase).toBe('signed-out');
  expect(f.logout).toHaveBeenCalledTimes(1);
  editor.close();
});

test('unverified or foreign issuer markers leave notes and export available without opening credentials', async () => {
  const f = fixture();
  f.rows.set(sessionKey, {
    key: sessionKey,
    url: 'https://other.dexie.cloud',
    mode: 'attached',
    account,
  });
  const editor = await f.open();
  expect(editor.state.state).toBe('local-only');
  await editor.sync.exportRecovery();
  expect(f.exportBackup).toHaveBeenCalledTimes(1);
  expect(mocks.open).not.toHaveBeenCalled();
  editor.close();
});

test('a different SDK subject cannot take ownership while the sign-in checkpoint waits', async () => {
  const f = fixture();
  const editor = await f.open();
  const wait = deferred<boolean>();
  f.flush.mockReturnValueOnce(wait.promise);
  const login = editor.signIn();
  await advance();
  f.switchSubject('replacement');
  wait.resolve(true);
  await login;
  expect(mocks.pass).not.toHaveBeenCalled();
  expect(editor.authState.error).toBeTruthy();
  expect(f.marker()).toMatchObject({ mode: 'cleanup', account });
  editor.close();
});

test('a replacement cannot inherit the previous sign-in attempt during a checkpoint', async () => {
  const f = fixture();
  const editor = await f.open();
  const wait = deferred<boolean>();
  f.flush.mockReturnValueOnce(wait.promise);
  const login = editor.signIn();
  await advance();
  f.change({ epoch: id() });
  wait.resolve(true);
  await login;
  expect(mocks.pass).not.toHaveBeenCalled();
  expect(editor.authState.error).toBeTruthy();
  expect(f.marker()).toMatchObject({ mode: 'cleanup', account });
  editor.close();
});

test('a newer saved command gets a prompt follow-up after it overtakes a failing pass', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  const wait = deferred<void>();
  mocks.pass.mockImplementationOnce(async () => {
    await wait.promise;
    throw Error('The library changed during confirmation.');
  });
  f.save();
  await advance(1500);
  expect(mocks.pass).toHaveBeenCalledTimes(2);
  f.save();
  f.save();
  wait.resolve();
  await advance(2000);
  expect(mocks.pass).toHaveBeenCalledTimes(3);
  expect(editor.state.state).toBe('up-to-date');
  editor.close();
});

test('an incoming commit already permitted finishes rebinding before credential cleanup', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  const wait = deferred<Manifest>();
  mocks.pass.mockImplementationOnce(async (_, __, ___, adopt) => {
    await adopt(() => wait.promise);
    return f.confirmed();
  });
  f.save();
  await advance(1500);
  expect(f.adoptCatalog).toHaveBeenCalledTimes(1);
  const logout = editor.auth.signOut();
  await advance();
  expect(f.logout).not.toHaveBeenCalled();
  wait.resolve({ ...f.info, revision: 2, incomingRevision: 2 });
  await logout;
  expect(f.adopt).toHaveBeenCalledBefore(f.logout);
  expect(editor.state.state).toBe('local-only');
  editor.close();
});

test('closing during a pass rejects late adoption, removes reconnect listeners, and keeps the marker for reopen', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  const wait = deferred<SyncResult>();
  mocks.pass.mockReturnValueOnce(wait.promise);
  f.save();
  await advance(1500);
  const [, signal, , adopt] = mocks.pass.mock.calls[1];
  editor.lifetime.abort();
  editor.close();
  expect(signal.aborted).toBe(true);
  await adopt(async () => f.info).catch(() => false);
  expect(f.adopt).not.toHaveBeenCalled();
  wait.resolve(await f.confirmed());
  window.dispatchEvent(new Event('online'));
  await advance(60000);
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(f.marker()).toMatchObject({ mode: 'attached', account });
  expect(mocks.pass).toHaveBeenCalledTimes(2);
});
test('a mismatched confirmation cannot authorize a signed-in restart, and explicit retry rechecks the account', async () => {
  const f = fixture();
  const editor = await f.open();
  mocks.pass.mockImplementationOnce(async () => {
    await f.confirmed();
    return { status: 'confirmed', head: { ...validHead, id: id() } };
  });
  await editor.signIn();
  expect(editor.state.lastConfirmed).toBeNull();
  expect(editor.authState.error).toBeTruthy();
  expect(f.marker()).toMatchObject({ mode: 'cleanup', account });
  await editor.auth.retrySync();
  expect(editor.state.state).toBe('up-to-date');
  expect(f.marker()).toMatchObject({ mode: 'attached', account });
  editor.close();
});
test('the account stays local after interrupted cleanup even if the provider succeeded before the final storage failure', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  vi.spyOn(f.table, 'delete').mockRejectedValueOnce(Error('interrupted'));
  await editor.auth.signOut();
  expect(f.logout).toHaveBeenCalledTimes(1);
  expect(f.marker()).toMatchObject({ mode: 'cleanup', account });
  window.dispatchEvent(new Event('online'));
  await advance(60000);
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  await editor.auth.signOut();
  expect(mocks.open).toHaveBeenCalledTimes(2);
  expect(editor.authState.phase).toBe('signed-out');
  expect(f.marker()).toBeUndefined();
  editor.close();
});

test('canceling a sign-in queued behind interrupted logout does not open another provider session', async () => {
  const f = fixture();
  f.rows.set(sessionKey, {
    key: sessionKey,
    url: profile.databaseUrl,
    mode: 'cleanup',
    account,
  });
  const editor = await f.open();
  const wait = deferred<void>();
  f.logout.mockReturnValueOnce(wait.promise);
  const retry = editor.sync.retry();
  await advance();
  const canceled = editor.signIn();
  await advance();
  editor.auth.dismiss();
  wait.resolve();
  await Promise.all([retry, canceled]);
  await advance();
  expect(mocks.open).toHaveBeenCalledTimes(1);
  expect(f.login).not.toHaveBeenCalled();
  expect(editor.state.state).toBe('local-only');
  expect(f.marker()).toBeUndefined();
  editor.close();
});

test('a missing worker response after commit rebinds from the verified durable manifest', async () => {
  const f = fixture();
  const editor = await f.open();
  await editor.signIn();
  f.save();
  const committed = {
    ...f.info,
    revision: f.info.revision + 1,
    incomingRevision: f.info.revision + 1,
  };
  const previous = f.table.get;
  mocks.pass.mockImplementationOnce(async (_, __, ___, adopt) => {
    await adopt(async () => {
      f.table.get = async (key: string) =>
        key === 'active' ? committed : previous(key);
      throw Error('Worker disconnected');
    });
    throw Error('Retry confirmation');
  });
  await advance(500);
  expect(mocks.pass).toHaveBeenCalledTimes(2);
  expect(f.adopt).toHaveBeenCalledWith(committed);
  expect(editor.state.state).not.toBe('up-to-date');
  await advance(1100);
  expect(mocks.pass).toHaveBeenCalledTimes(3);
  expect(editor.state.state).toBe('up-to-date');
  editor.close();
});

test('sign-in Retry completes a held handoff before capturing the next pass', async () => {
  const f = fixture();
  const editor = await f.open();
  const state: { catalogRecovery?: string[] } = {};
  Object.assign(f.controller, { state });
  mocks.pass.mockImplementationOnce(async () => {
    state.catalogRecovery = ['Late'];
    throw Error('Recovery pending');
  });
  await editor.signIn();
  expect(editor.authState.phase).toBe('syncing');
  f.flush.mockResolvedValueOnce(false);
  await editor.auth.retrySync();
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  f.flush.mockImplementationOnce(async () => {
    delete state.catalogRecovery;
    return true;
  });
  await editor.auth.retrySync();
  expect(mocks.pass).toHaveBeenCalledTimes(2);
  expect(editor.authState.phase).toBe('signed-in');
  editor.close();
});

test('a failed saved key open preserves the account and a retry starts a fresh attempt', async () => {
  const f = fixture();
  const first = await f.open();
  await first.signIn();
  first.close();
  const before = f.marker();
  const notice = vi.fn(async () => {});
  mocks.open.mockRejectedValueOnce(Error('Key unavailable'));
  await expect(f.open(profile, notice)).rejects.toThrow('Key unavailable');
  expect(f.marker()).toEqual(before);
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  const next = await f.open(profile, notice);
  await advance();
  expect(notice).toHaveBeenCalledTimes(2);
  expect(next.state.state).toBe('up-to-date');
  next.close();
});

test('a stalled saved Mac session can open the same notes locally without an account pass', async () => {
  const f = fixture();
  const first = await f.open();
  await first.signIn();
  first.close();
  const skip = new AbortController();
  mocks.open.mockImplementationOnce(async (_url, signal) => {
    await new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason)),
    );
    throw Error('Unexpected completion');
  });
  const opening = f.open(profile, async () => skip.signal);
  await advance();
  expect(mocks.open).toHaveBeenCalledTimes(2);
  skip.abort();
  const local = await opening;
  expect(local.auth).toBeUndefined();
  expect(local.sync).toBeUndefined();
  expect(f.marker()).toMatchObject({ mode: 'attached', account });
  expect(mocks.pass).toHaveBeenCalledTimes(1);
  local.close();
  const resumed = await f.open(profile, async () => {});
  await advance();
  expect(resumed.state.state).toBe('up-to-date');
  resumed.close();
});

test('failed compatibility refresh cannot reopen updater admission on an unrelated save', async () => {
  const f = fixture();
  const editor = await f.open(billingProfile);
  await editor.signIn();
  const discover = vi.fn();
  const schedule = observeMacAutomaticUpdates(
    editor.observeUpdates!,
    editor.refreshUpdates!,
    discover,
  );
  try {
    await advance();
    expect(discover).toHaveBeenCalledTimes(1);
    mocks.status.mockResolvedValueOnce(new Response(null, { status: 409 }));
    schedule.resume();
    await advance();
    expect(discover.mock.calls[0][0].current()).toBe(false);
    f.save();
    await advance(10);
    expect(discover).toHaveBeenCalledTimes(1);
    await advance(400);
    expect(discover).toHaveBeenCalledTimes(2);
  } finally {
    schedule.stop();
    editor.close();
  }
});

test('a direct sign-in retry cannot overtake an outstanding subscription refresh', async () => {
  const f = fixture();
  const editor = await f.open(billingProfile);
  const closed = () =>
    grant({
      state: 'expired',
      canSync: false,
      automaticUpdates: false,
      accessUntil: new Date(Date.now() - 1).toISOString(),
    });
  mocks.status.mockResolvedValueOnce(closed());
  await editor.signIn();
  expect(editor.authState.phase).toBe('syncing');
  const pending = deferred<Response>();
  mocks.status.mockImplementationOnce(() => pending.promise);
  const refresh = editor.billing!.refresh();
  await advance();
  expect(mocks.status).toHaveBeenCalledTimes(2);
  await editor.auth.retrySync();
  expect(mocks.status).toHaveBeenCalledTimes(2);
  pending.resolve(closed());
  await refresh;
  await editor.auth.retrySync();
  expect(editor.authState.phase).toBe('signed-in');
  editor.close();
});
