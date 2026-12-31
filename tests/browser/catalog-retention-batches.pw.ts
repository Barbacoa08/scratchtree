import { expect, test } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';

declare const probe: typeof import('../fixtures/catalog-retention-batches');

test.beforeEach(async ({ page }) => {
  await installCatalogProbe(page, './catalog-retention-batches.ts');
});

test('every permitted Trash prefix repairs its own references and preserves the remaining tree', async ({
  page,
}) => {
  await expect(
    page.evaluate(() => probe.sweepTreeInPrefixes()),
  ).resolves.toEqual({
    sizes: [192, 192, 2],
    more: [true, true, false],
    exactOrder: true,
    updatedLater: [null, 6, 1, 0, 0],
    undoCounts: [3, 2, 1],
    groupCounts: [2, 1, 1],
    survivor: [null, 11],
    remaining: 1,
  });
});

test('source bytes bound each permit and a later account marker leaves a resumable committed prefix', async ({
  page,
}) => {
  await expect(
    page.evaluate(() => probe.interruptedSourceBoundSweep()),
  ).resolves.toEqual({
    sizes: [2, 2],
    more: [true, false],
    refused: true,
    countBeforeResume: 1,
    exactHistory: true,
    remaining: 0,
  });
});
