import { expect, test } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';

type ProbePage = typeof window & {
  probe: typeof import('../performance/catalog/window-metadata-check');
};

for (const action of [
  'drafts',
  'completion',
  'wide completion',
  'color',
  'groups',
  'checkpoint retry',
  'pin limit',
] as const) {
  test(`windowed catalog preserves exact requests for ${action}`, async ({
    page,
  }) => {
    await installCatalogProbe(
      page,
      '../performance/catalog/window-metadata-check.ts',
    );
    expect(
      await page.evaluate(
        (action) => (window as ProbePage).probe.audit(action),
        action,
      ),
    ).toBe('passed');
  });
}
