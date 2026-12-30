import { expect, test } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';

const cases = {
  history: 'validates both move proofs and reverses the original order',
  purge: 'purges complete subtrees atomically and preserves detached roots',
  navigation: 'promotes, demotes, restores, and reorders exact owners',
  stale: 'rejects incomplete and stale requests',
  lost: 'recovers a lost write response before accepting a newer checkpoint',
  nested:
    'retains nested independent deletions and isolates projected metadata',
  index: 'reuses only complete Move headers at the exact saved generation',
  capacity: 'enforces sidebar capacity atomically across promotions',
  offline: 'retains full executable proofs in the offline journal',
  successor: 'keeps the next Trash note mounted after purge and restore',
};
for (const check of Object.keys(cases) as (keyof typeof cases)[])
  test('catalog structure ' + cases[check], async ({ page }) => {
    await installCatalogProbe(
      page,
      '../performance/catalog/window-structure-check.ts',
    );
    expect(
      await page.evaluate(async (name) => {
        const { probe } = window as typeof window & {
          probe: typeof import('../performance/catalog/window-structure-check');
        };
        return probe.audit(name);
      }, check),
    ).toBe('passed');
  });
