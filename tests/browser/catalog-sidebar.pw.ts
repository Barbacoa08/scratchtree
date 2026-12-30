import { expect, test } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';

type SidebarWindow = typeof window & {
  probe: typeof import('../fixtures/catalog-sidebar');
};

test.beforeEach(async ({ page }) => {
  await installCatalogProbe(page, './catalog-sidebar.ts');
});

for (const mode of ['stage', 'restore'] as const)
  test(`catalog ${mode} refuses sidebar overflow before replacing the active library`, async ({
    page,
  }) => {
    const result = await page.evaluate(
      (mode) => (window as SidebarWindow).probe.replacement(mode),
      mode,
    );
    expect(result).toEqual({
      unchanged: true,
      pins: 2,
      retired: 0,
      remaining: 0,
    });
  });

test('restore, move, and history cannot promote past the sidebar limit, while a grouped note can become a tree', async ({
  page,
}) => {
  const result = await page.evaluate(() =>
    (window as SidebarWindow).probe.promotions(),
  );
  expect(result).toEqual({
    unchanged: true,
    receipts: 1,
    sequence: 1,
    atLimit: true,
    kind: 'tree',
  });
});
