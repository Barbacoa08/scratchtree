import { expect, test } from '@playwright/test';

test('the Move search worker preserves request order through edits, purge, and replacement', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const result = await page.evaluate(async (modulePath) => {
    const { createEngine } = (await import(
      /* @vite-ignore */ modulePath
    )) as typeof import('../../src/lib/move-search/engine');
    const engine = createEngine();
    try {
      const initial = engine.replace([
        { id: 'b', first: 'Quik Notes', body: '' },
        { id: 'c', first: 'Meeting recap', body: 'Quick Notes' },
        { id: 'a', first: 'Quick Notes', body: '' },
      ]);
      const [, exact, typo] = await Promise.all([
        initial,
        engine.search('Quick Notes'),
        engine.search('quik notes'),
      ]);

      const update = engine.update(
        [{ id: 'a', first: 'Changed heading', body: '' }],
        ['b'],
      );
      const [, changed, previous] = await Promise.all([
        update,
        engine.search('changed'),
        engine.search('Quick Notes'),
      ]);

      const replacement = engine.replace([
        { id: 'a', first: 'New library', body: '' },
      ]);
      const [, priorLibrary, currentLibrary] = await Promise.all([
        replacement,
        engine.search('Quick Notes'),
        engine.search('library'),
      ]);
      const pending = engine.search('library');
      engine.dispose();
      return {
        exact,
        typo,
        changed,
        previous,
        priorLibrary,
        currentLibrary,
        disposed: await pending.then(
          () => false,
          (error: unknown) => error instanceof Error,
        ),
      };
    } finally {
      engine.dispose();
    }
  }, '/src/lib/move-search/engine.ts');

  expect(result.exact).toEqual(['a', 'b', 'c']);
  expect(result.typo).toEqual(['b', 'a']);
  expect(result.changed).toEqual(['a']);
  expect(result.previous).toEqual(['c']);
  expect(result.priorLibrary).toEqual([]);
  expect(result.currentLibrary).toEqual(['a']);
  expect(result.disposed).toBe(true);
});
