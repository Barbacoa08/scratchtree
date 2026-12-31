import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

declare global {
  interface Window {
    cleanupProbe: typeof import('../performance/catalog/transfer-cleanup-probe');
  }
}

async function bundleProbe() {
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(
          new URL(
            '../performance/catalog/transfer-cleanup-probe.ts',
            import.meta.url,
          ),
        ),
        name: 'cleanupProbe',
        formats: ['iife'],
      },
    },
  });
  if (!Array.isArray(bundle)) throw Error('Expected a browser bundle.');
  const content = bundle[0].output[0].code;
  async function install(target: Page) {
    await target.route('**/*', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
    );
    await target.goto('/');
    await target.addScriptTag({ content });
  }
  return install;
}

test('a stale writer cannot append or publish after losing stage ownership', async ({
  page,
}) => {
  const install = await bundleProbe();
  await install(page);
  await page.evaluate(() =>
    window.cleanupProbe.staleWriter(
      'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
    ),
  );
});

test('interrupted catalog transfer only reclaims the abandoned attempt', async ({
  page,
  context,
}) => {
  const install = await bundleProbe();
  await install(page);
  const name = 'scratchtree-synthetic-catalog-' + crypto.randomUUID();
  const before = await page.evaluate((n) => window.cleanupProbe.begin(n), name);
  expect(before.headers).toBe(1026);
  expect(before.markers).toBe(1);
  const peer = await context.newPage();
  await install(peer);
  const attempt = await peer.evaluate((n) => window.cleanupProbe.busy(n), name);
  await page.close();
  const result = await peer.evaluate(
    ({ name, attempt, before }) =>
      window.cleanupProbe.afterClose(
        name,
        attempt,
        before.active,
        before.prior,
      ),
    { name, attempt, before },
  );
  expect(result).toEqual({
    before: 1024,
    guarded: 1024,
    done: false,
    interrupted: 512,
    candidates: [],
    active: before.active,
    headers: 2,
    orders: 2,
    purges: 2,
    sources: ['Synthetic 🌴 1', 'Synthetic 🌴 2'],
    drafts: ['draft 1', 'draft 2'],
    recovery: ['kept 1', 'kept 2'],
    hold: before.active,
  });
});

test('first initialization excludes a competing profile before any rows are staged', async ({
  page,
}) => {
  await (
    await bundleProbe()
  )(page);
  await page.evaluate(() =>
    window.cleanupProbe.bootstrap(
      'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
    ),
  );
});
