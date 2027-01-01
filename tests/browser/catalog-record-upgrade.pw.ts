import { test, expect } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';
declare const probe: typeof import('../fixtures/record-upgrade');
for (const advance of [true, false])
  test(
    'device handoff preserves private drafts and offline edits through ' +
      (advance ? 'a peer publication' : 'rollback'),
    async ({ page }) => {
      await installCatalogProbe(page, './record-upgrade.ts');
      expect(
        await page.evaluate(
          (flag) => probe.deviceTrial(flag ? 'peer' : 'rollback'),
          advance,
        ),
      ).toEqual({ devices: 2, revision: advance ? 3 : 34, drafts: 2 });
    },
  );

test('device handoff refuses an unresolved upload and preserves it across restart', async ({
  page,
}) => {
  await installCatalogProbe(page, './record-upgrade.ts');
  expect(await page.evaluate(() => probe.deviceTrial('pending'))).toEqual({
    pendingPreserved: true,
  });
});
