import { libraryIdForUser } from '../../src/lib/sync/intents';
import { it, expect, vi } from 'vitest';
import { catalogStorage } from '../../src/lib/catalog/cloud-rest';
const url = 'https://fixture.dexie.cloud';
const signal = new AbortController().signal;
const key = 'p1-' + crypto.randomUUID() + '-' + '0'.repeat(64);
const request = vi.fn<typeof fetch>();
const port = () =>
  catalogStorage({
    url,
    signal,
    account: 'me',
    request,
    token: async () => 'test',
    add: async () => {},
  });
it('confines upload and cleanup to user-scoped blocks', async () => {
  request
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(
      Response.json({ realmId: 'me', id: key, data: 'AP8=' }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }));
  const bytes = new Uint8Array([0, 255]);
  await port().put(key, bytes);
  expect(await port().read(key)).toEqual(bytes);
  await port().remove(key);
  expect(request.mock.calls.map(([u, r]) => [u, r?.method])).toEqual([
    [url + '/my/catalogParts', 'POST'],
    [url + '/my/catalogParts/' + key, 'GET'],
    [url + '/my/catalogParts/' + key, 'DELETE'],
  ]);
  await expect(port().remove('../notes')).rejects.toThrow();
});
it('never treats another owner’s rows, truncation, or a network failure as an empty library', async () => {
  for (const res of [
    Response.json({ realmId: 'them', id: key, data: 'AP8=' }),
    Response.json({ realmId: 'me', owner: 'them', id: key, data: 'AP8=' }),
    Response.json({ realmId: 'me', id: key + '1', data: 'AP8=' }),
    new Response('{"id":'),
    new Response('', { status: 401 }),
  ]) {
    request.mockResolvedValueOnce(res);
    await expect(port().read(key)).rejects.toThrow();
  }
});

it('uses presence only on scoped parts and falls back on inconclusive headers', async () => {
  for (const [status, size, expected] of [
    [200, 4000, true],
    [200, 3, false],
    [404, 4000, false],
    [405, 4000, false],
    [501, 4000, false],
  ] as const) {
    request.mockResolvedValueOnce(
      new Response(null, {
        status,
        headers: { 'Content-Length': String(size) },
      }),
    );
    expect(await port().present!(key, 3000)).toBe(expected);
    expect(request.mock.calls.at(-1)?.[1]?.method).toBe('HEAD');
  }
  request
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(port().present!(key, 3000)).rejects.toThrow();
});

it.each(['HEAD', 'DELETE'])(
  'retries %s only once on an explicit 401',
  async (method) => {
    const token = vi.fn(async (force?: boolean) => (force ? 'fresh' : 'old'));
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 200,
          headers: { 'Content-Length': '480' },
        }),
      );
    const store = catalogStorage({
      url,
      account: 'me',
      request,
      token,
      signal,
      add: async () => {},
    });
    const call = () =>
      method === 'DELETE' ? store.remove(key) : store.present!(key, 1);
    await call();
    expect(token.mock.calls).toEqual([[false], [true]]);
    expect(
      request.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get('authorization'),
      ),
    ).toEqual(['Bearer old', 'Bearer fresh']);
    request.mockResolvedValue(new Response(null, { status: 401 }));
    await expect(call()).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(4);
    request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(call()).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(5);
  },
);

it('only a direct, unambiguous absence of the exact account pointer admits catalog sync', async () => {
  const namespace = await libraryIdForUser('me');
  const check = () => port().authority();
  for (let i = 0; i < 5; i++)
    request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(check()).resolves.toBeUndefined();
  expect(request.mock.calls.at(-5)).toMatchObject([
    url + '/my/libraries/' + namespace,
    { method: 'GET', cache: 'no-store', redirect: 'error' },
  ]);
  for (const response of [
    Response.json({ id: namespace }),
    new Response(null, {
      status: 404,
      headers: { 'Content-Range': 'bytes */0' },
    }),
    new Response(null, { status: 404, headers: { Link: 'next' } }),
    new Response(null, { status: 403 }),
    new Response(null, { status: 503 }),
  ]) {
    request.mockResolvedValueOnce(response);
    await expect(check()).rejects.toThrow();
  }
});

it('rejects partial slot absence, including a revision-two rollback check', async () => {
  request.mockResolvedValueOnce(
    new Response(null, { status: 404, headers: { Link: 'next' } }),
  );
  await expect(
    port().slot('s1-' + (await libraryIdForUser('me')) + '-2'),
  ).rejects.toThrow();
});

it('does not acquire or refresh credentials for abandoned uploads', async () => {
  const token = vi.fn(async () => 'required-token');
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(null, { status: 401 }));
  const store = catalogStorage({
    url,
    account: 'me',
    request,
    token,
    signal,
    cleanupToken: () => 'existing-token',
    add: async () => {},
  });
  await expect(store.remove(key, signal)).rejects.toThrow();
  expect(token).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(1);
  expect(
    new Headers(request.mock.calls[0][1]?.headers).get('authorization'),
  ).toBe('Bearer existing-token');
});

it('identifies bounded categories without passing upstream details to the worker', async () => {
  const privateValue = 'synthetic note content at a private route';
  for (const [status, category] of [
    [401, 'sign-in'],
    [403, 'denied'],
    [429, 'unavailable'],
    [503, 'unavailable'],
    [200, 'invalid-response'],
  ] as const) {
    if (status === 401)
      request.mockResolvedValueOnce(new Response(privateValue, { status }));
    request.mockResolvedValueOnce(new Response(privateValue, { status }));
    await expect(port().read(key)).rejects.toMatchObject({
      message: 'Catalog request failed.',
      category,
    });
  }
  request.mockRejectedValueOnce(new TypeError(privateValue));
  await expect(port().read(key)).rejects.toMatchObject({
    message: 'Catalog request failed.',
    category: 'network',
  });
});

it('classifies malformed content without exposing its payload', async () => {
  for (const data of ['###', 'AA', 0]) {
    request.mockResolvedValueOnce(
      Response.json({ realmId: 'me', id: key, data }),
    );
    await expect(port().read(key)).rejects.toMatchObject({
      category: 'invalid-response',
    });
  }
});
