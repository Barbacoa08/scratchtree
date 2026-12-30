import { test, expect, type Page } from '@playwright/test';
import { catalogShell } from '../fixtures/catalog-shell';
import { uuid } from '../performance/catalog/workload';
const visit = catalogShell();
const capture = (page: Page) =>
  page.getByRole('textbox', { name: 'New note Markdown' });
const stream = (page: Page) =>
  page.getByRole('region', { name: 'Note stream' });
const card = (page: Page, id: number) =>
  stream(page).locator('[data-entry-id="' + uuid(id) + '"]');
const open = async (page: Page, n: number) => {
  await page
    .getByRole('button', { name: 'Open tree Folder ' + n, exact: true })
    .click();
  await expect(stream(page)).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => window.full.state().location.itemId))
    .toBe(uuid(n));
};
const mount = async (page: Page, first = false) => {
  if (first) {
    await visit(page, '/workspace.html?fixture-' + crypto.randomUUID());
  } else await page.reload();
  await page.waitForFunction(() => !!window.full);
  if (first) await page.evaluate(() => window.full.fixture());
  await page.evaluate(() => window.full.open());
  await expect(capture(page)).toBeEditable();
};
test('windowed workspace retains distant edit, scoped drafts, and submitted Markdown through reload', async ({
  page,
}) => {
  await mount(page, true);
  await open(page, 0);
  await expect(capture(page)).toHaveText('First draft');
  await expect(card(page, 2)).toBeVisible();
  await expect(card(page, 598)).toHaveCount(0);
  await stream(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(card(page, 598)).toBeInViewport();
  await card(page, 598).locator('.note-body').dblclick();
  const editor = page.getByRole('textbox', { name: 'Edit Markdown' });
  await expect(editor).toHaveText('Edit draft');
  await editor.fill('**Distant** edit 雪');
  await editor.press('Escape');
  await expect(card(page, 598).locator('strong')).toHaveText('Distant');
  await open(page, 1);
  await expect(capture(page)).toHaveText('Second draft');
  await capture(page).fill('saved in second');
  await capture(page).press('Enter');
  await expect(stream(page).locator('article.primary')).toHaveText(
    /saved in second/,
  );
  await capture(page).fill('new second draft');
  await open(page, 0);
  await expect(capture(page)).toHaveText('First draft');
  await mount(page);
  await open(page, 0);
  await expect(capture(page)).toHaveText('First draft');
  await stream(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(card(page, 598).locator('strong')).toHaveText('Distant');
  await open(page, 1);
  await expect(capture(page)).toHaveText('new second draft');
  await stream(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(
    stream(page).getByText('saved in second', { exact: true }),
  ).toHaveCount(1);
});
test('indexed result reveals the exact unloaded sibling and clears search', async ({
  page,
}) => {
  await mount(page, true);
  await page.evaluate(() => window.full.build());
  const search = page.locator('#search');
  await search.fill('Row 537');
  await expect(card(page, 537)).toBeVisible();
  await search.press('Tab');
  await expect(stream(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(search).toHaveValue('');
  await expect(stream(page).locator('article.primary')).toHaveAttribute(
    'data-entry-id',
    uuid(537),
  );
  await expect(card(page, 537)).toBeInViewport();
  await expect(capture(page)).toHaveText('Second draft');
});

test('return to the last sibling reveals it after restoring a window', async ({
  page,
}) => {
  await mount(page, true);
  await open(page, 0);
  await capture(page).fill('last capture');
  await capture(page).press('Enter');
  const selected = stream(page).locator('article.primary');
  await expect(selected).toHaveText(/last capture/);
  await stream(page).focus();
  await page.keyboard.press('Meta+Backspace');
  await expect(selected).toHaveAttribute('data-entry-id', uuid(600));
  await expect(selected).toBeInViewport();
  await page.evaluate(() => window.full.build());
  const search = page.locator('#search');
  await search.fill('Row 537');
  await expect(card(page, 537)).toBeVisible();
  await search.fill('');
  await expect(search).toHaveValue('');
  await open(page, 1);
  await open(page, 0);
  await expect(selected).toHaveAttribute('data-entry-id', uuid(600));
  await expect(selected).toBeInViewport();
  await expect(stream(page)).toBeFocused();
});

test('keyboard editing stays visible while leaving the bottom of a restored window', async ({
  page,
}) => {
  await mount(page, true);
  await open(page, 0);
  await stream(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(card(page, 600)).toBeInViewport();
  await card(page, 600).locator('.note-body').click();
  await open(page, 1);
  await open(page, 0);
  await expect(card(page, 600)).toBeInViewport();
  for (let i = 0; i < 11; i++) await page.keyboard.press('ArrowUp');
  await page.keyboard.press('e');
  const editor = page.getByRole('textbox', { name: 'Edit Markdown' });
  await expect(editor).toBeFocused();
  await expect(card(page, 578)).toBeInViewport();
  await expect(card(page, 578).locator('.cm-content')).toBeFocused();
});

test('deleting a distant leaf selects the exact same-ordinal successor', async ({
  page,
}) => {
  await mount(page, true);
  await page.evaluate(() => window.full.build());
  const search = page.locator('#search');
  await search.fill('Row 537');
  await expect(card(page, 537)).toBeVisible();
  await search.press('Tab');
  await expect(stream(page)).toBeFocused();
  await page.keyboard.press('Enter');
  // The result card already has this ID and focus before navigation.
  await expect(search).toHaveValue('');
  await expect(capture(page)).toHaveText('Second draft');
  const selected = stream(page).locator('article.primary');
  await expect(selected).toHaveAttribute('data-entry-id', uuid(537));
  await expect(stream(page)).toBeFocused();
  await page.keyboard.press('Meta+Backspace');
  await expect(selected).toHaveAttribute('data-entry-id', uuid(539));
  await expect(selected).toBeInViewport();
  await expect(stream(page)).toBeFocused();
});

test('a same-tree Favorite hydrates a distant note before selecting it', async ({
  page,
}) => {
  await mount(page, true);
  await open(page, 0);
  expect(
    await page.evaluate(
      (id) => window.full.state().snapshot.items.some((item) => item.id === id),
      uuid(150),
    ),
  ).toBe(false);
  await page.getByRole('button', { name: 'Show open tabs' }).click();
  const rail = page.getByRole('complementary', {
    name: 'Favorites and groups',
  });
  await rail.getByRole('button', { name: 'Row 150 雪', exact: true }).click();
  await expect(stream(page).locator('article.primary')).toHaveAttribute(
    'data-entry-id',
    uuid(150),
  );
  await expect(card(page, 150)).toBeInViewport();
  await expect(stream(page)).toBeFocused();
});

test('deleting a loaded search match keeps stream focus on the next refreshed result', async ({
  page,
}) => {
  await mount(page, true);
  await open(page, 0);
  await page.evaluate(() => window.full.build());
  const search = page.locator('#search');
  await search.fill('deletionpair');
  await expect(card(page, 4)).toBeVisible();
  await card(page, 4).locator('.note-body').click();
  const selected = stream(page).locator('article.primary');
  await expect(selected).toHaveAttribute('data-entry-id', uuid(4));
  await expect(stream(page)).toBeFocused();
  await page.keyboard.press('Meta+Backspace');
  await expect(card(page, 4)).toHaveCount(0);
  await expect(selected).toHaveAttribute('data-entry-id', uuid(2));
  await expect(stream(page)).toBeFocused();
  await expect(search).toHaveValue('deletionpair');
});

test('leaf Trash undo and redo preserve full sibling order outside the page', async ({
  page,
}) => {
  await mount(page, true);
  await open(page, 0);
  const order = () =>
    page.evaluate(() => window.full.state().snapshot.window!.order);
  const before = await order();
  await card(page, 2).locator('.note-body').click();
  await page.keyboard.press('Meta+Backspace');
  await expect(card(page, 2)).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.full.state().undoAction))
    .toBe('Delete');
  await page.keyboard.press('Meta+z');
  await expect.poll(order).toEqual(before);
  await expect(card(page, 2)).toContainText('Row 2');
  await stream(page).focus();
  await page.keyboard.press('Meta+Shift+z');
  await expect.poll(order).toEqual(before.slice(1));
  await mount(page);
  await open(page, 0);
  expect(await order()).toEqual(before.slice(1));
});
test('M moves into a different tree with unloaded siblings and retains exact Undo', async ({
  page,
}) => {
  await mount(page, true);
  await open(page, 0);
  await card(page, 2).locator('.note-body').click();
  await page.keyboard.press('m');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('searchbox').fill('Folder 1');
  await expect(dialog.getByRole('option').first()).toContainText('Folder 1');
  await dialog.getByRole('searchbox').press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(card(page, 2)).toHaveCount(0);
  await open(page, 1);
  const order = () =>
    page.evaluate(() => window.full.state().snapshot.window!.order);
  expect((await order()).at(-1)).toBe(uuid(2));
  await page.keyboard.press('Meta+z');
  await expect.poll(async () => (await order()).length).toBe(300);
  await open(page, 0);
  await expect(card(page, 2)).toContainText('Row 2');
});

const exactOrder = (p: Page) =>
  p.evaluate(() => window.full.state().snapshot.window!.order);
const trash = (p: Page) =>
  p.getByRole('button', { name: 'Trash', exact: true });
test('multiple selections reorder, delete, and traverse both steps without losing unloaded rows', async ({
  page,
}) => {
  await mount(page, true);
  await open(page, 0);
  const before = await exactOrder(page);
  await card(page, 2).locator('.note-body').click();
  await card(page, 6)
    .locator('.note-body')
    .click({ modifiers: ['Meta'] });
  await page.keyboard.press('Meta+ArrowDown');
  const moved = [uuid(4), uuid(2), uuid(6), ...before.slice(3)];
  await expect.poll(() => exactOrder(page)).toEqual(moved);
  await stream(page).focus();
  await page.keyboard.press('Meta+Backspace');
  await expect
    .poll(() => exactOrder(page))
    .toEqual([uuid(4), ...before.slice(3)]);
  for (const order of [moved, before]) {
    await stream(page).focus();
    await page.keyboard.press('Meta+z');
    await expect.poll(() => exactOrder(page)).toEqual(order);
  }
  await mount(page);
  await open(page, 0);
  expect(await exactOrder(page)).toEqual(before);
});
test('a deleted tree retains descendants, supports permanent deletion in Trash, and restores the surviving order', async ({
  page,
}) => {
  await mount(page, true);
  await card(page, 0).locator('.note-body').click();
  await page.keyboard.press('Meta+Backspace');
  await expect(card(page, 0)).toHaveCount(0);
  await trash(page).click();
  await expect(card(page, 0)).toContainText('Folder 0');
  await card(page, 0).locator('.note-body').click();
  await page.keyboard.press('ArrowRight');
  await expect(card(page, 2)).toContainText('Row 2');
  const before = await exactOrder(page);
  expect(before).toHaveLength(300);
  await card(page, 2).locator('.note-body').click();
  await page.keyboard.press('Meta+Backspace');
  await expect.poll(() => exactOrder(page)).toEqual(before.slice(1));
  await trash(page).click();
  await card(page, 0).locator('.note-body').click();
  await page.getByRole('button', { name: 'Restore note', exact: true }).click();
  await expect(card(page, 0)).toHaveCount(0);
  await mount(page);
  await open(page, 0);
  expect(await exactOrder(page)).toEqual(before.slice(1));
});
test('promotion and leaving an empty tree retain the scoped composer across reload', async ({
  page,
}) => {
  await mount(page, true);
  await open(page, 0);
  await card(page, 2).locator('.note-body').click();
  await page.keyboard.press('ArrowRight');
  await expect(capture(page)).toBeFocused();
  await capture(page).fill('Scoped composer 🌲');
  await open(page, 0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.full
            .state()
            .snapshot.items.find((i) => i.markdown.includes('Row 2'))?.kind,
      ),
    )
    .toBe('note');
  await mount(page);
  await open(page, 0);
  await card(page, 2).locator('.note-body').click();
  await page.keyboard.press('ArrowRight');
  await expect(capture(page)).toHaveText('Scoped composer 🌲');
});

test('purging a searched ancestor keeps the surviving parent and its loaded window aligned', async ({
  page,
}) => {
  await mount(page, true);
  await open(page, 0);
  for (const source of ['Firstancestor', 'Secondbranch', 'Lastchild']) {
    await capture(page).fill(source);
    await capture(page).press('Enter');
    await expect(stream(page).locator('article.primary')).toContainText(source);
    if (source !== 'Lastchild') {
      await stream(page).focus();
      await page.keyboard.press('ArrowRight');
      await expect(capture(page)).toBeFocused();
    }
  }
  await page.getByRole('button', { name: 'Root', exact: true }).click();
  await card(page, 0).locator('.note-body').click();
  await page.keyboard.press('Meta+Backspace');
  await expect(card(page, 0)).toHaveCount(0);
  await trash(page).click();
  for (const title of ['Folder 0', 'Firstancestor', 'Secondbranch']) {
    const body = stream(page)
      .locator('article')
      .filter({ hasText: title })
      .locator('.note-body')
      .first();
    if (title === 'Firstancestor') await stream(page).press('End');
    await body.click();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('h1')).toContainText(title);
  }
  await expect(stream(page)).toContainText('Lastchild');
  await page.evaluate(() => window.full.build());
  const search = page.locator('#search');
  await search.fill('Firstancestor');
  await stream(page).locator('article .note-body').first().click();
  await page.keyboard.press('Meta+Backspace');
  await expect
    .poll(() => page.evaluate(() => window.full.state().location))
    .toEqual({ scope: 'trash', itemId: uuid(0) });
  await expect
    .poll(() =>
      page.evaluate(() => window.full.state().snapshot.window!.location),
    )
    .toEqual({ scope: 'trash', itemId: uuid(0) });
  await search.fill('');
  await expect.poll(() => exactOrder(page).then((ids) => ids.length)).toBe(300);
});

test('deleting an ancestor via Search exits the live empty tree, retains its draft, and allows Undo', async ({
  page,
}) => {
  await mount(page, true);
  await open(page, 0);
  await card(page, 2).locator('.note-body').click();
  await page.keyboard.press('ArrowRight');
  await expect(capture(page)).toBeFocused();
  await capture(page).fill('Empty tree draft');
  await page.evaluate(() => window.full.build());
  const search = page.locator('#search');
  await search.fill('Folder 0');
  await card(page, 0).locator('.note-body').click();
  await page.keyboard.press('Meta+Backspace');
  await expect
    .poll(() => page.evaluate(() => window.full.state().location))
    .toEqual({ scope: 'live', itemId: null });
  await expect
    .poll(() => page.evaluate(() => window.full.state().undoAction))
    .toBe('Delete');
  await search.fill('');
  await stream(page).focus();
  await page.keyboard.press('Meta+z');
  await expect(card(page, 0)).toBeVisible();
  await open(page, 0);
  await expect(card(page, 2)).toHaveAttribute('data-kind', 'note');
  await card(page, 2).locator('.note-body').click();
  await page.keyboard.press('ArrowRight');
  await expect(capture(page)).toHaveText('Empty tree draft');
});
