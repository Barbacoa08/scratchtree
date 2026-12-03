import { expect, it, vi } from 'vitest';
import { createStagingAccount } from '../../src/lib/sync/staging-account';

const endpoint = 'https://account.example.test';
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
