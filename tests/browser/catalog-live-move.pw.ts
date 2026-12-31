import { expect, test } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';
declare const probe: typeof import('../fixtures/catalog-live-move');

for (const previous of [3, 4] as const) {
  test(`a live tree move protects exact saved state after upgrading schema ${previous}`, async ({
    page,
  }) => {
    await installCatalogProbe(page, './catalog-live-move.ts');
    expect(
      await page.evaluate((version) => probe.exercise(version), previous),
    ).toEqual({
      bound: 3,
      afterRefusals: 0,
      receipt: true,
      receipts: 3,
      ok: true,
    });
  });
}

test('an interrupted Root index upgrade rolls back and can retry', async ({
  page,
}) => {
  await installCatalogProbe(page, './catalog-live-move.ts');
  expect(await page.evaluate(() => probe.interruptedRootUpgrade())).toEqual({
    batches: 2,
    version: 5,
    inactiveEpoch: true,
    complete: true,
  });
});

test('full export detects an unindexed Trash root and an unrelated missing child', async ({
  page,
}) => {
  await installCatalogProbe(page, './catalog-live-move.ts');
  expect(await page.evaluate(() => probe.rootIndexAudit())).toBe(true);
});
