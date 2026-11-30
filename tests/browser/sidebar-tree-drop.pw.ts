import { expect, test, type Locator, type Page } from '@playwright/test';

const note = (page: Page, id: string) =>
  page.locator(`[data-entry-id="${id}"]`);
const grip = (card: Locator) =>
  card.getByRole('button', { name: 'Reorder note', exact: true });
const tree = (page: Page, name: string) =>
  page.getByRole('button', { name: `Open tree ${name}`, exact: true });
const notice = (page: Page) =>
  page.getByRole('region', { name: 'Move confirmation' });

async function seed(page: Page, withSyncDetails = false) {
  await page.goto(withSyncDetails ? '/?fixture&authFixture' : '/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  return page.evaluate(async () => {
    const { repo, controller } = (window as any).__test;
    const [first, parent, second, destination, existing] = Array.from(
      { length: 5 },
      () => crypto.randomUUID(),
    );
    for (const [id, markdown, itemId] of [
      [first, 'First **note**', null],
      [parent, 'Parent', null],
      [second, 'Second note', null],
      [destination, 'Destination', parent],
      [existing, 'Existing child', destination],
    ])
      await repo.captureItem({
        id,
        location: { scope: 'live', itemId },
        markdown,
        draft: { key: itemId ? `compose:${itemId}` : 'compose', revision: 0 },
      });
    await controller.start();
    return { first, parent, second, destination, existing };
  });
}

async function startDrag(page: Page, card: Locator, target: Locator) {
  await card.hover();
  const source = (await grip(card).boundingBox())!;
  const destination = (await target.boundingBox())!;
  await page.mouse.move(
    source.x + source.width / 2,
    source.y + source.height / 2,
  );
  await page.mouse.down();
  const x = destination.x + destination.width / 2;
  const y = destination.y + destination.height / 2;
  await page.mouse.move(x, y, { steps: 12 });
  // Keep subsequent moves on the same element to dispatch dragover before release.
  await page.mouse.move(x + 5, y);
  await page.mouse.move(x + 10, y);
}

for (const grouped of [false, true]) {
  test(`sidebar drop appends ${grouped ? 'a selection' : 'one note'} and confirms only after saving`, async ({
    page,
  }) => {
    const ids = await seed(page, grouped);
    if (grouped) {
      await expect(
        page.getByText('Sync details', { exact: true }).locator('..'),
      ).toHaveJSProperty('open', false);
    }
    await page
      .getByRole('button', { name: 'Expand tree Parent', exact: true })
      .click();
    await note(page, ids.first).click();
    if (grouped) await note(page, ids.second).click({ modifiers: ['Meta'] });

    await page.evaluate(() => {
      const t = (window as any).__test;
      const move = t.repo.moveItems.bind(t.repo);
      t.repo.moveItems = async (request: Parameters<typeof move>[0]) => {
        await new Promise<void>((resolve) => (t.allowDrop = resolve));
        return move(request);
      };
    });
    const target = tree(page, 'Destination');
    await startDrag(page, note(page, ids.first), target);
    await expect(target.locator('..')).toHaveClass(/tree-drop-target/);
    await expect(notice(page)).toHaveCount(0);
    await page.mouse.up();
    await expect(target.locator('..')).not.toHaveClass(/tree-drop-target/);
    await expect
      .poll(() => page.evaluate(() => !!(window as any).__test.allowDrop))
      .toBe(true);
    await expect(notice(page)).toHaveCount(0);
    const liveStatus = page.locator('#move-status');
    await expect(liveStatus).toHaveAttribute('aria-live', 'polite');
    await expect(liveStatus).toBeEmpty();
    await page.evaluate(() => (window as any).__test.allowDrop());

    const toast = notice(page);
    const message = `Moved ${grouped ? '2 notes' : '1 note'} to Root / Parent / Destination.`;
    await expect(toast).toContainText(message);
    await expect(liveStatus).toHaveText(message);
    await expect(
      page.getByRole('heading', { name: 'Root', exact: true }),
    ).toBeVisible();
    await expect(note(page, ids.first)).toHaveCount(0);
    if (grouped) await expect(note(page, ids.second)).toHaveCount(0);

    await toast.getByRole('button', { name: 'Go to tree' }).click();
    const children = await page
      .locator('.note-card')
      .evaluateAll((cards) =>
        cards.map((card) => card.getAttribute('data-entry-id')),
      );
    expect(children).toEqual(
      grouped
        ? [ids.existing, ids.first, ids.second]
        : [ids.existing, ids.first],
    );
    await expect(note(page, ids.first)).toContainText('First note');
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(note(page, ids.existing)).toBeVisible();
    await expect(note(page, ids.first)).toHaveCount(0);
    await page.getByRole('button', { name: 'Root', exact: true }).click();
    await expect(note(page, ids.first)).toBeVisible();
    await expect(note(page, ids.second)).toBeVisible();
  });
}

test('sidebar rejects descendant and current-owner drops, and clears the guide when leaving', async ({
  page,
}) => {
  const ids = await seed(page);
  await page
    .getByRole('button', { name: 'Expand tree Parent', exact: true })
    .click();
  const destination = tree(page, 'Destination');
  await startDrag(page, note(page, ids.parent), destination);
  await expect(destination.locator('..')).not.toHaveClass(/tree-drop-target/);
  await page.mouse.up();
  await expect(notice(page)).toHaveCount(0);
  await expect(note(page, ids.parent)).toBeVisible();

  await startDrag(page, note(page, ids.first), destination);
  await expect(destination.locator('..')).toHaveClass(/tree-drop-target/);
  const search = (await page.getByRole('searchbox').boundingBox())!;
  await page.mouse.move(search.x + 12, search.y + 12);
  await expect(destination.locator('..')).not.toHaveClass(/tree-drop-target/);
  await page.mouse.up();
  await expect(notice(page)).toHaveCount(0);
  await expect(note(page, ids.first)).toBeVisible();

  await destination.click();
  await startDrag(page, note(page, ids.existing), destination);
  await expect(destination.locator('..')).not.toHaveClass(/tree-drop-target/);
  await page.mouse.up();
  await expect(note(page, ids.existing)).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Undo', exact: true }),
  ).toBeDisabled();
});

test('a failed sidebar move keeps the source and retries the original destination', async ({
  page,
}) => {
  const ids = await seed(page);
  await page
    .getByRole('button', { name: 'Expand tree Parent', exact: true })
    .click();
  await page.evaluate(() => {
    (window as any).__test.repo.fail = 'move';
  });
  const destination = tree(page, 'Destination');
  await startDrag(page, note(page, ids.first), destination);
  await page.mouse.up();

  const retry = page.getByRole('button', { name: 'Retry action', exact: true });
  await expect(retry).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await expect(note(page, ids.first)).toBeVisible();
  await note(page, ids.second).click();
  await page.evaluate(() => {
    (window as any).__test.repo.fail = null;
  });
  await retry.click();
  await expect(notice(page)).toContainText(
    'Moved 1 note to Root / Parent / Destination.',
  );
  await expect(note(page, ids.first)).toHaveCount(0);
  await expect(note(page, ids.second)).toHaveClass(/selected/);
  await destination.click();
  await expect(note(page, ids.first)).toBeVisible();
  await expect(note(page, ids.second)).toHaveCount(0);
});

test('dropping from Trash returns the note to the live tree and keeps Trash open', async ({
  page,
}) => {
  const ids = await seed(page);
  await note(page, ids.first).click();
  await page.keyboard.press('Meta+Backspace');
  await expect(note(page, ids.first)).toHaveCount(0);
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  const trashedNote = note(page, ids.first);
  await expect(trashedNote).toBeVisible();

  await startDrag(page, trashedNote, tree(page, 'Parent'));
  await page.mouse.up();
  await expect(notice(page)).toContainText('Moved 1 note to Root / Parent.');
  await expect(
    page.getByRole('heading', { name: 'Trash', exact: true, level: 1 }),
  ).toBeVisible();
  await expect(trashedNote).toHaveCount(0);

  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(trashedNote).toBeVisible();
});
