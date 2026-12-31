import { expect, test, type Page } from '@playwright/test';
import { catalogShell } from '../fixtures/catalog-shell';
import { uuid } from '../performance/catalog/workload';

const visit = catalogShell('./window-metadata-shell-fixture');
const card = (page: Page, n: number) =>
  page.locator('[data-entry-id="' + uuid(n) + '"]');

test('catalog metadata reaches keyboard commands, the live Search index, and group history', async ({
  page,
}) => {
  await visit(page, '/workspace.html?metadata-' + crypto.randomUUID());
  await page.evaluate(() => window.full.fixture());
  await page.evaluate(() => window.full.open());
  await page.evaluate(() => window.full.build());

  const search = page.getByRole('searchbox', { name: 'Search saved notes' });
  const resultIds = () =>
    page.evaluate(() =>
      window.full.state().searchResults?.matches.map(({ item }) => item.id),
    );
  await search.fill('deletionpair');
  await expect.poll(resultIds).toEqual([uuid(4), uuid(2)]);
  await search.press('Escape');
  await page
    .getByRole('button', { name: 'Open tree Folder 0', exact: true })
    .click();

  await card(page, 2).click();
  await card(page, 4).click({ modifiers: ['Meta'] });
  await page.keyboard.press('x');
  await expect(
    card(page, 4).getByRole('button', { name: 'Mark done', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() => page.evaluate(() => window.metadataProbe.saved([2, 4, 6])))
    .toEqual({ done: [true, true, false], sequence: 1 });

  await search.fill('deletionpair');
  await expect.poll(resultIds).toEqual([uuid(2), uuid(4)]);
  await card(page, 2).click();
  await page.keyboard.press('l');
  const palette = page.getByRole('dialog', { name: 'Assign color' });
  await palette.getByRole('button', { name: 'Blue', exact: true }).click();
  await expect(palette).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        (id) =>
          window.full
            .state()
            .searchResults?.matches.find(({ item }) => item.id === id)?.item
            .color,
        uuid(2),
      ),
    )
    .toBe('blue');

  await card(page, 2).click();
  await page.keyboard.press('f');
  const members = () =>
    page.evaluate(() => window.full.state().snapshot.groups?.[0].itemIds);
  await expect.poll(members).toEqual([uuid(150), uuid(2)]);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(members).toEqual([uuid(150)]);
  await page.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect.poll(members).toEqual([uuid(150), uuid(2)]);
  await expect.poll(resultIds).toEqual([uuid(2), uuid(4)]);
});

test('X includes unmounted range members and Retry acknowledges the saved batch once', async ({
  page,
}) => {
  await visit(page, '/workspace.html?completion-range-' + crypto.randomUUID());
  await page.evaluate(() => window.full.fixture());
  await page.evaluate(() => window.metadataProbe.completeExcept(182));
  await page.evaluate(() => window.full.open());
  await page
    .getByRole('button', { name: 'Open tree Folder 0', exact: true })
    .click();

  const stream = page.getByRole('region', { name: 'Note stream' });
  const saved = () =>
    page.evaluate(() => window.metadataProbe.saved([2, 182, 600]));
  expect(await saved()).toEqual({ done: [true, false, true], sequence: 1 });
  await card(page, 2).click();
  await stream.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(card(page, 600)).toBeInViewport();
  await expect(card(page, 182)).toHaveCount(0);
  await card(page, 600).click({ modifiers: ['Shift'] });
  await expect(stream).toBeFocused();

  await page.evaluate(() => window.metadataProbe.loseCompletionResponse());
  await page.keyboard.press('x');
  const retry = page.getByRole('button', {
    name: 'Retry completion',
    exact: true,
  });
  await expect(retry).toBeVisible();
  expect(await saved()).toEqual({ done: [true, true, true], sequence: 2 });
  await retry.click();
  await expect(retry).toHaveCount(0);
  expect(await saved()).toEqual({ done: [true, true, true], sequence: 2 });

  await stream.focus();
  await page.keyboard.press('x');
  await expect
    .poll(saved)
    .toEqual({ done: [false, false, false], sequence: 3 });
});

test('newer draft checkpoints before Retry of a completion whose acknowledgment was lost', async ({
  page,
}) => {
  await visit(
    page,
    '/workspace.html?completion-checkpoint-' + crypto.randomUUID(),
  );
  await page.evaluate(() => window.full.fixture());
  await page.evaluate(() => window.full.open());
  const tree = page.getByRole('button', {
    name: 'Open tree Folder 0',
    exact: true,
  });
  await tree.click();
  await card(page, 2).locator('.note-body').click();
  await page.evaluate(() => window.metadataProbe.loseCompletionResponse());
  await page.keyboard.press('x');
  const retry = page.getByRole('button', {
    name: 'Retry completion',
    exact: true,
  });
  await expect(retry).toBeVisible();
  const saved = () => page.evaluate(() => window.metadataProbe.saved([2]));
  const acknowledged = await saved();
  expect(acknowledged.sequence).toBe(1);
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.fill('Newer composer 🌲');
  await retry.click();
  await expect(retry).toHaveCount(0);
  expect(await saved()).toEqual(acknowledged);
  await page.reload();
  await page.waitForFunction(() => !!window.full);
  await page.evaluate(() => window.full.open());
  await tree.click();
  await expect(composer).toHaveText('Newer composer 🌲');
  expect(await saved()).toEqual(acknowledged);
});
