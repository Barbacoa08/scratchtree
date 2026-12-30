import { expect, test } from '@playwright/test';
import { build } from 'vite';
import { fileURLToPath } from 'node:url';

test('offline completions require durable peer outcomes and survive interrupted reconnect', async ({
  page,
}) => {
  test.setTimeout(60_000);
  // Exercise the standalone catalog without importing the editor or opening
  // an application profile. The page has no remote transport.
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(
          new URL('../performance/catalog/reconnect-cases.ts', import.meta.url),
        ),
        name: 'checks',
        formats: ['iife'],
      },
    },
  });
  if (!Array.isArray(bundle)) throw Error('Expected a browser bundle.');
  await page.route('**/*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  await page.goto('/');
  await page.addScriptTag({ content: bundle[0].output[0].code });
  const results = await page.evaluate(() =>
    (
      window as unknown as {
        checks: typeof import('../performance/catalog/reconnect-cases');
      }
    ).checks
      .audit()
      .catch((e: unknown) => {
        throw Error(String(e));
      }),
  );
  expect(results).toEqual({
    partial: 2,
    afterRetry: 0,
    peerOperations: 4,
    peerEdit: 'Other device 🌲',
    retainedReceipts: 4,
    roundTrip: 'identical',
    rejected: [
      'different account',
      'obsolete local epoch',
      'obsolete peer epoch',
      'unsafe history',
      'peer quota',
      'local quota',
      'prior edit',
      'reused operation ID',
      'wrong witness',
      'superseded',
      'new local write',
      'peer replaced after admission',
    ],
  });
});
