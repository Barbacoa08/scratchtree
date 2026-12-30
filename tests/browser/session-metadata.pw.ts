import { test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const code = ts
  .transpileModule(
    readFileSync(
      new URL('../fixtures/session-metadata.ts', import.meta.url),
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

for (const scenario of [
  'exact',
  'single',
  'group',
  'rebind',
  'identity',
  'epoch',
  'abort',
  'abort-peer',
  'retired',
  'journal',
  'fresh',
  'retire-race',
  'two-aborts',
  'applied-race',
  'changed-race',
  'cleanup',
  'preserve-abort',
]) {
  test('projected Session metadata Retry: ' + scenario, async ({ page }) => {
    await page.route('**/tests/fixtures/session-metadata.ts', (route) =>
      route.fulfill({ contentType: 'text/javascript', body: code }),
    );
    await page.goto('/?fixture');
    await page.evaluate(async (scenario) => {
      const path = '/tests/fixtures/session-metadata.ts';
      const fixture: typeof import('../fixtures/session-metadata') =
        await import(/* @vite-ignore */ path);
      await fixture.exercise(scenario);
    }, scenario);
  });
}
