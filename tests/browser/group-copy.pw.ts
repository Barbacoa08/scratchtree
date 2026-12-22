import { expect, test, type Page } from '@playwright/test';

const card = (page: Page, id: string) =>
  page.locator(`[data-entry-id="${id}"]`);
const sources = [
  '  first **Markdown**\r\nnext  ',
  '# Tree source',
  '```js\nconst x = 1;\n```\n',
];
async function seed(page: Page, markdown = sources) {
  await page.addInitScript(() => {
    (window as any).__copies = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        async writeText(text: string) {
          if ((window as any).__copyFails) throw new Error('Clipboard denied');
          (window as any).__copies.push(text);
        },
      },
    });
  });
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  return page.evaluate(async (markdown) => {
    const t = (window as any).__test;
    const ids = Array.from({ length: markdown.length + 1 }, () =>
      crypto.randomUUID(),
    );
    t.seed({
      items: [
        ...markdown.map((source, index) => ({
          id: ids[index],
          markdown: source,
          kind: index === 1 ? 'tree' : 'note',
          position: index,
          createdAt: markdown.length - index,
        })),
        {
          id: ids[markdown.length],
          parentId: ids[1],
          markdown: 'Do not copy descendants',
        },
      ],
      drafts: [],
      undoDeleteIds: [],
    });
    await t.controller.start();
    return ids;
  }, markdown);
}
const copies = (page: Page) => page.evaluate(() => (window as any).__copies);
const selected = (page: Page) =>
  page
    .locator('.note-card.selected')
    .evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-entry-id')),
    );

test('C spaces each pair independently around multi-paragraph notes', async ({
  page,
}) => {
  const ids = await seed(page, [
    'First',
    'Second',
    'One.\n\nTwo.',
    'Third',
    'Last',
  ]);
  await card(page, ids[0]).click();
  await card(page, ids[4]).click({ modifiers: ['Shift'] });
  await page.getByRole('region', { name: 'Note stream' }).focus();
  await page.keyboard.press('c');
  await expect
    .poll(() => copies(page))
    .toEqual(['First\n\nSecond\n\n\nOne.\n\nTwo.\n\n\nThird\n\nLast']);
});

test('C copies nonadjacent selections in displayed order with one blank line and exact source', async ({
  page,
}) => {
  const ids = await seed(page);
  await card(page, ids[2]).click();
  await card(page, ids[0]).click({ modifiers: ['Meta'] });
  await page.getByRole('region', { name: 'Note stream' }).focus();
  await page.keyboard.press('c');
  await expect
    .poll(() => copies(page))
    .toEqual([sources[0] + '\n\n' + sources[2]]);
  await expect.poll(() => selected(page)).toEqual([ids[0], ids[2]]);
});

test('Copy Markdown copies the selected tree source and sibling, excluding descendants', async ({
  page,
}) => {
  const ids = await seed(page);
  await card(page, ids[1]).click();
  await card(page, ids[2]).click({ modifiers: ['Meta'] });
  await card(page, ids[2])
    .getByRole('button', { name: 'Copy Markdown', exact: true })
    .click();
  await expect
    .poll(() => copies(page))
    .toEqual([sources[1] + '\n\n' + sources[2]]);
});

test('copy failure preserves group selection and exact source', async ({
  page,
}) => {
  const ids = await seed(page);
  await card(page, ids[0]).click();
  await card(page, ids[2]).click({ modifiers: ['Meta'] });
  await page.evaluate(() => {
    (window as any).__copyFails = true;
  });
  await page.getByRole('region', { name: 'Note stream' }).focus();
  await page.keyboard.press('c');
  await expect(
    page.getByText(
      'Copy failed. Your source is unchanged; retry Copy Markdown.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect.poll(() => selected(page)).toEqual([ids[0], ids[2]]);
  expect(
    await page.evaluate(() =>
      (window as any).__test.repo.snapshot.items
        .slice(0, 3)
        .map((item: any) => item.markdown),
    ),
  ).toEqual(sources);
  await page.evaluate(() => {
    (window as any).__copyFails = false;
  });
  await page.keyboard.press('c');
  await expect
    .poll(() => copies(page))
    .toEqual([sources[0] + '\n\n' + sources[2]]);
});

test('typing C in an editor does not invoke card copying', async ({ page }) => {
  const ids = await seed(page);
  await card(page, ids[0]).click();
  await page.keyboard.press('e');
  const editor = page.getByRole('textbox', { name: 'Edit Markdown' });
  await expect(editor).toBeFocused();
  await editor.press('c');
  expect(await copies(page)).toEqual([]);
});

test('Command-C copies selected notes once, leaving text selections and editors alone', async ({
  page,
}) => {
  const ids = await seed(page);
  await card(page, ids[2]).click();
  await card(page, ids[0]).click({ modifiers: ['Meta'] });
  await page.keyboard.press('Meta+c');
  const group = [sources[0] + '\n\n' + sources[2]];
  expect(await copies(page)).toEqual(group);
  await card(page, ids[0])
    .locator('strong')
    .evaluate((el) => window.getSelection()?.selectAllChildren(el));
  await page.keyboard.press('Meta+c');
  expect(await copies(page)).toEqual(group);
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await page.keyboard.press('e');
  await expect(
    page.getByRole('textbox', { name: 'Edit Markdown' }),
  ).toBeFocused();
  await page.keyboard.press('Meta+c');
  expect(await copies(page)).toEqual(group);
});
