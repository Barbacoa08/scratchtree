import { expect, test, type Page } from '@playwright/test';
import { catalogShell } from '../fixtures/catalog-shell';
import { uuid } from '../performance/catalog/workload';

const visit = catalogShell('./window-edit-check');
const card = (page: Page, n: number) =>
  page.locator('[data-entry-id="' + uuid(n) + '"]');
const stream = (page: Page) =>
  page.getByRole('region', { name: 'Note stream' });
const editor = (page: Page) =>
  page.getByRole('textbox', { name: 'Edit Markdown' });
const composer = (page: Page) =>
  page.getByRole('textbox', { name: 'New note Markdown' });
const saved = (page: Page, n: number) =>
  page.evaluate((n) => window.editProbe.saved(n), n);

async function open(page: Page, folder: number) {
  await visit(page, '/workspace.html?edit-' + crypto.randomUUID());
  await page.evaluate(() => window.full.fixture());
  await page.evaluate(() => window.full.open());
  await page
    .getByRole('button', { name: 'Open tree Folder ' + folder, exact: true })
    .click();
  await expect(stream(page)).toBeFocused();
}

async function find(page: Page, n: number) {
  const search = page.locator('#search');
  await search.fill('Row ' + n);
  await expect(card(page, n)).toBeVisible();
  await search.press('Tab');
  await expect(stream(page)).toBeFocused();
  await expect(card(page, n)).toHaveClass(/primary/);
}

test('E edits an off-page result from another tree and preserves both composer drafts', async ({
  page,
}) => {
  await open(page, 1);
  await expect(composer(page)).toHaveText('Second draft');
  await expect(card(page, 598)).toHaveCount(0);
  await find(page, 598);
  await page.keyboard.press('e');
  await expect(editor(page)).toBeFocused();
  await expect(editor(page)).toHaveText('Edit draft');
  await expect(composer(page)).toHaveText('Second draft');
  await editor(page).fill('Row 598 **changed** 雪');
  await editor(page).press('Escape');
  await expect(stream(page)).toBeFocused();
  await expect(card(page, 598).locator('strong')).toHaveText('changed');
  await expect(card(page, 598)).toHaveClass(/primary/);
  await expect(page.locator('#search')).toHaveValue('Row 598');
  expect(await page.evaluate(() => window.full.state().location.itemId)).toBe(
    uuid(1),
  );
  expect(await saved(page, 598)).toMatchObject({
    item: { markdown: 'Row 598 **changed** 雪', parentId: uuid(0) },
    draft: null,
    sequence: 1,
    held: 0,
  });
  await page.keyboard.press('Enter');
  await expect(page.locator('#search')).toHaveValue('');
  await expect(card(page, 598)).toBeInViewport();
  await expect(card(page, 598)).toHaveClass(/primary/);
  await expect(composer(page)).toHaveText('First draft');
  await page.reload();
  await page.waitForFunction(() => !!window.full);
  await page.evaluate(() => window.full.open());
  await find(page, 598);
  await expect(card(page, 598).locator('strong')).toHaveText('changed');
});

test('Edit keeps a distant sibling active as autosaves change result membership and a stale worker result arrives', async ({
  page,
}) => {
  await open(page, 0);
  await expect(card(page, 600)).toHaveCount(0);
  await find(page, 600);
  await card(page, 600).getByRole('button', { name: 'Edit note' }).click();
  await expect(editor(page)).toBeFocused();
  await page.evaluate(() => window.editProbe.delayResult());
  await editor(page).fill('Row 600 first change');
  await page.waitForFunction(() => window.editProbe.waiting);
  await expect(editor(page)).toBeFocused();
  expect(await page.getByText('Editing outside search results').count()).toBe(
    0,
  );
  await editor(page).fill('Only **forest** remains');
  await expect(page.getByText('Editing outside search results')).toBeVisible();
  await page.waitForFunction(
    () => window.full.state().searchResults?.total === 0,
  );
  await page.evaluate(() => window.editProbe.release());
  await expect(editor(page)).toBeFocused();
  await expect(editor(page)).toHaveText('Only **forest** remains');
  await expect(page.getByText('Editing outside search results')).toBeVisible();
  expect(
    await page.evaluate(() => window.full.state().searchResults?.total),
  ).toBe(0);
  await editor(page).press('Escape');
  await expect(stream(page)).toBeFocused();
  await expect(card(page, 600)).toHaveCount(0);
  expect(await saved(page, 600)).toMatchObject({
    item: { markdown: 'Only **forest** remains' },
    sequence: 2,
    held: 0,
  });
  await page.locator('#search').fill('forest');
  await expect(card(page, 600).locator('strong')).toHaveText('forest');
});

test('a failed search edit retains its source through explicit retry and refuses unrelated cached items', async ({
  page,
}) => {
  await open(page, 0);
  await find(page, 537);
  expect(await page.evaluate(() => window.editProbe.select(2))).toBe(false);
  await page.keyboard.press('e');
  await expect(editor(page)).toBeFocused();
  await page.evaluate(() => window.editProbe.failWrite());
  await editor(page).fill('Row 537 protected text');
  await editor(page).press('Escape');
  await page.waitForFunction(
    () => window.full.state().outcome === 'checkpoint-failed',
  );
  await expect(editor(page)).toHaveText('Row 537 protected text');
  await expect(page.locator('#search')).toHaveValue('Row 537');
  expect(await saved(page, 537)).toMatchObject({ sequence: 0, held: 1 });
  await editor(page).press('Escape');
  await expect(stream(page)).toBeFocused();
  await expect(card(page, 537).locator('.note-body')).toHaveText(
    'Row 537 protected text',
  );
  expect(await saved(page, 537)).toMatchObject({
    item: { markdown: 'Row 537 protected text' },
    sequence: 1,
    held: 0,
  });
});

test('X updates only the indexed note and preserves its draft and selected result for the next toggle', async ({
  page,
}) => {
  await open(page, 1);
  await find(page, 598);
  const done = card(page, 598).getByRole('button', { name: 'Mark done' });
  await page.keyboard.press('x');
  await expect(done).toHaveAttribute('aria-pressed', 'true');
  await expect(card(page, 598)).toHaveClass(/primary/);
  expect(await saved(page, 598)).toMatchObject({
    item: { done: true, parentId: uuid(0) },
    draft: { markdown: 'Edit draft', revision: 4 },
    sequence: 1,
  });
  await done.click();
  await expect(done).toHaveAttribute('aria-pressed', 'false');
  expect(await saved(page, 598)).toMatchObject({
    item: { done: false },
    draft: { markdown: 'Edit draft' },
    sequence: 2,
  });
  await expect(composer(page)).toHaveText('Second draft');
});

test('restoring the exact saved source clears its old draft without advancing the note timestamp or content revision', async ({
  page,
}) => {
  await open(page, 1);
  const before = await saved(page, 598);
  await find(page, 598);
  await page.keyboard.press('e');
  await expect(editor(page)).toHaveText('Edit draft');
  await editor(page).fill(before.item.markdown);
  await editor(page).press('Escape');
  await expect(stream(page)).toBeFocused();
  expect(await saved(page, 598)).toEqual({ ...before, draft: null });
  await page.reload();
  await page.waitForFunction(() => !!window.full);
  await page.evaluate(() => window.full.open());
  await find(page, 598);
  await page.keyboard.press('e');
  await expect(editor(page)).toBeFocused();
  expect(await page.evaluate(() => window.full.state().source)).toBe(
    before.item.markdown,
  );
  await expect(editor(page).locator('.cm-line')).toHaveText(
    before.item.markdown.split('\n'),
  );
});

test('an autosave that moves one match to first place keeps the same active editor, history, and focus', async ({
  page,
}) => {
  await open(page, 1);
  await page.locator('#search').fill('Row');
  await expect(card(page, 596)).toBeVisible();
  await card(page, 596).locator('.note-body').click();
  await page.keyboard.press('e');
  await expect(editor(page)).toBeFocused();
  await page.keyboard.insertText(' additional');
  await expect(stream(page).locator('article').first()).toHaveAttribute(
    'data-entry-id',
    uuid(596),
  );
  await expect(editor(page)).toBeFocused();
  await page.keyboard.press('Meta+z');
  await expect(editor(page)).not.toContainText('additional');
  await page.keyboard.press('Escape');
  await expect(stream(page)).toBeFocused();
  expect(await saved(page, 596)).toMatchObject({
    item: { markdown: 'Row 596 雪\n**Details**\n- one\n- two' },
    sequence: 2,
  });
});

async function interruptTwoEdits(page: Page) {
  await open(page, 1);
  await find(page, 598);
  await page.keyboard.press('e');
  await expect(editor(page)).toBeFocused();
  for (const text of ['Row 598 first', 'Row 598 latest']) {
    await page.evaluate(() => window.editProbe.failWrite());
    await editor(page).fill(text);
    await editor(page).press('Escape');
    await page.waitForFunction(
      () => window.full.state().outcome === 'checkpoint-failed',
    );
    await expect(editor(page)).toHaveText(text);
    expect(await saved(page, 598)).toMatchObject({ sequence: 0, held: 1 });
  }
  expect(await saved(page, 598)).toMatchObject({
    draft: { markdown: 'Row 598 latest' },
  });
}

test('an interrupted editor retains the submitted original and newer draft separately across restart', async ({
  page,
}) => {
  await interruptTwoEdits(page);
  await page.evaluate(() => window.editProbe.failWrite(true));
  await page.reload();
  await page.waitForFunction(() => !!window.full);
  await expect(
    page.evaluate(() => window.editProbe.resumeFromAnotherSession()),
  ).rejects.toThrow(/changed/i);
  const review = await page.evaluate(() => window.full.recovery());
  expect(review.holds).toMatchObject([
    {
      command: {
        change: { kind: 'edit', id: uuid(598), markdown: 'Row 598 first' },
      },
    },
  ]);
  await page.evaluate(
    (review) => window.full.archiveInterrupted(review),
    review,
  );
  const reopened = await page.evaluate(() => window.full.open());
  expect(reopened).toMatchObject({ sequence: 0, recovery: 1 });
  await find(page, 598);
  await page.keyboard.press('e');
  await expect(editor(page)).toHaveText('Row 598 latest');
  expect(await page.evaluate(() => window.full.recovery())).toMatchObject({
    holds: [],
    recovery: [{ record: { itemId: uuid(598), markdown: 'Row 598 first' } }],
  });
});

test('typing after a failed edit protects both revisions and retries in order', async ({
  page,
}) => {
  await interruptTwoEdits(page);
  await editor(page).press('Escape');
  await expect(stream(page)).toBeFocused();
  expect(await saved(page, 598)).toMatchObject({
    item: { markdown: 'Row 598 latest' },
    sequence: 2,
    draft: null,
    held: 0,
  });
  expect(await page.evaluate(() => window.editProbe.submittedEdits())).toEqual([
    'Row 598 first',
    'Row 598 latest',
  ]);
});

test('a hidden selection cannot open an old result while the next search is pending', async ({
  page,
}) => {
  await open(page, 0);
  const search = page.locator('#search');
  await search.fill('Folder 1');
  await expect(card(page, 1)).toBeVisible();
  await search.press('Tab');
  await expect(card(page, 1)).toHaveClass(/primary/);
  await page.evaluate(() => {
    window.editProbe.delayResult();
    window.editProbe.query('Row 537');
  });
  await page.waitForFunction(() => window.editProbe.waiting);
  await expect(card(page, 1)).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await page.evaluate(() => window.editProbe.release());
  await expect(card(page, 537)).toBeVisible();
  await expect(search).toHaveValue('Row 537');
  expect(await page.evaluate(() => window.full.state().location.itemId)).toBe(
    uuid(0),
  );
});
