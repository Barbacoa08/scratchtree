import { test, expect } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';
type Probe = typeof import('../fixtures/detached-purge');
const days90 = 90 * 86400000;
test.beforeEach(async ({ page }) =>
  installCatalogProbe(page, './detached-purge.ts'),
);
for (const scenario of [
  'edit',
  'color',
  'clean',
  'done',
  'restored',
  'new-child',
  'unpublished-child',
  'late-child',
  'replaced',
  'unrelated',
  'purged',
  'draft',
] as const) {
  test('detached purge across restart with ' + scenario, async ({ page }) => {
    const results = await page.evaluate(
      async ({ scenario, days90 }) => {
        const { exercise } = (window as unknown as { probe: Probe }).probe;
        const now = Date.now;
        const results = [];
        try {
          for (const age of [days90 - 1, days90, days90 + 1, 2 * days90]) {
            const start = now();
            Date.now = () => start;
            results.push(
              await exercise(scenario, () => {
                Date.now = () => start + age;
              }),
            );
          }
          return results;
        } finally {
          Date.now = now;
        }
      },
      { scenario, days90 },
    );
    const applies = [
      'clean',
      'unrelated',
      'color',
      'done',
      'edit',
      'late-child',
    ].includes(scenario);
    const rejected = ['restored', 'replaced', 'new-child'].includes(scenario);
    for (const result of results)
      expect(result).toEqual({
        addedSource: ['new-child', 'late-child'].includes(scenario)
          ? 'new child 雪\r\n'
          : null,
        source:
          scenario === 'restored' || scenario === 'new-child'
            ? 'original'
            : scenario === 'replaced'
              ? 'different note'
              : null,
        color: null,
        outside: scenario === 'unrelated' ? 'outside' : 'unrelated',
        purged: rejected ? 0 : 2,
        exactMarkers: true,
        exactArchives: true,
        retainedTimes: true,
        witnesses: applies ? 1 : 0,
        pending: applies ? ['purgeItem'] : [],
        archived: rejected
          ? ['purgeItem']
          : scenario === 'unpublished-child'
            ? ['captureItem']
            : scenario === 'purged'
              ? ['saveItemSource']
              : [],
        recovery: rejected
          ? ['library']
          : scenario === 'unpublished-child'
            ? ['new child 雪\r\n']
            : scenario === 'purged'
              ? ['local 📝\r\n']
              : scenario === 'draft'
                ? ['late draft 📝\r\n']
                : [],
      });
  });
}
