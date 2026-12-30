import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

type Probe = typeof import('../performance/catalog/controller-check');

async function installProbe(page: Page) {
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(
          new URL(
            '../performance/catalog/controller-check.ts',
            import.meta.url,
          ),
        ),
        name: 'probe',
        formats: ['iife'],
      },
    },
  });
  if (!Array.isArray(bundle))
    throw Error('Expected a standalone browser bundle.');
  await page.route('**/*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  // Keep all timestamps comparable, including the monotonic edit and deletion clocks.
  await page.clock.setFixedTime(new Date('2026-12-01T12:00:00Z'));
  await page.goto('/');
  const install = () =>
    page.addScriptTag({ content: bundle[0].output[0].code });
  await install();
  return install;
}

test('a stale waiting reservation remains recoverable without a queue proof', async ({
  page,
}) => {
  await installProbe(page);
  const conflict = await page.evaluate(() =>
    (window as unknown as { probe: Probe }).probe.earlyReservations(),
  );
  expect(conflict).toEqual({
    saved: 1,
    interrupted: 1,
    recovered: 'waiting 雪',
  });
});

test('proven queued captures give the controller the same full snapshots as local Dexie across reload', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const install = await installProbe(page);
  const { local, catalog } = await page.evaluate(() =>
    (window as unknown as { probe: Probe }).probe.exercise(),
  );
  expect(catalog.captures).toEqual(local.captures);
  expect(catalog.trace).toEqual(local.trace);
  await page.reload();
  await install();
  const restored = await page.evaluate(
    async ({ local, catalog }) => {
      const { probe } = window as unknown as { probe: Probe };
      return {
        local: await probe.reopen(local),
        catalog: await probe.reopen(catalog),
      };
    },
    { local: local.store, catalog: catalog.store },
  );
  expect(restored.catalog).toEqual(restored.local);
  expect(restored.catalog.snapshot).toEqual(catalog.trace.at(-1)?.snapshot);
  expect(restored.catalog.root).toBe('late Root draft 🌲');
  expect(restored.catalog.tree).toBe('late tree draft 雪');
});
