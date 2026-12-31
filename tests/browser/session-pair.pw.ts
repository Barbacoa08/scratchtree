import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const code = ts
  .transpileModule(
    readFileSync(
      new URL('../fixtures/session-pair.ts', import.meta.url),
      'utf8',
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
      },
    },
  )
  .outputText.replaceAll('../../src/', '/src/');

for (const [scenario, title, expected] of [
  [
    'conflict',
    'recover losing text and merge metadata after a lost reply',
    'Right _revision_',
  ],
  ['purge', 'honor a purge despite a late edit', ''],
  ['restore', 'reject a stale purge and its retry after restore', 'original'],
] as const) {
  test('two offline caches ' + title, async ({ page }) => {
    await page.route('**/tests/fixtures/session-pair.ts', (route) =>
      route.fulfill({ contentType: 'text/javascript', body: code }),
    );
    await page.goto('/?fixture');
    const source = await page.evaluate(async (scenario) => {
      const path = '/tests/fixtures/session-pair.ts';
      const fixture: typeof import('../fixtures/session-pair') = await import(
        /* @vite-ignore */ path
      );
      return fixture.exercise(scenario);
    }, scenario);
    expect(source).toBe(expected);
  });
}
