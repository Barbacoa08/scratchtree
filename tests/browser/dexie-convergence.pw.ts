import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const fixture = ts.transpileModule(
  readFileSync(
    new URL('../fixtures/dexie-convergence.ts', import.meta.url),
    'utf8',
  ),
  {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ESNext,
    },
  },
).outputText;
for (const scenario of [
  'refresh',
  'device-capacity',
  'retired-export',
  'retired-marker-export',
  'retired-rollback-export',
  'retired-rollback-reopen',
  'retired-rollback-groups',
  'retired-invalid-with-purge',
  'retired-order-only',
  'retired-partial',
  'retired-partial-purge',
  'retired-partial-malformed',
  'adoptable-input',
  'receipts',
  'purge',
  'transfer',
  'engine',
  'overflow',
  'overflow-stale',
  'overflow-race',
  'overflow-metadata',
  'overflow-cloud',
  'overflow-cloud-batch',
  'overflow-legacy',
  'overflow-cloud-legacy',
  'overflow-owner',
  'overflow-tombstone',
  'sequence',
  'convergence',
  'engine-confirmation',
  'near-limit-confirmation',
  'confirmation-late-source',
  'history-confirmation',
  'history-confirmation-partial',
  'history-confirmation-unrelated',
  'engine-quiet-status',
  'logging-receipt',
  'logging-batch',
  'logging-failures',
  'logging-replaced',
  'logging-ownership',
  'logging-hidden',
  'logging-offline',
  'logging-timeout',
  'logging-inflight-offline',
  'connectivity-foreground-timeout',
  'logging-old-receipt',
  'logging-invalid',
  'connectivity-foreground',
  'connectivity-background-resume',
  'connectivity-background-timeout',
  'connectivity-background-inflight',
  'connectivity-background-offline',
  'connectivity-incoming',
  'connectivity-delivery-timeout',
  'connectivity-auto-retry',
  'connectivity-pending',
  'connectivity-reconnect-drop',
  'connectivity-socket',
  'connectivity-overlap',
  'connectivity-late-body',
  'connectivity-closed',
  'connectivity-body',
  'connectivity-stream-loss',
  'connectivity-cleanup',
  'connectivity-remote-during-failure',
  'connectivity-stalled-view',
  'connectivity-manual',
  'connectivity-change',
  'connectivity-invalid',
  'connectivity-http',
  'confirmed-local-successors',
  'overlapping-group-memberships',
  'confirmed-source-during-capture',
  'successor-admitted-during-confirmation',
  'successor-arrives-after-journal-read',
  'server-advances-between-successor-reads',
  'rejected-source-survives-next-edit',
  'latest-intent',
  'overflow-input',
  'device-tables',
  'engine-bounds',
  'engine-fetch-deadline',
  'engine-body-deadline',
  'fix1-latest',
  'fix1-baseline',
  'fix1-neutral',
  'fix2-mixed-source',
  'fix2-mixed-unrelated',
])
  test(`confirmation real IndexedDB: ${scenario}`, async ({ page }) => {
    const checksDeadline =
      scenario === 'logging-batch' ||
      scenario === 'logging-receipt' ||
      scenario === 'logging-old-receipt' ||
      scenario === 'logging-timeout' ||
      scenario === 'connectivity-foreground-timeout' ||
      scenario === 'connectivity-background-timeout' ||
      scenario === 'connectivity-auto-retry' ||
      scenario === 'connectivity-stalled-view' ||
      scenario === 'connectivity-delivery-timeout' ||
      scenario === 'engine-fetch-deadline' ||
      scenario === 'engine-body-deadline';
    if (checksDeadline) {
      const start = Date.UTC(2026, 0, 1);
      await page.clock.install({ time: start });
      await page.clock.pauseAt(start + 60_000);
      await page.exposeFunction('advanceConfirmationClock', (ms: number) =>
        // Jump directly to the retry without running unrelated Dexie timers
        // against a simulated 30 seconds of IndexedDB latency.
        scenario === 'connectivity-auto-retry'
          ? page.clock.fastForward(ms)
          : page.clock.runFor(ms),
      );
    }
    await page.goto('/?fixture');
    await expect(async () => {
      await page.evaluate(async () => {
        const path = '/src/lib/sync/engine.ts';
        await import(/* @vite-ignore */ path);
      });
    }).toPass();
    const result = await page.evaluate(
      async ({ fixture, scenario, checksDeadline }) => {
        const code = fixture.replaceAll(
          '../../src/',
          `${location.origin}/src/`,
        );
        const blob = new Blob([code], { type: 'text/javascript' });
        const url = URL.createObjectURL(blob);
        try {
          const m = await import(/* @vite-ignore */ url);
          const { advanceConfirmationClock } = window as typeof window & {
            advanceConfirmationClock?: (ms: number) => Promise<void>;
          };
          return await m.run(
            scenario,
            checksDeadline ? advanceConfirmationClock : undefined,
          );
        } finally {
          URL.revokeObjectURL(url);
        }
      },
      { fixture, scenario, checksDeadline },
    );
    expect(result).toBe('ok');
  });
const config = process.env.SCRATCHTREE_DEXIE_CONFIG
  ? JSON.parse(readFileSync(process.env.SCRATCHTREE_DEXIE_CONFIG, 'utf8'))
  : null;
test('managed disposable two-client confirmation and collection contract', async ({
  page,
  browserName,
}) => {
  test.skip(
    !config || browserName !== 'chromium',
    'Requires explicit disposable hosted configuration',
  );
  test.setTimeout(180000);
  page.on('console', (message) => {
    if (message.text().startsWith('task3-schema:')) console.log(message.text());
  });
  const statuses: { path: string; status: number }[] = [];
  const bodies: Promise<void>[] = [];
  let rejections = 0;
  page.on('response', (r) => {
    if (r.url() === config.databaseUrl + '/sync' && r.status() === 200)
      bodies.push(
        (async () => {
          const body = await r.json().catch(() => null);
          if (body?.rejections?.length) {
            rejections += body.rejections.length;
            console.log(
              JSON.stringify({ http200Rejections: body.rejections.length }),
            );
          }
        })(),
      );
    if (r.url().includes('/my/') || r.status() === 422) {
      const status = { path: new URL(r.url()).pathname, status: r.status() };
      statuses.push(status);
      console.log(JSON.stringify(status));
      if (r.status() === 422)
        bodies.push(
          (async () => {
            const error = (await r.text().catch(() => 'unavailable'))
              .replace(/[A-Za-z0-9_@.-]+@[A-Za-z0-9.-]+/g, '[email]')
              .replace(/[A-Za-z0-9_-]{40,}/g, '[redacted]')
              .slice(0, 1000);
            console.log(JSON.stringify({ error422: error }));
          })(),
        );
    }
  });
  await page.goto('/?fixture');
  await expect(async () => {
    await page.evaluate(async () => {
      const path = '/src/lib/sync/engine.ts';
      await import(/* @vite-ignore */ path);
    });
  }).toPass();
  const result = await page
    .evaluate(
      async ({ fixture, config }) => {
        const code = fixture.replaceAll(
          '../../src/',
          `${location.origin}/src/`,
        );
        const url = URL.createObjectURL(
          new Blob([code], { type: 'text/javascript' }),
        );
        try {
          return await (await import(/* @vite-ignore */ url)).runHosted(config);
        } finally {
          URL.revokeObjectURL(url);
        }
      },
      { fixture, config },
    )
    .catch(async (error) => {
      await Promise.allSettled(bodies);
      throw error;
    });
  await Promise.allSettled(bodies);
  console.log(JSON.stringify({ rest: statuses }));
  console.log(JSON.stringify({ hosted: result }));
  expect(rejections).toBeGreaterThan(0);
  expect(result).toMatchObject({
    collection: true,
    twoClients: true,
    largeSource: true,
  });
});
