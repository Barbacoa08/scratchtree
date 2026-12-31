import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const databaseOrigin = 'https://database.dexie.cloud';
const accountOrigin = 'https://account.example.test';

function worker(catalog = false, setup = false, billing = false) {
  let route!: (event: {
    request: Request;
    respondWith(response: Promise<Response>): void;
  }) => void;
  const network = vi.fn(async () => new Response('from network'));
  const policy = { databaseOrigin, accountOrigin, catalog, setup, billing };
  const script = readFileSync('deploy/web/offline-worker.js', 'utf8').replace(
    '/* STAGING_NETWORK_POLICY */ null',
    JSON.stringify(policy),
  );
  runInNewContext(script, {
    self: {
      location: { origin: 'https://editor.example.test' },
      addEventListener: (name: string, fn: typeof route) => {
        if (name === 'fetch') route = fn;
      },
    },
    origin: 'https://editor.example.test',
    fetch: network,
    URL,
    Response,
  });
  return {
    network,
    fetch: (url: string, method = 'GET') =>
      new Promise<Response>((resolve) => {
        route({ request: new Request(url, { method }), respondWith: resolve });
      }),
  };
}

it('passes only configured account, SDK, and verification requests to the network', async () => {
  const installed = worker();
  for (const [url, method] of [
    [accountOrigin + '/api/account/status', 'POST'],
    [accountOrigin + '/api/account/ready', 'POST'],
    [accountOrigin + '/api/account/setup', 'POST'],
    [accountOrigin + '/api/account/checkout', 'POST'],
    [accountOrigin + '/api/account/manage', 'POST'],
    [accountOrigin + '/api/account/cancel-early', 'POST'],
    [databaseOrigin + '/token', 'POST'],
    [databaseOrigin + '/sync', 'POST'],
    [databaseOrigin + '/my/notes?epoch=one', 'GET'],
    [databaseOrigin + '/my/witnesses/encoded%2Fid', 'GET'],
  ])
    expect(await (await installed.fetch(url, method)).text()).toBe(
      'from network',
    );

  for (const [url, method] of [
    ['https://other.example.test/token', 'POST'],
    [accountOrigin + '/api/account/status?other=1', 'POST'],
    [accountOrigin + '/api/account/status', 'GET'],
    [accountOrigin + '/api/account/cancel-early', 'GET'],
    [accountOrigin + '/api/account/cancel-early?other=1', 'POST'],
    [accountOrigin + '/api/account/webhook', 'POST'],
    [accountOrigin + '/unrelated', 'POST'],
    [databaseOrigin + '/token/extra', 'POST'],
    [databaseOrigin + '/my/users', 'GET'],
    [databaseOrigin + '/my/notes', 'DELETE'],
    [databaseOrigin + '/all/notes', 'GET'],
  ])
    expect((await installed.fetch(url, method)).status).toBe(503);
  expect(installed.network).toHaveBeenCalledTimes(10);
});

it('limits catalog sync to the exact SDK, status, and object routes', async () => {
  const installed = worker(true);
  const legacy = databaseOrigin + '/my/libraries/' + 'a'.repeat(64);
  const slot = databaseOrigin + '/my/catalogSlots/s1-' + 'a'.repeat(64) + '-1';
  const part =
    databaseOrigin +
    '/my/catalogParts/p1-' +
    crypto.randomUUID() +
    '-' +
    'b'.repeat(64);
  const allowed = [
    [accountOrigin + '/api/account/status', 'POST'],
    [databaseOrigin + '/token', 'POST'],
    [databaseOrigin + '/sync', 'POST'],
    [databaseOrigin + '/my/catalogParts', 'POST'],
    [part, 'HEAD'],
    [part, 'GET'],
    [part, 'DELETE'],
    [slot, 'GET'],
    ...['a', 'b', 'c', 'r'].map((tag) => [
      databaseOrigin + '/my/catalogSlots/' + tag + '1-' + 'a'.repeat(64),
      'GET',
    ]),
    [legacy, 'GET'],
  ];
  for (const [url, method] of allowed) {
    expect(await (await installed.fetch(url, method)).text()).toBe(
      'from network',
    );
    expect((await installed.fetch(url + '?extra=1', method)).status).toBe(503);
    expect(
      (
        await installed.fetch(
          url.replace(new URL(url).origin, 'https://other.invalid'),
          method,
        )
      ).status,
    ).toBe(503);
  }
  for (const [url, method] of [
    [legacy, 'DELETE'],
    [legacy, 'POST'],
    [legacy, 'HEAD'],
    [legacy + 'x', 'GET'],
    [legacy.slice(0, -1), 'GET'],
    [slot, 'DELETE'],
    [databaseOrigin + '/my/catalogSlots/a1-' + 'a'.repeat(64), 'POST'],
    [databaseOrigin + '/my/catalogSlots/r1-' + 'a'.repeat(63), 'GET'],
    [slot + 'x', 'GET'],
    [slot.slice(0, -1) + '0', 'GET'],
    [part, 'POST'],
    [part.slice(0, -2), 'GET'],
    [databaseOrigin + '/my/notes', 'GET'],
    [accountOrigin + '/api/account/ready', 'POST'],
    [accountOrigin + '/api/account/setup', 'POST'],
  ]) {
    expect((await installed.fetch(url, method)).status).toBe(503);
  }
  expect(installed.network).toHaveBeenCalledTimes(allowed.length);
});

it('permits exact setup and readiness posts only for the opt-in Catalog trial', async () => {
  const installed = worker(true, true);
  for (const action of ['setup', 'ready']) {
    const url = accountOrigin + '/api/account/' + action;
    expect(await (await installed.fetch(url, 'POST')).text()).toBe(
      'from network',
    );
    expect((await installed.fetch(url, 'GET')).status).toBe(503);
    expect((await installed.fetch(url + '?other=1', 'POST')).status).toBe(503);
  }
  for (const action of ['checkout', 'manage', 'cancel-early'])
    expect(
      (await installed.fetch(accountOrigin + '/api/account/' + action, 'POST'))
        .status,
    ).toBe(503);
  expect(installed.network).toHaveBeenCalledTimes(2);
});

it('allows only the existing billing actions in a billing-enabled catalog worker', async () => {
  const service = worker(true, true, true);
  const isolated = worker(true, true);
  for (const action of ['checkout', 'manage', 'cancel-early']) {
    const url = accountOrigin + '/api/account/' + action;
    expect((await service.fetch(url, 'POST')).status).toBe(200);
    expect((await service.fetch(url)).status).toBe(503);
    expect((await service.fetch(url + '?other=1', 'POST')).status).toBe(503);
    expect((await isolated.fetch(url, 'POST')).status).toBe(503);
  }
  expect(
    (await service.fetch(accountOrigin + '/api/account/webhook', 'POST'))
      .status,
  ).toBe(503);
  expect((await service.fetch(databaseOrigin + '/my/notes')).status).toBe(503);
});
