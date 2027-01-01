import { expect, it, vi } from 'vitest';
import { createStagingAccount } from '../../src/lib/sync/staging-account';

const endpoint = 'https://account.example.test';
it('identifies the billing mode using the payment link policy', () => {
  expect(
    createStagingAccount('https://scratchtree-sync-account.netlify.app')
      .environment,
  ).toBe('live');
  expect(createStagingAccount(endpoint).environment).toBe('sandbox');
});
const identity = { subject: 'verified-id', token: 'opaque-provider-token' };
const grant = {
  subject: identity.subject,
  email: 'person@example.test',
  state: 'setup',
  canSync: true,
  accessUntil: '2026-12-02T21:30:00.000Z',
  retainUntil: null,
  automaticUpdates: false,
  version: 1,
  serverTime: '2026-12-02T21:00:00.000Z',
};

it('uses the verified bearer and sends only the acknowledged library to ready', async () => {
  const calls: { url: string; options?: RequestInit }[] = [];
  const request = vi.fn<typeof fetch>(async (value, options) => {
    calls.push({ url: String(value), options });
    return Response.json(grant);
  });
  const account = createStagingAccount(endpoint, request);
  await expect(account.status(identity)).resolves.toMatchObject(grant);
  await expect(
    account.ready(identity, { libraryId: 'library', epoch: 'epoch' }),
  ).resolves.toMatchObject(grant);
  expect(calls.map(({ url }) => url)).toEqual([
    endpoint + '/api/account/status',
    endpoint + '/api/account/ready',
  ]);
  for (const { options } of calls) {
    expect(options).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
    expect(new Headers(options?.headers).get('Authorization')).toBe(
      'Bearer opaque-provider-token',
    );
  }
  expect(JSON.parse(calls[1].options?.body as string)).toEqual({
    libraryId: 'library',
    epoch: 'epoch',
  });
});

it('rejects a wrong identity, invalid version, or already elapsed setup response', async () => {
  const response = (overrides: object) => async () =>
    Response.json({ ...grant, ...overrides });
  const request = vi
    .fn<typeof fetch>()
    .mockImplementation(response({ subject: 'other-id' }));
  const account = createStagingAccount(endpoint, request);
  await expect(account.status(identity)).rejects.toThrow(
    'Account status could not be verified.',
  );
  request.mockImplementation(response({ version: -1 }));
  await expect(account.status(identity)).rejects.toThrow(
    'Account status could not be verified.',
  );
  request.mockImplementation(
    response({ serverTime: '2026-12-02T21:40:00.000Z' }),
  );
  await expect(account.status(identity)).rejects.toThrow(
    'Account status could not be verified.',
  );
});

it('opens only the verified checkout handoff and sandbox subscription portal', async () => {
  const checkout = endpoint + '/payments/#one-time';
  const portal = 'https://sandbox-customer-portal.paddle.com/session/one-time';
  const request = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(async () => Response.json({ url: checkout }))
    .mockImplementationOnce(async () => Response.json({ url: portal }))
    .mockImplementationOnce(async () =>
      Response.json({
        url: 'https://different.example.test/payments/#one-time',
      }),
    )
    .mockImplementationOnce(async () =>
      Response.json({
        url: 'https://customer-portal.paddle.com/session/production',
      }),
    );
  const account = createStagingAccount(endpoint, request);
  await expect(account.checkout(identity, 'generous-annual')).resolves.toBe(
    checkout,
  );
  await expect(account.manage(identity)).resolves.toBe(portal);
  expect(request.mock.calls[0][0]).toBe(endpoint + '/api/account/checkout');
  expect(request.mock.calls[0][1]?.body).toBe('{"offer":"generous-annual"}');
  expect(request.mock.calls[1][0]).toBe(endpoint + '/api/account/manage');
  await expect(
    account.checkout(identity, 'standard-monthly'),
  ).rejects.toThrow();
  await expect(account.manage(identity)).rejects.toThrow();
});

it('restarts setup only via its dedicated authenticated write', async () => {
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({
      ...grant,
      canResumeSetup: false,
      canCheckout: false,
      setupEndsAt: grant.accessUntil,
    }),
  );
  const account = createStagingAccount(endpoint, fetcher);
  await expect(account.resumeSetup(identity)).resolves.toMatchObject({
    state: 'setup',
    canCheckout: false,
    canResumeSetup: false,
  });
  expect(fetcher).toHaveBeenCalledWith(
    endpoint + '/api/account/setup',
    expect.objectContaining({
      method: 'POST',
      cache: 'no-store',
      redirect: 'error',
    }),
  );
});

it('replays checkout once with the renewed token after an explicit 401', async () => {
  const url = endpoint + '/payments/#approved';
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ url }));
  const renew = vi.fn(async () => 'renewed');
  await expect(
    createStagingAccount(endpoint, request).checkout(
      { ...identity, renew },
      'standard-monthly',
    ),
  ).resolves.toBe(url);
  expect(renew).toHaveBeenCalledTimes(1);
  expect(
    request.mock.calls.map(([target, init]) => [
      target,
      init?.body,
      new Headers(init?.headers).get('Authorization'),
    ]),
  ).toEqual([
    [
      endpoint + '/api/account/checkout',
      '{"offer":"standard-monthly"}',
      'Bearer opaque-provider-token',
    ],
    [
      endpoint + '/api/account/checkout',
      '{"offer":"standard-monthly"}',
      'Bearer renewed',
    ],
  ]);
});

it.each(['denied again', 'unavailable', 'network failure'])(
  'bounds retries when checkout is %s',
  async (failure) => {
    const request = vi.fn<typeof fetch>(async () => {
      if (failure === 'network failure') throw new Error('offline');
      return new Response(null, {
        status: failure === 'denied again' ? 401 : 503,
      });
    });
    const renew = vi.fn(async () => 'renewed');
    await expect(
      createStagingAccount(endpoint, request).checkout(
        { ...identity, renew },
        'generous-monthly',
      ),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(failure === 'denied again' ? 2 : 1);
    expect(renew).toHaveBeenCalledTimes(failure === 'denied again' ? 1 : 0);
  },
);

it('does not send trial readiness if renewal outlives its captured library', async () => {
  const request = vi.fn<typeof fetch>(async () => Response.json(grant));
  let epoch = 'original';
  const captured = {
    ...identity,
    expiresAt: 0,
    checkBinding: () => {
      if (epoch !== 'original') throw new Error('library changed');
    },
    renew: async () => {
      epoch = 'replacement';
      return 'renewed';
    },
  };
  await expect(
    createStagingAccount(endpoint, request).ready(captured, {
      libraryId: 'id',
      epoch,
    }),
  ).rejects.toThrow('library changed');
  expect(request).not.toHaveBeenCalled();
});

it.each([
  { renewalStatus: 'maybe' },
  { firstChargeAt: 'soon' },
  { cloudCopy: 'deleted' },
])('rejects unsupported billing evidence %j', async (patch) => {
  const account = createStagingAccount(endpoint, async () =>
    Response.json({ ...grant, ...patch }),
  );
  await expect(account.status(identity)).rejects.toThrow(
    /could not be verified/,
  );
});

it('uses the product checkout and live portal only for the production account endpoint', async () => {
  const api = 'https://scratchtree-sync-account.netlify.app';
  const checkout = 'https://scratchtree.barbajoe.tech/payments/#one-time';
  const portal = 'https://customer-portal.paddle.com/session/production';
  const replies = [
    checkout,
    portal,
    api + '/payments/#wrong',
    'https://sandbox-customer-portal.paddle.com/session/test',
  ];
  const client = createStagingAccount(api, async () =>
    Response.json({ url: replies.shift() }),
  );
  expect(await client.checkout(identity, 'standard-annual')).toBe(checkout);
  expect(await client.manage(identity)).toBe(portal);
  await expect(client.checkout(identity, 'standard-annual')).rejects.toThrow();
  await expect(client.manage(identity)).rejects.toThrow();
});

it('accepts only a fixed first-payment window without paid benefits', async () => {
  const limit = '2026-12-02T23:00:00.000Z';
  const scheduled = {
    ...grant,
    state: 'checking-renewal',
    earlyId: '00000000-0000-4000-8000-000000000001',
    offer: 'standard-monthly',
    earlyStatus: 'collecting',
    trialEndsAt: grant.serverTime,
    accessUntil: limit,
    firstPaymentSyncUntil: limit,
  };
  const status = (patch: object) =>
    createStagingAccount(endpoint, async () =>
      Response.json({ ...scheduled, ...patch }),
    ).status(identity);
  await expect(status({})).resolves.toMatchObject(scheduled);
  const shorter = '2026-12-02T21:10:00.000Z';
  await expect(
    status({
      trialTerm: '14-days',
      accessUntil: shorter,
      firstPaymentSyncUntil: shorter,
    }),
  ).resolves.toMatchObject({ canSync: true });
  for (const patch of [
    { trialTerm: '14-days' },
    {
      trialTerm: 'month',
      accessUntil: shorter,
      firstPaymentSyncUntil: shorter,
    },
    { firstPaymentSyncUntil: undefined },
    { firstPaymentSyncUntil: '2026-12-02T23:01:00.000Z' },
    { serverTime: limit },
    { earlyStatus: 'failed' },
    { firstChargeAt: limit },
    { automaticUpdates: true },
    { canCheckout: true },
  ]) {
    await expect(status(patch)).rejects.toThrow();
  }
});

it('requires positive writer agreement before production catalog access', async () => {
  const live = 'https://scratchtree-sync-account.netlify.app';
  const request = vi.fn<typeof fetch>(async () => Response.json(grant));
  const catalog = createStagingAccount(live, request, true);
  await expect(catalog.status(identity)).rejects.toThrow(/verified/);
  await expect(catalog.resumeSetup(identity)).rejects.toThrow(/verified/);
  request.mockImplementation(async () =>
    Response.json({ ...grant, syncFormat: 'catalog-v1' }),
  );
  await expect(catalog.status(identity, true)).resolves.toMatchObject(grant);
  await expect(catalog.resumeSetup(identity)).resolves.toMatchObject(grant);
  expect(
    request.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
  ).toEqual([
    { syncFormat: 'catalog-v1' },
    { syncFormat: 'catalog-v1' },
    { syncFormat: 'catalog-v1', refreshSubscription: true },
    { syncFormat: 'catalog-v1' },
  ]);
  request.mockImplementation(async () => Response.json(grant));
  await expect(
    createStagingAccount(live, request).status(identity),
  ).resolves.toMatchObject(grant);
  expect(request.mock.calls.at(-1)?.[1]?.body).toBe('{}');
});

it('stops record sync when the account service has not switched writers', async () => {
  for (const endpoint of [
    'https://scratchtree-sync-account.netlify.app',
    'https://catalog.invalid',
  ]) {
    const request = vi.fn<typeof fetch>(async () =>
      Response.json({ ...grant, syncFormat: 'catalog-v1' }),
    );
    const client = createStagingAccount(endpoint, request, 'catalog-v2');
    await expect(client.status(identity)).rejects.toThrow(/verified/);
    await expect(client.resumeSetup(identity)).rejects.toThrow(/verified/);
    request.mockImplementation(async () =>
      Response.json({ ...grant, syncFormat: 'catalog-v2' }),
    );
    await expect(client.status(identity, true)).resolves.toMatchObject(grant);
    expect(
      request.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
    ).toEqual([
      { syncFormat: 'catalog-v2' },
      { syncFormat: 'catalog-v2' },
      { syncFormat: 'catalog-v2', refreshSubscription: true },
    ]);
  }
});

it('requires a record grant on readiness without changing the proof body', async () => {
  const proof = {
    libraryId: 'library',
    epoch: 'epoch',
    catalog: { version: 2, library: 'shared', revision: 1 },
  };
  const request = vi.fn<typeof fetch>(async () => Response.json(grant));
  const client = createStagingAccount(endpoint, request, 'catalog-v2');
  await expect(client.ready(identity, proof)).rejects.toThrow(/verified/);
  request.mockImplementation(async () =>
    Response.json({ ...grant, syncFormat: 'catalog-v1' }),
  );
  await expect(client.ready(identity, proof)).rejects.toThrow(/verified/);
  request.mockImplementation(async () =>
    Response.json({ ...grant, syncFormat: 'catalog-v2' }),
  );
  await expect(client.ready(identity, proof)).resolves.toMatchObject(grant);
  for (const [, init] of request.mock.calls)
    expect(JSON.parse(String(init?.body))).toEqual(proof);
});
