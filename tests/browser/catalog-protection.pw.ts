import { expect, test, type Page } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';

for (const name of ['audit', 'recovery-check', 'queued-check']) {
  test('disposable catalog ' + name, async ({ page }) => {
    await installCatalogProbe(page, '../performance/catalog/' + name + '.ts');
    expect(
      await page.evaluate(() =>
        (
          window as unknown as { probe: { audit: () => Promise<string> } }
        ).probe.audit(),
      ),
    ).toBe('passed');
  });
}

test('same-origin editors exclude a peer during account handoff and release the profile on close', async ({
  page,
  context,
}) => {
  const peer = await context.newPage();
  const owner = async (p: Page) =>
    p.evaluate(async () => {
      const w = window as unknown as {
        probe: typeof import('../../src/lib/platform/editor-lock');
        release: (() => void) | null;
      };
      w.release = await w.probe.acquireEditor(new AbortController().signal);
      return !!w.release;
    });
  const entry = '../../src/lib/platform/editor-lock.ts';
  await installCatalogProbe(page, entry);
  await installCatalogProbe(peer, entry);
  expect(await owner(page)).toBe(true);
  expect(await owner(peer)).toBe(false);
  await page.close();
  await expect.poll(() => owner(peer)).toBe(true);
  await peer.close();
});

test('an awaited editor release permits immediate lock reacquisition', async ({
  page,
}) => {
  await installCatalogProbe(page, '../../src/lib/platform/editor-lock.ts');
  await page.evaluate(async () => {
    const { probe } = window as unknown as {
      probe: typeof import('../../src/lib/platform/editor-lock');
    };
    const signal = new AbortController().signal;
    for (let attempt = 0; attempt < 10; attempt++) {
      const release = await probe.acquireEditor(signal);
      if (!release) throw Error(`Lock still held on attempt ${attempt + 1}.`);
      await release();
    }
  });
});
