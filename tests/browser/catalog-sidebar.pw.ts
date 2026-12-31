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
    test.slow();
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
  test.slow();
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

test('navigation rebuilds after a recovered restore, membership changes, Trash, and purge', async ({
  page,
}) => {
  const result = await page.evaluate(() =>
    (window as SidebarWindow).probe.rebuildNavigation(),
  );
  expect(result).toEqual({
    scope: ['trash', 'live', 'live', 'trash', undefined],
    grouped: true,
    purged: ['New note 🌱'],
  });
});

test('navigation keeps immutable pins through draft saves, completion, move, Undo, and Redo', async ({
  page,
}) => {
  const result = await page.evaluate(() =>
    (window as SidebarWindow).probe.cachedNavigation(),
  );
  expect(result).toEqual({
    frozen: true,
    unchanged: true,
    reads: [0, 0, 1, 1, 1, 1],
    done: true,
    moves: [
      [true, 1, 0, true],
      [false, 0, 1, true],
      [true, 1, 0, true],
    ],
    matchesReopen: true,
    originalIntact: true,
    incoming: 'Arrived remotely',
  });
});

test('Undo promotes an empty source that was demoted after moving its last child', async ({
  page,
}) => {
  expect(
    await page.evaluate(() =>
      (window as SidebarWindow).probe.historyPromotion(),
    ),
  ).toEqual([true, false, true, true]);
});

test('cold navigation rejects a duplicate unpinned sibling in a wide order', async ({
  page,
}) => {
  await page.evaluate(() => (window as SidebarWindow).probe.duplicateSibling());
});
