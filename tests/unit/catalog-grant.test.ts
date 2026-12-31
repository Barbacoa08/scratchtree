import { afterEach, expect, test, vi } from 'vitest';
import { catalogGrantService } from '../../src/lib/catalog/cloud-account-grant';
import type { CatalogIdentity } from '../../src/lib/catalog/cloud-identity';
import type { StagingGrant } from '../../src/lib/sync/staging-account';

const origin = 'https://fixture-account.invalid';
const account = 'fixture-user';
const check = () => {};
const iso = (time: number) => new Date(time).toISOString();
function grant(patch: Partial<StagingGrant> = {}) {
  return Response.json({
    subject: account,
    email: 'fixture@example.test',
    state: 'lifetime',
    canSync: true,
    accessUntil: null,
    retainUntil: null,
    automaticUpdates: true,
    version: 1,
    serverTime: iso(Date.now()),
    ...patch,
  });
}

function fixture() {
  const token = vi.fn<CatalogIdentity['token']>(async (_, __, force) =>
    force ? 'renewed-fixture' : 'cached-fixture',
  );
  const request = vi.fn<typeof fetch>(async () => grant());
  const lifetime = new AbortController();
  const service = catalogGrantService(origin, request);
  return {
    token,
    request,
    lifetime,
    authorize: (verify = check) =>
      service({ token }, account, lifetime.signal, verify),
  };
}

afterEach(() => vi.useRealTimers());

test('a rejected access token is renewed once against the same disposable account', async () => {
  const f = fixture();
  f.request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  const receipt = await f.authorize();
  expect(
    f.token.mock.calls.map(([subject, , force]) => [subject, force]),
  ).toEqual([
    [account, false],
    [account, true],
  ]);
  expect(f.request).toHaveBeenCalledTimes(2);
  for (const [target, request] of f.request.mock.calls) {
    expect(target).toBe(origin + '/api/account/status');
    expect(request).toMatchObject({
      method: 'POST',
      body: '{}',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
  }
  expect(
    f.request.mock.calls.map(([, request]) =>
      new Headers(request?.headers).get('Authorization'),
    ),
  ).toEqual(['Bearer cached-fixture', 'Bearer renewed-fixture']);
  receipt.dispose();
  f.request.mockImplementation(async () => new Response(null, { status: 401 }));
  await expect(f.authorize()).rejects.toMatchObject({ issue: 'syncSignIn' });
  expect(f.request).toHaveBeenCalledTimes(4);
});

test.each([403, 500])(
  'HTTP %i does not renew authentication or authorize a pass',
  async (status) => {
    const f = fixture();
    f.request.mockResolvedValueOnce(new Response(null, { status }));
    await expect(f.authorize()).rejects.toMatchObject({
      issue: status === 403 ? 'syncDenied' : 'syncUnavailable',
    });
    expect(f.token).toHaveBeenCalledTimes(1);
    expect(f.request).toHaveBeenCalledTimes(1);
  },
);

test('a foreign or oversized response cannot authorize the exact SDK subject', async () => {
  const f = fixture();
  f.request.mockResolvedValueOnce(grant({ subject: 'other-fixture-user' }));
  await expect(f.authorize()).rejects.toMatchObject({
    issue: 'syncUnavailable',
  });
  f.request.mockResolvedValueOnce(grant({ email: 'e'.repeat(8192) }));
  await expect(f.authorize()).rejects.toMatchObject({
    issue: 'syncUnavailable',
  });
});

test('a grant delivered after a binding change cannot start cloud work', async () => {
  const f = fixture();
  let current = true;
  f.request.mockImplementationOnce(async () => {
    current = false;
    return grant();
  });
  await expect(
    f.authorize(() => {
      if (!current) throw Error('stale binding');
    }),
  ).rejects.toThrow('stale binding');
});

test('the same deadline bounds credential acquisition and an incomplete response body', async () => {
  vi.useFakeTimers();
  const fakeTimeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockImplementation((ms) => {
      const budget = new AbortController();
      setTimeout(
        () => budget.abort(new DOMException('Timed out', 'TimeoutError')),
        ms,
      );
      return budget.signal;
    });
  try {
    const getCredentials = fixture();
    getCredentials.token.mockReturnValueOnce(new Promise(() => {}));
    const tokenTimeout = expect(
      getCredentials.authorize(),
    ).rejects.toMatchObject({
      issue: 'syncUnavailable',
    });
    await vi.advanceTimersByTimeAsync(8000);
    await tokenTimeout;
    expect(getCredentials.request).not.toHaveBeenCalled();

    const getBody = fixture();
    getBody.token.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      return 'fixture-token';
    });
    const stopped = vi.fn();
    getBody.request.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          cancel: stopped,
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const bodyTimeout = expect(getBody.authorize()).rejects.toMatchObject({
      issue: 'syncUnavailable',
    });
    await vi.advanceTimersByTimeAsync(8000);
    await bodyTimeout;
    expect(getBody.request).toHaveBeenCalledTimes(1);
    expect(stopped).toHaveBeenCalledTimes(1);
  } finally {
    fakeTimeout.mockRestore();
  }
});

test('a verified paid grant expires conservatively even when the local time differs from the service', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
  const f = fixture();
  const server = Date.now() - 60_000;
  f.request.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return grant({
      state: 'paid',
      serverTime: iso(server),
      accessUntil: iso(server + 4000),
    });
  });
  const waiting = f.authorize();
  await vi.advanceTimersByTimeAsync(1000);
  const result = await waiting;
  expect(result.remaining()).toBeLessThanOrEqual(3000);
  expect(result.signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(3000);
  expect(result.signal.reason).toMatchObject({ issue: 'syncDenied' });
  expect(result.current).toThrow('Sync is paused');
  result.dispose();
});

test('only the validated first-payment window extends trial sync while checking payment', async () => {
  const f = fixture();
  const server = Date.now();
  const trialEnd = server - 30_000;
  const cutoff = iso(trialEnd + 600_000);
  const payment: Partial<StagingGrant> = {
    state: 'checking-renewal',
    automaticUpdates: false,
    serverTime: iso(server),
    accessUntil: cutoff,
    trialEndsAt: iso(trialEnd),
    firstPaymentSyncUntil: cutoff,
    earlyId: '00000000-0000-4000-8000-000000000000',
    earlyStatus: 'collecting',
    offer: 'standard-monthly',
    trialTerm: '14-days',
  };
  f.request.mockResolvedValueOnce(grant(payment));
  const result = await f.authorize();
  expect(result.remaining()).toBeLessThanOrEqual(570_000);
  expect(result.remaining()).toBeGreaterThan(569_000);
  result.dispose();
  f.request.mockResolvedValueOnce(grant({ ...payment, earlyStatus: 'failed' }));
  await expect(f.authorize()).rejects.toMatchObject({
    issue: 'syncUnavailable',
  });
  f.request.mockResolvedValueOnce(
    grant({
      ...payment,
      canSync: false,
      firstPaymentSyncUntil: undefined,
      earlyStatus: 'failed',
      accessUntil: iso(trialEnd),
    }),
  );
  await expect(f.authorize()).rejects.toMatchObject({ issue: 'syncDenied' });
});

test.each([
  'https://scratchtree-sync-account.netlify.app',
  'https://scratchtree.netlify.app',
  'https://fixture.dexie.cloud',
  'https://user:pass@fixture-account.invalid',
  'https://fixture-account.invalid/api/account/status',
  'http://fixture-account.invalid',
])(
  'rejects a non-disposable account origin %s before requesting credentials',
  (origin) => {
    expect(() => catalogGrantService(origin)).toThrow(
      'Could not check sync access',
    );
  },
);

const setupGrant = () => {
  const end = iso(Date.now() + 60_000);
  return grant({
    state: 'setup',
    setupEndsAt: end,
    accessUntil: end,
    automaticUpdates: false,
  });
};
const expiredSetup = (canResumeSetup = true) => {
  const end = iso(Date.now() - 1_000);
  return grant({
    state: 'expired',
    canSync: false,
    setupEndsAt: end,
    accessUntil: end,
    canResumeSetup,
    automaticUpdates: false,
  });
};

test('only an explicit restart can exchange a freshly verified expired setup grant', async () => {
  const f = fixture();
  const setup = catalogGrantService(origin, f.request, true);
  const authorize = (restart?: () => boolean) =>
    setup({ token: f.token }, account, f.lifetime.signal, check, restart);
  f.request.mockResolvedValueOnce(expiredSetup());
  await expect(authorize()).rejects.toMatchObject({ canRestart: true });
  f.request.mockResolvedValueOnce(expiredSetup());
  await expect(authorize(() => false)).rejects.toMatchObject({
    canRestart: true,
  });
  f.request.mockResolvedValueOnce(expiredSetup(false));
  await expect(authorize(() => true)).rejects.toMatchObject({
    canRestart: false,
  });
  f.request.mockResolvedValueOnce(expiredSetup());
  f.request.mockResolvedValueOnce(setupGrant());
  const receipt = await authorize(() => true);
  expect(receipt.setup).toBe(true);
  receipt.dispose();
  expect(f.request.mock.calls.map(([url]) => url)).toEqual([
    ...Array(4).fill(origin + '/api/account/status'),
    origin + '/api/account/setup',
  ]);
});

test('an explicit restart neither renews a rejected setup POST nor sends after an abort', async () => {
  const f = fixture();
  const setup = catalogGrantService(origin, f.request, true);
  const authorize = () =>
    setup({ token: f.token }, account, f.lifetime.signal, check, () => true);
  f.request.mockResolvedValueOnce(expiredSetup());
  f.request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(authorize()).rejects.toMatchObject({ issue: 'syncSignIn' });
  expect(f.request).toHaveBeenCalledTimes(2);

  f.request.mockResolvedValueOnce(expiredSetup());
  f.token.mockResolvedValueOnce('fixture-token');
  f.token.mockImplementationOnce(async () => {
    f.lifetime.abort();
    return 'late-token';
  });
  await expect(authorize()).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.request).toHaveBeenCalledTimes(3);
});

test('a note saved during token acquisition can prevent a setup restart from being sent', async () => {
  const f = fixture();
  const setup = catalogGrantService(origin, f.request, true);
  let fits = true;
  f.request.mockResolvedValueOnce(expiredSetup());
  f.token.mockResolvedValueOnce('fixture-token');
  f.token.mockImplementationOnce(async () => {
    fits = false;
    return 'late-token';
  });
  await expect(
    setup({ token: f.token }, account, f.lifetime.signal, check, () => fits),
  ).rejects.toMatchObject({ canRestart: true });
  expect(f.request).toHaveBeenCalledTimes(1);
});

test('setup grants are opt-in and bound to the same expiring window', async () => {
  const f = fixture();
  f.request.mockImplementation(async () => setupGrant());
  await expect(f.authorize()).rejects.toMatchObject({ issue: 'syncDenied' });
  const setup = catalogGrantService(origin, f.request, true);
  const receipt = await setup(
    { token: f.token },
    account,
    f.lifetime.signal,
    check,
  );
  expect(receipt.setup).toBe(true);
  expect(receipt.remaining()).toBeLessThanOrEqual(60_000);
  receipt.dispose();
  f.request.mockImplementationOnce(async () =>
    grant({
      state: 'setup',
      setupEndsAt: iso(Date.now() + 60000),
      accessUntil: iso(Date.now() + 120000),
    }),
  );
  await expect(
    setup({ token: f.token }, account, f.lifetime.signal, check),
  ).rejects.toMatchObject({ issue: 'syncDenied' });
});

test.each([false, true])(
  'a saved edit during readiness token acquisition prevents stale dispatch (401 retry %s)',
  async (retry) => {
    const f = fixture();
    f.request.mockImplementationOnce(async () => setupGrant());
    const setup = catalogGrantService(origin, f.request, true);
    const receipt = await setup(
      { token: f.token },
      account,
      f.lifetime.signal,
      check,
    );
    let unchanged = true;
    if (retry) {
      f.request.mockResolvedValueOnce(new Response(null, { status: 401 }));
      f.token.mockResolvedValueOnce('first-token');
    }
    f.token.mockImplementationOnce(async () => {
      unchanged = false;
      return 'delayed-token';
    });
    try {
      expect(
        await receipt.ready(
          {
            account,
            id: 'publication',
            base: 0,
            revision: 1,
            bytes: 3,
            size: 3,
            library: 'notes',
            chunks: ['digest'],
          },
          () => unchanged,
        ),
      ).toBe(false);
      expect(f.request).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(f.token).toHaveBeenCalledTimes(retry ? 3 : 2);
    } finally {
      receipt.dispose();
    }
  },
);
