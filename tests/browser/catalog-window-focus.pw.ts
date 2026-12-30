import { expect, test, type Page } from '@playwright/test';
import { catalogShell } from '../fixtures/catalog-shell';
import { uuid } from '../performance/catalog/workload';

const visit = catalogShell('./window-focus-check');
const search = (page: Page) =>
  page.getByRole('searchbox', { name: 'Search saved notes' });
const stream = (page: Page) =>
  page.getByRole('region', { name: 'Note stream' });
const card = (page: Page, n: number) =>
  page.locator('[data-entry-id="' + uuid(n) + '"]');
const status = (page: Page) =>
  page.locator('.stream-header').getByRole('status');
const release = (page: Page) =>
  page.evaluate(() => window.searchFocusProbe.release());

async function open(page: Page) {
  await visit(page, '/workspace.html?search-focus-' + crypto.randomUUID());
  await page.evaluate(() => window.full.fixture());
  await page.evaluate(() => window.full.open());
}

async function pendingSearch(page: Page, query: string, fail = false) {
  await page.evaluate((fail) => window.searchFocusProbe.holdSearch(fail), fail);
  await search(page).fill(query);
  await page.waitForFunction(() => window.searchFocusProbe.waiting);
  await expect(status(page)).toHaveText('Searching saved notes…');
}

async function pendingRefresh(page: Page, note = 0) {
  await page.evaluate(async (note) => {
    window.searchFocusProbe.holdSearch();
    if (!(await window.searchFocusProbe.refresh(note)))
      throw Error('Refresh failed');
  }, note);
  await page.waitForFunction(() => window.searchFocusProbe.waiting);
  await expect(status(page)).toHaveText('Searching saved notes…');
}

test('Tab while an indexed search is pending selects and focuses its results on arrival', async ({
  page,
}) => {
  await open(page);
  await pendingSearch(page, 'Row 598');
  await page.keyboard.press('Tab');
  await expect(search(page)).toBeFocused();
  await release(page);
  await expect(stream(page)).toBeFocused();
  await expect(card(page, 598)).toHaveClass(/primary/);
});

test('a pending Tab cannot steal newer focus even if focus returns to Search', async ({
  page,
}) => {
  await open(page);
  await pendingSearch(page, 'Row 598');
  await page.keyboard.press('Tab');
  const editor = page.getByRole('textbox', { name: 'New note Markdown' });
  await editor.focus();
  await expect(editor).toBeFocused();
  await search(page).focus();
  await release(page);
  await expect(card(page, 598)).toBeVisible();
  await expect(search(page)).toBeFocused();
  await expect(card(page, 598)).not.toHaveClass(/primary/);
});

test('an empty or failed pending search leaves focus in Search', async ({
  page,
}) => {
  await open(page);
  await pendingSearch(page, 'No such note');
  await page.keyboard.press('Tab');
  await release(page);
  await expect(status(page)).toContainText('0 results found');
  await expect(search(page)).toBeFocused();
  await pendingSearch(page, 'Row 598', true);
  await page.keyboard.press('Tab');
  await release(page);
  await expect(status(page)).toContainText('Search failed');
  await expect(search(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(search(page)).not.toBeFocused();
});

test('a newer query wins over Tab requested for an older pending search', async ({
  page,
}) => {
  await open(page);
  await pendingSearch(page, 'Row 598');
  await page.keyboard.press('Tab');
  await search(page).fill('Row 597');
  await expect(card(page, 597)).toBeVisible();
  await release(page);
  await expect(search(page)).toBeFocused();
  await expect(card(page, 598)).toHaveCount(0);
  await expect(card(page, 597)).not.toHaveClass(/primary/);
});

test('Escape clears a pending search and its Tab intent', async ({ page }) => {
  await open(page);
  await pendingSearch(page, 'Row 598');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Escape');
  await expect(search(page)).toHaveValue('');
  await expect(stream(page)).toBeFocused();
  await release(page);
  await expect(card(page, 598)).toHaveCount(0);
});

test('same-query refresh keeps the original-note disclosure and focus without reporting a stale count', async ({
  page,
}) => {
  await open(page);
  await search(page).fill('word');
  const original = card(page, 601).getByRole('button', {
    name: 'Show original note',
  });
  await original.click();
  const hide = card(page, 601).getByRole('button', {
    name: 'Hide original note',
  });
  await hide.focus();
  await expect(hide).toBeFocused();
  await expect(status(page)).toHaveText('450 results found · 50 shown');
  await pendingRefresh(page);
  await expect(stream(page)).toHaveAttribute('aria-busy', 'true');
  await expect(hide).toBeFocused();
  await expect(hide).toHaveAttribute('aria-expanded', 'true');
  await release(page);
  await expect(status(page)).toHaveText('450 results found · 50 shown');
  await expect(stream(page)).not.toHaveAttribute('aria-busy', 'true');
  await expect(hide).toBeFocused();
  await expect(hide).toHaveAttribute('aria-expanded', 'true');
});

test('a focused disclosure survives an indexed result moving to the first position', async ({
  page,
}) => {
  await open(page);
  await search(page).fill('word');
  const note = card(page, 598);
  await note.getByRole('button', { name: 'Show original note' }).click();
  const hide = note.getByRole('button', { name: 'Hide original note' });
  await hide.focus();
  await pendingRefresh(page, 598);
  await expect(hide).toBeFocused();
  await release(page);
  await expect(stream(page).locator('article').first()).toHaveAttribute(
    'data-entry-id',
    uuid(598),
  );
  await expect(hide).toBeFocused();
  await expect(hide).toHaveAttribute('aria-expanded', 'true');
});

test('previous results ignore actions during a refresh and Tab keeps the current selection once it settles', async ({
  page,
}) => {
  await open(page);
  await search(page).fill('Row');
  await expect(status(page)).toHaveText('600 results found · 50 shown');
  await page.keyboard.press('Tab');
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
  const note = card(page, 598);
  await expect(note).toHaveClass(/primary/);
  await pendingRefresh(page);
  await note.getByRole('button', { name: 'Mark done' }).press('Enter');
  await stream(page).focus();
  await page.keyboard.press('Enter');
  await expect(search(page)).toHaveValue('Row');
  await search(page).focus();
  await page.keyboard.press('Tab');
  await release(page);
  await expect(stream(page)).toBeFocused();
  await expect(note).toHaveClass(/primary/);
  await expect(note.getByRole('button', { name: 'Mark done' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});
