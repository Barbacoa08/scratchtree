import { expect, test } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';
declare const probe: typeof import('../fixtures/catalog-live-move');

test('a live tree move protects descendants, sparse order, Trash, groups, replay, and promotion through history and reopen', async ({
  page,
}) => {
  await installCatalogProbe(page, './catalog-live-move.ts');
  expect(await page.evaluate(() => probe.exercise())).toEqual({
    bound: 3,
    afterRefusals: 0,
    receipt: true,
    receipts: 3,
    ok: true,
  });
});
