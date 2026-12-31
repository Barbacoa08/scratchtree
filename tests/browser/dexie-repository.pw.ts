import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const fixture = ts.transpileModule(
  readFileSync(
    new URL('../fixtures/dexie-repository.ts', import.meta.url),
    'utf8',
  ),
  {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ESNext,
    },
  },
).outputText;
const cases = [
  'durability',
  'queued-capture-recovery',
  'queued-capture-reopen',
  'queued-capture-purge',
  'commands',
  'stale-search-reveal',
  'stale-search-destination',
  'group-mutations',
  'drafts',
  'structure',
  'trash',
  'barriers',
  'backup',
  'capacity',
  'atomicity',
  'epoch-isolation',
  'lost-ack',
  'undo-facts',
  'backup-failures',
  'invalidations',
  'invalidation-reads',
  'local-restore-barriers',
  'remote-epoch',
  'aggregate-capacity',
  'indexed-capture-delete',
  'indexed-capture-revalidation',
  'field-merge-retry',
  'recovery-collision',
  'captured-outcome-clock',
  'purged-latest-input',
  'large-reorder-intent',
  'workspace-history',
  'local-workspace-history',
  'local-wide-reorder',
  'local-history-guards',
  'local-capture-interruption',
  'local-capture-transaction',
  'local-capture-binding',
  'local-capture-overflow',
  'local-checkpoint-full',
  'local-checkpoint-full-with-draft',
  'local-capture-retention',
  'local-retention-rollback',
  'local-transition-atomic',
  'local-capture-purge',
  'local-capture-split-export',
  'local-capture-handoff',
  'local-capture-restore',
  'local-capture-activation',
  'device-observer',
  'local-capture-abandoned',
  'keyboard-reorder-reopen',
  'keyboard-reorder-epoch',
  'keyboard-reorder-dirty-epoch',
] as const;
for (const scenario of cases)
  test(`real IndexedDB repository: ${scenario}`, async ({ page }) => {
    if (scenario === 'local-wide-reorder') test.setTimeout(120_000);
    await page.goto('/?fixture');
    await page.waitForFunction(() => '__test' in window);
    await expect(async () => {
      await page.evaluate(async () => {
        const path = '/src/lib/sync/repository.ts';
        await import(/* @vite-ignore */ path);
      });
    }).toPass();
    const result = await page.evaluate(
      async ({ scenario, fixture }) => {
        const code = fixture.replaceAll(
          '../../src/',
          `${location.origin}/src/`,
        );
        const path = URL.createObjectURL(
          new Blob([code], { type: 'text/javascript' }),
        );
        try {
          const { run } = await import(/* @vite-ignore */ path);
          return await run(scenario);
        } finally {
          URL.revokeObjectURL(path);
        }
      },
      { scenario, fixture },
    );
    expect(result).toBe('ok');
  });
