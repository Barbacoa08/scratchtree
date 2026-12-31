import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const code = ts.transpileModule(
  readFileSync(
    new URL('../fixtures/dexie-session.ts', import.meta.url),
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
  'window-first-seed-lost',
  'window-first-seed-purged',
  'window-unpublished-retry',
  'window-unpublished-cancel',
  'window-large-seed',
  'window-large-seed-empty',
  'window-capture',
  'window-rejoin',
  'window-rebind',
  'cold',
  'local-observer',
  'local-stalled-writer',
  'local-peer-recovery',
  'peer-late-source',
  'peer-cancelled-join',
  'staging-access',
  'foreground-focus',
  'foreground-visible',
  'foreground-overlap',
  'foreground-away',
  'foreground-renew',
  'foreground-renew-rejected',
  'foreground-renew-stale',
  'foreground-renew-expired-grant',
  'foreground-renew-race',
  'foreground-renew-reblur',
  'foreground-renew-offline',
  'foreground-renew-interrupted',
  'foreground-renew-late-offline',
  'foreground-renew-reconnected',
  'foreground-renew-replaced',
  'foreground-renew-warning',
  'foreground-renew-delayed',
  'foreground-renew-inflight',
  'foreground-renew-unauthorized',
  'staging-early-payment',
  'first-payment-continuity',
  'first-payment-limit',
  'first-payment-interrupted',
  'first-payment-preflight',
  'first-payment-delayed',
  'first-payment-reopen',
  'first-payment-manage',
  'first-payment-sleep',
  'first-payment-restart',
  'first-payment-close',
  'first-payment-offline',
  'first-payment-signout',
  'first-payment-declined',
  'staging-offline-startup',
  'staging-expiry-rebind',
  'staging-setup-restart',
  'local-recovery-profile',
  'local-recovery-preference-failure',
  'transport-replacement',
  'local-journal-cap',
  'expired-retired-purge',
  'expired-overflow',
  'expired-token-overflow',
  'ordinary-export',
  'queued-recovery-export',
  'paused-raw-recovery',
  'queued-retry-complete',
  'queued-retry-interrupted',
  'switch-preservation',
  'rejoin-switch-preservation',
  'ordinary-refresh',
  'ordinary-refresh-capacity',
  'detach',
  'rejoin',
  'rejoin-late-draft',
  'rejoin-no-marker',
  'rejoin-interrupted',
  'barrier',
  'join',
  'changed-join',
  'join-peer',
  'join-foreign-safety',
  'join-cache-draft',
  'join-cache-no-pointer',
  'login-interrupted-account',
  'login-interrupted-tagged',
  'login-interrupted-ambiguous',
  'join-interrupted',
  'join-older-writer',
  'join-older-favorites',
  'join-late-draft',
  'join-late-expired',
  'join-cancelled',
  'join-cancelled-cleanup',
  'join-missing',
  'stale-prepare',
  'join-conflicts',
  'join-purge-conflict',
  'epoch',
  'account',
  'restart-cleanup',
  'archives',
  'offline-restore',
  'head',
  'sequence',
  'attached-cold',
  'attached-cold-confirmation',
  'attached-cold-confirmation-retry',
  'pending-transport-signout',
  'pending-adoption-signout',
  'empty-pointer',
  'transport-retry',
  'creation',
  'expired-cold',
  'cache-race-live',
  'cache-race-expired',
  'cache-race-before-logout',
  'cache-race-cleanup',
  'cache-race-cleanup-account',
  'cache-race-new-epoch',
  'cache-race-expired-cleanup',
  'purge-times',
  'stale-purge',
  'late-buffer',
]) {
  test('persistent session: ' + scenario, async ({ page }) => {
    if (
      scenario.startsWith('first-payment-') ||
      scenario.startsWith('foreground-')
    ) {
      await page.clock.install();
      await page.exposeFunction('advanceClock', (ms: number) =>
        page.clock.fastForward(ms),
      );
    }
    await page.goto('/?fixture');
    await expect(async () => {
      await page.evaluate(async () => {
        const path = '/src/lib/sync/session.ts';
        await import(/* @vite-ignore */ path);
      });
    }).toPass();
    const result = await page.evaluate(
      async ({ code, scenario }) => {
        const url = URL.createObjectURL(
          new Blob([code.replaceAll('../../src/', location.origin + '/src/')], {
            type: 'text/javascript',
          }),
        );
        try {
          return await (await import(/* @vite-ignore */ url)).run(scenario);
        } finally {
          URL.revokeObjectURL(url);
        }
      },
      { code, scenario },
    );
    expect(result).toBe('ok');
  });
}

test('managed disposable persistent Session lifecycle', async ({
  page,
  browserName,
}) => {
  test.skip(
    !process.env.SCRATCHTREE_SESSION_CONFIG || browserName !== 'chromium',
    'Explicit disposable session gate',
  );
  test.setTimeout(180000);
  const trace = test.info().project.use.trace;
  if (trace && trace !== 'off')
    throw Error('Disable tracing for the disposable hosted fixture.');
  const config = JSON.parse(
    readFileSync(process.env.SCRATCHTREE_SESSION_CONFIG!, 'utf8'),
  );
  const { databaseUrl, demoEmail, attachedConflict = false } = config;
  // Reserve the empty identity for this runner alone. A separately supplied
  // identity guards against accidentally loading another account's config.
  // Keep account values out of failure messages.
  if (
    demoEmail !== process.env.SCRATCHTREE_SESSION_DEMO ||
    typeof attachedConflict !== 'boolean' ||
    test.info().retry !== 0 ||
    test.info().project.repeatEach !== 1
  )
    throw Error(
      'Supply the authorized disposable Session identity for one run.',
    );
  if (
    databaseUrl !== 'https://zjf0aymuw.dexie.cloud' ||
    typeof demoEmail !== 'string' ||
    !demoEmail.endsWith('@demo.local')
  )
    throw Error('Disposable configuration required.');
  page.on('console', (msg) => {
    if (msg.text().startsWith('task4-managed:')) console.log(msg.text());
  });
  await page.goto('/?fixture');
  const src = ts.transpileModule(
    readFileSync(
      new URL('../fixtures/hosted-session.ts', import.meta.url),
      'utf8',
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
      },
    },
  ).outputText;
  await expect(async () => {
    await page.evaluate(async () => {
      const path = '/src/lib/sync/session.ts';
      await import(/* @vite-ignore */ path);
    });
  }).toPass();
  const result = await page.evaluate(
    async ({ src, databaseUrl, demoEmail, attachedConflict }) => {
      const url = URL.createObjectURL(
        new Blob([src.replaceAll('../../src/', location.origin + '/src/')], {
          type: 'text/javascript',
        }),
      );
      try {
        return await (
          await import(/* @vite-ignore */ url)
        ).run({ databaseUrl, demoEmail, attachedConflict });
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    { src, databaseUrl, demoEmail, attachedConflict },
  );
  expect(result.twoClients && result.itemsRemoved).toBe(true);
  expect(result.attachedConflict).toBe(attachedConflict);
});
