import { editorRedoKey } from '../fixtures/editor-keys';
import { test, expect } from '@playwright/test';
const replace = async (page: import('@playwright/test').Page, text: string) => {
  const e = page.getByRole('textbox', { name: 'New note Markdown' });
  await e.focus();
  await e.press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
};
const edit = (page: import('@playwright/test').Page) =>
  page.getByRole('textbox', { name: 'New note Markdown' });
test.beforeEach(async ({ page }) => {
  await page.goto('/?fixture');
  await expect(edit(page)).toBeVisible();
});
test('visible live emphasis, combined markers, code fences, and dangling source', async ({
  page,
}) => {
  const editor = edit(page);
  const source =
    '*italic* **bold** ***both***\n\n```js\nconst value = "*literal*";\n```\n- one\n  - two\n*dangling';
  await replace(page, source);
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__test.controller.state.source),
    )
    .toBe(source);
  await expect(
    editor.locator('.cm-emphasis').getByText('italic', { exact: true }),
  ).toBeVisible();
  await expect(
    editor.locator('.cm-strong').getByText('bold', { exact: true }),
  ).toBeVisible();
  await expect(
    editor.locator('.cm-emphasis.cm-strong').getByText('both', { exact: true }),
  ).toBeVisible();
  await expect(
    editor
      .locator('.cm-line')
      .filter({ hasText: 'const value' })
      .locator('.cm-emphasis'),
  ).toHaveCount(0);
  await expect(
    editor
      .locator('.cm-line')
      .filter({ hasText: '*dangling' })
      .locator('.cm-emphasis'),
  ).toHaveCount(0);
  await replace(page, 'plain');
  await expect(editor.locator('.cm-emphasis')).toHaveCount(0);
});
test('Shift Enter is multiline, and undo and redo preserve the edit', async ({
  page,
}) => {
  const editor = edit(page);
  await replace(page, 'α **bold**  ');
  await editor.press('End');
  await editor.press('Shift+Enter');
  await editor.press('x');
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__test.controller.sourceFor('compose'),
      ),
    )
    .toBe('α **bold**  \nx');
  await editor.press('ControlOrMeta+z');
  await expect(editor).not.toContainText('x');
  await editor.press(editorRedoKey);
  await expect(editor).toContainText('x');
  await expect(page.getByRole('article', { name: 'Saved note' })).toHaveCount(
    0,
  );
});

test('clipboard copies exact Markdown, pastes it, and IME Enter never submits', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const editor = edit(page);
  const source =
    'α **bold**  \n- one\n  - nested\n```js\nlet x="*literal*";\n```\n';
  await replace(page, source);
  await editor.press('ControlOrMeta+a');
  await editor.press('ControlOrMeta+c');
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(source);
  await editor.press('ControlOrMeta+a');
  await editor.press('Backspace');
  await expect(editor).toHaveText('');
  await editor.press('ControlOrMeta+v');
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__test.controller.state.source),
    )
    .toBe(source);
  await editor.dispatchEvent('keydown', {
    key: 'Enter',
    metaKey: process.platform === 'darwin',
    ctrlKey: process.platform !== 'darwin',
    isComposing: true,
  });
  await expect(page.getByRole('article', { name: 'Saved note' })).toHaveCount(
    0,
  );
});

test('Mod Enter persists exact Markdown without adding a line', async ({
  page,
}) => {
  const editor = edit(page);
  const source = 'one\ntwo';
  await replace(page, source);
  await editor.press('ControlOrMeta+Enter');
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as any).__test.repo.snapshot.items.filter(
            (x: any) => x.kind === 'note',
          )[0]?.markdown,
      ),
    )
    .toBe(source);
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__test.controller.state.source),
    )
    .toBe('');
});
