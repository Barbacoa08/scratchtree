import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const databaseOrigin = 'https://database.dexie.cloud';
const accountOrigin = 'https://account.example.test';

function worker() {
  let route!: (event: {
    request: Request;
    respondWith(response: Promise<Response>): void;
  }) => void;
  const network = vi.fn(async () => new Response('from network'));
  const policy = { databaseOrigin, accountOrigin };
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
