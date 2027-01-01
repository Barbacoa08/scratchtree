import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

// Run the actual worker callbacks with the previous shell still selected.
// No sign-in, note store, or system browser profile is involved.
function shell(
  previous: number | string,
  next: number | string,
  network?: { id: string; protocol: number },
) {
  const origin = 'https://editor.example.test';
  const release = '1'.repeat(64);
  const active = { active: release, staged: null, retained: [] };
  const state = '/__scratchtree_shell_state__';
  const inventory = '/__scratchtree_shell_inventory__';
  const cacheName = 'scratchtree-shell-release-1-' + release;
  const inventoryData = {
    storage: previous,
    release,
    files: [{ path: '/index.html' }],
  };
  const match = vi.fn(async (path: string, options?: { cacheName: string }) => {
    if (path === state) return Response.json(active);
    if (options && options.cacheName !== cacheName) return;
    if (path === inventory) return Response.json(inventoryData);
    if (path === '/index.html') return new Response('cached editor');
  });
  const put = vi.fn();
  const caches = {
    match,
    has: async (name: string) => name === cacheName,
    open: async () => ({
      match,
      put,
      keys: async () => [{ url: origin + '/index.html' }],
    }),
    delete: vi.fn(),
  };
  const fetch = vi.fn();
  const listeners = new Map<string, (event: unknown) => void>();
  const skipWaiting = vi.fn();
  const worker = readFileSync('deploy/web/offline-worker.js', 'utf8')
    .replace('/* SHELL_STORAGE */ 8', JSON.stringify(next))
    .replace(
      '/* STAGING_NETWORK_POLICY */ null',
      JSON.stringify(network ?? null),
    );
  runInNewContext(worker, {
    self: {
      registration: { active: {} },
      location: { origin },
      addEventListener: (key: string, fn: (event: unknown) => void) =>
        listeners.set(key, fn),
      skipWaiting,
    },
    caches,
    fetch,
    URL,
    Response,
  });
  return {
    fetch,
    caches,
    put,
    skipWaiting,
    async command(action = 'version', candidate?: string, page = release) {
      const port = { postMessage: vi.fn(), close: vi.fn() };
      await new Promise<void>((resolve) =>
        listeners.get('message')!({
          ports: [port],
          data: { action, candidate, page },
          source: { type: 'window', id: 'restored' },
          origin,
          waitUntil: resolve,
        }),
      );
      expect(port.close).toHaveBeenCalledOnce();
      expect(port.postMessage).toHaveBeenCalledOnce();
      return port.postMessage.mock.calls[0][0];
    },
    install: () =>
      new Promise<void>((resolve) =>
        listeners.get('install')!({ waitUntil: resolve }),
      ),
    navigate: () =>
      new Promise<Response>((resolve) =>
        listeners.get('fetch')!({
          request: { url: origin + '/', mode: 'navigate', method: 'GET' },
          respondWith: resolve,
        }),
      ),
  };
}

it('keeps the active editor until tabs close and prevents an older cached shell from running under the Catalog worker', async () => {
  const old = shell(8, 8);
  expect(await (await old.navigate()).text()).toBe('cached editor');
  const installed = shell(8, 'catalog-v1');
  await installed.install();
  expect(installed.skipWaiting).not.toHaveBeenCalled();
  expect((await installed.command()).value).toBe('');
  const response = await installed.navigate();
  expect(response.status).toBe(503);
  expect(await response.text()).toContain('earlier Scratchtree version');
  expect(installed.put).not.toHaveBeenCalled();
  expect(installed.caches.delete).not.toHaveBeenCalled();
  expect(installed.fetch).not.toHaveBeenCalled();
  const current = shell('catalog-v1', 'catalog-v1');
  expect((await current.command()).value).toBe('1'.repeat(64));
  expect(await (await current.navigate()).text()).toBe('cached editor');
});

it('retains the selected Catalog shell when installing a new network policy', async () => {
  const previous = { id: '2'.repeat(64), protocol: 7 };
  const candidate = { id: '3'.repeat(64), protocol: 8 };
  const old = shell('catalog-v1', 'catalog-v1', previous);
  const updated = shell('catalog-v1', 'catalog-v1', candidate);
  await updated.install();
  expect(updated.skipWaiting).not.toHaveBeenCalled();
  expect((await old.command('network')).value).toBe(previous.id);
  expect((await updated.command('network')).value).toBe(candidate.id);
  expect((await updated.command()).value).toBe('1'.repeat(64));
  expect(await (await updated.navigate()).text()).toBe('cached editor');
  expect(
    (await updated.command('activate-network', previous.id)).error,
  ).toBeTruthy();
  expect(
    (await updated.command('activate-network', candidate.id, previous.id))
      .error,
  ).toBeTruthy();
  expect(updated.skipWaiting).not.toHaveBeenCalled();
  expect((await updated.command('activate-network', candidate.id)).value).toBe(
    candidate.id,
  );
  expect(updated.skipWaiting).toHaveBeenCalledOnce();
  expect(updated.put).not.toHaveBeenCalled();
  expect(updated.caches.delete).not.toHaveBeenCalled();
  expect(updated.fetch).not.toHaveBeenCalled();
});
