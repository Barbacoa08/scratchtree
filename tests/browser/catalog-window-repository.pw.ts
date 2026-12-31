import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

async function attachProbe(page: Page) {
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(
          new URL(
            '../performance/catalog/window-repository-check.ts',
            import.meta.url,
          ),
        ),
        name: 'probe',
        formats: ['iife'],
      },
    },
  });
  if (!Array.isArray(bundle)) throw Error('Expected standalone probe.');
  await page.route('**/*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  await page.goto('/');
  await page.addScriptTag({ content: bundle[0].output[0].code });
}

type ProbePage = typeof window & {
  probe: typeof import('../performance/catalog/window-repository-check');
};

test('windowed storage usage counts off-page Trash without reading saved bodies', async ({
  page,
}) => {
  await attachProbe(page);
  expect(
    await page.evaluate(() => (window as ProbePage).probe.auditSavedUsage()),
  ).toBe('passed');
});

test('windowed catalog writes use authoritative storage and exact retries', async ({
  page,
}) => {
  await attachProbe(page);
  expect(await page.evaluate(() => (window as ProbePage).probe.audit())).toBe(
    'passed',
  );
});

for (const kind of ['scroll', 'edit'] as const) {
  test(`cancelled ${kind} hydration stays out of the next checkpoint`, async ({
    page,
  }) => {
    await attachProbe(page);
    expect(
      await page.evaluate(
        (kind) => (window as ProbePage).probe.auditHydration(kind),
        kind,
      ),
    ).toBe('passed');
  });
}

const scenarios = {
  visit: 'leaf Trash Retry preserves a newer visit after a lost acknowledgment',
  draft: 'leaf Trash Retry retains an unrelated checkpoint after rollback',
  'draft-visit':
    'leaf Trash Retry retains both the later draft and the newer view',
  superseded: 'leaf Trash Retry rejects a superseding content write',
  'queued-scroll':
    'single leaf deletion survives a queued scroll that evicts its body',
  'ancestor-visit':
    'ancestor Delete Retry after returning to a descendant reveals the parent draft',
  'ancestor-edit':
    'ancestor Retry shows the parent draft without taking over a newer inline edit',
  'ancestor-checkpoint':
    'a checkpoint after lost ancestor Delete acknowledgment reveals the parent draft before Retry',
  ancestor:
    'single deletion of an unmounted ancestor returns to its surviving owner',
};
for (const mode of Object.keys(scenarios) as (keyof typeof scenarios)[]) {
  test(scenarios[mode], async ({ page }) => {
    await attachProbe(page);
    expect(
      await page.evaluate(
        (scenario) => (window as ProbePage).probe.auditSingleDelete(scenario),
        mode,
      ),
    ).toBe('passed');
  });
}
