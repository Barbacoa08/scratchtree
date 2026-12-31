import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DXCUserInteraction, UserLogin } from 'dexie-cloud-addon';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import { openCatalogIdentity } from '../../src/lib/catalog/cloud-identity';

const sdk = vi.hoisted(() => {
  const config = vi.fn();
  const stores = vi.fn();
  const open = vi.fn(async () => {});
  const close = vi.fn();
  const login = vi.fn(async () => {});
  const logout = vi.fn(async () => {});
  const subscribe = vi.fn(() => ({ unsubscribe() {} }));
  const prompt = { value: undefined as DXCUserInteraction | undefined };
  const instantiate = vi.fn();
  const guest: UserLogin = { claims: {}, lastLogin: new Date(0) };
  const user = { value: guest };
  const userListeners = new Set<(user: UserLogin) => void>();
  function publishUser(next: UserLogin) {
    user.value = next;
    for (const listener of userListeners) listener(next);
  }
  return {
    config,
    stores,
    open,
    close,
    login,
    logout,
    subscribe,
    prompt,
    instantiate,
    guest,
    user,
    userListeners,
    publishUser,
    renew: vi.fn(),
  };
});

vi.mock('dexie', () => ({
  default: class {
    constructor(name: string, options: { addons: unknown[] }) {
      sdk.instantiate(name, options);
    }
    version() {
      return { stores: sdk.stores };
    }
    private opened = false;
    async open() {
      await sdk.open();
      this.opened = true;
    }
    close() {
      this.opened = false;
      sdk.close();
    }
    isOpen() {
      return this.opened;
    }
    cloud = {
      configure: sdk.config,
      currentUser: {
        getValue: () => sdk.user.value,
        subscribe(listener: (user: UserLogin) => void) {
          sdk.userListeners.add(listener);
          listener(sdk.user.value);
          return { unsubscribe: () => sdk.userListeners.delete(listener) };
        },
      },
      userInteraction: {
        subscribe: sdk.subscribe,
        getValue: () => sdk.prompt.value,
      },
      login: sdk.login,
      logout: sdk.logout,
    };
  },
}));
vi.mock('dexie-cloud-addon', () => ({ default: () => {} }));
vi.mock('../../src/lib/sync/account-token', () => ({
  renewAccountToken: async (...args: unknown[]) =>
    (await sdk.renew(...args)).token,
  renewAccountTokenWithExpiry: sdk.renew,
}));

const issuer = 'https://fixture.dexie.cloud';
const signal = () => new AbortController().signal;

function signedIn(
  userId: string,
  accessTokenExpiration = new Date(Date.now() + 60_000),
): UserLogin {
  return {
    userId,
    claims: { sub: userId },
    lastLogin: new Date(),
    isLoggedIn: true,
    accessToken: 'fixture-bearer',
    accessTokenExpiration,
    refreshToken: 'fixture-refresh',
  };
}

function deferred() {
  let finish!: () => void;
  const promise = new Promise<void>((resolve) => (finish = resolve));
  return { promise, finish };
}

function renewed(token: string, expiresAt = Date.now() + 120_000) {
  return { token, expiresAt };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('indexedDB', { databases: async () => [] });
  vi.stubGlobal('navigator', {
    locks: {
      request: (_name: string, _options: unknown, run: () => Promise<void>) =>
        run(),
    },
  });
  sdk.user.value = sdk.guest;
  sdk.userListeners.clear();
  sdk.prompt.value = undefined;
});
afterEach(() => vi.unstubAllGlobals());

describe('catalog identity isolation', () => {
  it.each([
    cloudConfiguration.databaseUrl,
    cloudConfiguration.databaseUrl + '/',
    'https://fixture.dexie.cloud/library',
    'https://user@fixture.dexie.cloud',
    'https://fixture.dexie.cloud?x=1',
    'https://fixture.dexie.cloud#x',
    'https://other.example',
  ])('refuses an unsafe issuer before opening storage (%s)', async (url) => {
    await expect(openCatalogIdentity(url, signal())).rejects.toThrow();
    expect(sdk.instantiate).not.toHaveBeenCalled();
  });

  it('configures issuer-specific login caches without shared publication tables', async () => {
    const first = await openCatalogIdentity(issuer + '/', signal());
    const second = await openCatalogIdentity(
      'https://other-fixture.dexie.cloud',
      signal(),
    );
    try {
      const names = sdk.instantiate.mock.calls.map(([name]) => name);
      expect(names[0]).toBe(
        'scratchtree-catalog-identity-v2-fixture.dexie.cloud',
      );
      expect(names[0]).not.toBe(names[1]);
      expect(sdk.stores.mock.calls).toEqual([[{}], [{}]]);
      expect(sdk.config.mock.calls[0][0]).toMatchObject({
        databaseUrl: issuer,
        requireAuth: false,
        customLoginGui: true,
        tryUseServiceWorker: false,
        disableEagerSync: true,
        disableWebSocket: true,
        socialAuth: false,
        unsyncedTables: ['members', 'roles', 'realms'],
      });
      expect(sdk.config).toHaveBeenCalledBefore(sdk.open);
      expect(first.subject()).toBeNull();
      expect(sdk.login).not.toHaveBeenCalled();
    } finally {
      first.close();
      second.close();
    }
  });

  it('rejects an unsolicited OAuth callback before creating storage', async () => {
    vi.stubGlobal('location', new URL('https://editor.invalid/?dxc-auth=x'));
    await expect(openCatalogIdentity(issuer, signal())).rejects.toThrow();
    expect(sdk.instantiate).not.toHaveBeenCalled();
  });

  it('keeps a saved Mac session opening past the request deadline', async () => {
    const loading = deferred();
    sdk.open.mockReturnValue(loading.promise);
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal);
    try {
      const opening = openCatalogIdentity(
        issuer,
        signal(),
        false,
        'mac-resume',
      );
      await vi.waitFor(() => expect(sdk.open).toHaveBeenCalledOnce());
      deadline.abort(new Error('request deadline'));
      loading.finish();
      const resumed = await opening;
      expect(sdk.close).not.toHaveBeenCalled();
      resumed.close();
    } finally {
      loading.finish();
      timeout.mockRestore();
    }
  });

  it('closes a pending SDK open on abort', async () => {
    const loading = deferred();
    sdk.open.mockReturnValue(loading.promise);
    const controller = new AbortController();
    const opening = openCatalogIdentity(issuer, controller.signal);
    await vi.waitFor(() => expect(sdk.open).toHaveBeenCalledOnce());
    controller.abort(new Error('open cancelled'));
    await expect(opening).rejects.toThrow('open cancelled');
    expect(sdk.close).toHaveBeenCalledOnce();
    loading.finish();
  });
});

describe('catalog identity lifecycle', () => {
  it('cancels an SDK login prompt when session ownership is aborted', async () => {
    const controller = new AbortController();
    const pending = deferred();
    const cancel = vi.fn(pending.finish);
    sdk.prompt.value = {
      type: 'otp',
      onCancel: cancel,
      onSubmit() {},
      title: 'Code',
      submitLabel: 'Verify',
      cancelLabel: 'Cancel',
      alerts: [],
      fields: { otp: { type: 'text', label: 'Code' } },
    };
    sdk.login.mockReturnValue(pending.promise);
    const identity = await openCatalogIdentity(issuer, controller.signal);
    const login = identity.login.login({
      email: 'fixture@example.invalid',
      grant_type: 'otp',
      intent: 'login',
    });
    await vi.waitFor(() => expect(sdk.login).toHaveBeenCalledOnce());
    controller.abort(new Error('session closed'));
    await expect(login).rejects.toThrow('session closed');
    expect(cancel).toHaveBeenCalledOnce();
    expect(sdk.close).toHaveBeenCalledOnce();
  });

  it('passes only an explicit login-only OTP attempt to the provider', async () => {
    const identity = await openCatalogIdentity(issuer, signal());
    const hints = {
      email: 'fixture@example.invalid',
      grant_type: 'otp',
      intent: 'login',
    } as const;
    try {
      await expect(
        identity.login.login({ ...hints, provider: 'fixture' }),
      ).rejects.toThrow();
      await expect(
        identity.login.login({ ...hints, intent: 'register' }),
      ).rejects.toThrow();
      await expect(
        identity.login.login({ ...hints, email: 'fixture@demo.local' }),
      ).rejects.toThrow();
      await identity.login.login(hints);
      expect(sdk.login.mock.calls).toEqual([[hints]]);
    } finally {
      identity.close();
    }
  });

  it('returns a current bearer only for the exact bound subject', async () => {
    sdk.user.value = signedIn('fixture-user');
    const identity = await openCatalogIdentity(issuer, signal());
    try {
      expect(identity.subject()).toBe('fixture-user');
      await expect(identity.token('Fixture-user', signal())).rejects.toThrow();
      await expect(identity.token('fixture-user', signal())).resolves.toBe(
        'fixture-bearer',
      );
      expect(sdk.renew).not.toHaveBeenCalled();
    } finally {
      identity.close();
    }
  });

  it('reports login state to the auth controller without exposing credentials', async () => {
    sdk.user.value = signedIn('fixture-user');
    const identity = await openCatalogIdentity(issuer, signal());
    try {
      const user = identity.login.currentUser.getValue();
      expect(user.isLoggedIn).toBe(true);
      expect(user.userId).toBe('fixture-user');
      expect(user.accessToken).toBeUndefined();
      expect(user.refreshToken).toBeUndefined();
    } finally {
      identity.close();
    }
  });

  it('can renew once on a rejected bearer even while both caches appear current', async () => {
    sdk.user.value = signedIn('fixture-user', new Date(Date.now() + 600000));
    sdk.renew
      .mockResolvedValueOnce(renewed('first'))
      .mockResolvedValueOnce(renewed('second'));
    const identity = await openCatalogIdentity(issuer, signal());
    try {
      expect(await identity.token('fixture-user', signal())).toBe(
        'fixture-bearer',
      );
      expect(await identity.token('fixture-user', signal(), true)).toBe(
        'first',
      );
      expect(await identity.token('fixture-user', signal(), true)).toBe(
        'second',
      );
      expect(await identity.token('fixture-user', signal())).toBe('second');
      expect(sdk.renew).toHaveBeenCalledTimes(2);
    } finally {
      identity.close();
    }
  });
  it('renews an expired token without changing the active login', async () => {
    sdk.user.value = signedIn('fixture-user', new Date(0));
    sdk.renew.mockResolvedValue(renewed('fresh-bearer'));
    const identity = await openCatalogIdentity(issuer, signal());
    try {
      await expect(identity.token('fixture-user', signal())).resolves.toBe(
        'fresh-bearer',
      );
      expect(sdk.renew.mock.calls[0]?.slice(0, 2)).toEqual([
        issuer,
        sdk.user.value,
      ]);
    } finally {
      identity.close();
    }
  });

  it('reuses a renewed bearer for subsequent requests from the same sign-in', async () => {
    sdk.user.value = signedIn('fixture-user', new Date(0));
    sdk.renew
      .mockResolvedValueOnce(renewed('fresh-bearer'))
      .mockResolvedValueOnce(renewed('duplicate-renewal'));
    const identity = await openCatalogIdentity(issuer, signal());
    try {
      await expect(identity.token('fixture-user', signal())).resolves.toBe(
        'fresh-bearer',
      );
      await expect(identity.token('fixture-user', signal())).resolves.toBe(
        'fresh-bearer',
      );
      expect(sdk.renew).toHaveBeenCalledOnce();
    } finally {
      identity.close();
    }
  });

  it.each(['account', 'last login', 'refresh token', 'device key', 'expiry'])(
    'does not reuse a bearer after %s changes',
    async (change) => {
      const initial = signedIn('fixture-user', new Date(0));
      sdk.user.value = initial;
      const expiresAt = Date.now() + 120_000;
      sdk.renew
        .mockResolvedValueOnce(renewed('first-bearer', expiresAt))
        .mockResolvedValueOnce(renewed('second-bearer', expiresAt + 120_000));
      const identity = await openCatalogIdentity(issuer, signal());
      try {
        await identity.token('fixture-user', signal());
        const next = { ...initial };
        if (change === 'account') next.userId = 'second-user';
        if (change === 'last login')
          next.lastLogin = new Date(+initial.lastLogin + 1);
        if (change === 'refresh token') next.refreshToken = 'second-refresh';
        if (change === 'device key')
          next.nonExportablePrivateKey = { extractable: false } as CryptoKey;
        if (change === 'expiry')
          vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
        sdk.publishUser(next);
        await expect(identity.token(next.userId!, signal())).resolves.toBe(
          'second-bearer',
        );
        expect(sdk.renew).toHaveBeenCalledTimes(2);
      } finally {
        vi.restoreAllMocks();
        identity.close();
      }
    },
  );

  it('discards a refreshed bearer after the SDK account changes during renewal', async () => {
    sdk.user.value = signedIn('fixture-user', new Date(0));
    const renewing = deferred();
    sdk.renew.mockReturnValue(
      renewing.promise.then(() => renewed('stale-bearer')),
    );
    const identity = await openCatalogIdentity(issuer, signal());
    try {
      const token = identity.token('fixture-user', signal());
      await vi.waitFor(() => expect(sdk.renew).toHaveBeenCalledOnce());
      sdk.user.value = signedIn('different-user');
      renewing.finish();
      await expect(token).rejects.toThrow();
    } finally {
      identity.close();
    }
  });

  it('aborts a suspended token renewal on close even if the provider hangs', async () => {
    sdk.user.value = signedIn('fixture-user', new Date(0));
    const renewing = deferred();
    sdk.renew.mockReturnValue(
      renewing.promise.then(() => renewed('stale-bearer')),
    );
    const identity = await openCatalogIdentity(issuer, signal());
    try {
      const token = identity.token('fixture-user', signal());
      await vi.waitFor(() => expect(sdk.renew).toHaveBeenCalledOnce());
      identity.close();
      await expect(token).rejects.toThrow();
      expect(identity.subject()).toBeNull();
    } finally {
      renewing.finish();
      identity.close();
    }
  });

  it('blocks token use during logout and reports success after the SDK clears the user', async () => {
    sdk.user.value = signedIn('fixture-user');
    const loggingOut = deferred();
    sdk.logout.mockImplementation(async () => {
      await loggingOut.promise;
      sdk.publishUser(sdk.guest);
    });
    const identity = await openCatalogIdentity(issuer, signal());
    try {
      const logout = identity.logout();
      await vi.waitFor(() =>
        expect(sdk.logout).toHaveBeenCalledWith({ force: true }),
      );
      await expect(identity.token('fixture-user', signal())).rejects.toThrow();
      loggingOut.finish();
      await expect(logout).resolves.toBeUndefined();
      expect(identity.subject()).toBeNull();
    } finally {
      loggingOut.finish();
      identity.close();
    }
  });

  it('acknowledges committed sign-out while the SDK anonymous pull is suspended', async () => {
    sdk.user.value = signedIn('fixture-user');
    const pull = deferred();
    sdk.logout.mockImplementation(async () => {
      sdk.publishUser(sdk.guest);
      await pull.promise;
    });
    const identity = await openCatalogIdentity(issuer, signal());
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(deadline.signal);
    try {
      const logout = identity.logout();
      const result = logout.then(
        () => true,
        () => false,
      );
      await vi.waitFor(() => expect(sdk.logout).toHaveBeenCalledOnce());
      deadline.abort(new Error('logout deadline'));
      await expect(result).resolves.toBe(true);
      expect(sdk.userListeners.size).toBe(0);
      await expect(identity.logout()).resolves.toBeUndefined();
      expect(sdk.logout).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
      pull.finish();
      identity.close();
    }
  });

  it('invalidates the handle when logout times out before credentials are cleared', async () => {
    sdk.user.value = signedIn('fixture-user');
    const clearing = deferred();
    sdk.logout.mockReturnValue(clearing.promise);
    const identity = await openCatalogIdentity(issuer, signal());
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal);
    try {
      const logout = identity.logout();
      const rejected = expect(logout).rejects.toThrow('logout deadline');
      await vi.waitFor(() => expect(sdk.logout).toHaveBeenCalledOnce());
      deadline.abort(new Error('logout deadline'));
      await rejected;
      expect(sdk.close).toHaveBeenCalledOnce();
      expect(sdk.userListeners.size).toBe(0);
      await expect(identity.logout()).rejects.toThrow('logout deadline');
      expect(sdk.logout).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
      clearing.finish();
      identity.close();
    }
  });

  it('refuses to acknowledge logout if the SDK still reports an active user', async () => {
    sdk.user.value = signedIn('fixture-user');
    const identity = await openCatalogIdentity(issuer, signal());
    try {
      await expect(identity.logout()).rejects.toThrow();
    } finally {
      identity.close();
    }
  });

  it('cancels logout before it reaches the SDK if ownership closes first', async () => {
    const identity = await openCatalogIdentity(issuer, signal());
    const logout = identity.logout();
    identity.close();
    await expect(logout).rejects.toThrow();
    expect(sdk.logout).not.toHaveBeenCalled();
  });
});

it('releases the issuer lock on cancellation even while cache enumeration hangs', async () => {
  const { removePublicationCaches } =
    await import('../../src/lib/catalog/cloud-publication');
  const wait = deferred();
  const stale = vi
    .spyOn(indexedDB, 'databases')
    .mockImplementationOnce(async () => {
      await wait.promise;
      return [];
    });
  const caller = new AbortController();
  try {
    const cleanup = removePublicationCaches(new URL(issuer), caller.signal);
    await vi.waitFor(() => expect(stale).toHaveBeenCalledOnce());
    caller.abort(Error('cancelled sweep'));
    await expect(cleanup).rejects.toThrow('cancelled sweep');
  } finally {
    wait.finish();
    stale.mockRestore();
  }
});
