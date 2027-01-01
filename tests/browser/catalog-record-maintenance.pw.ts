import { test, expect } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';
declare const probe: typeof import('../fixtures/record-maintenance');
test('a private checkpoint during worker delivery cancels automatic Trash publication', async ({
  page,
}) => {
  await installCatalogProbe(page, './record-maintenance.ts');
  expect(await page.evaluate(() => probe.draftDuringPermission())).toEqual({
    refused: true,
    items: ['Old tree'],
    pending: true,
    drafts: 1,
  });
});
