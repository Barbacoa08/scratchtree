import { expect, test, type Page } from '@playwright/test';

const search = (page: Page) => page.getByRole('searchbox');
const stream = (page: Page) =>
  page.getByRole('region', { name: 'Note stream' });
const card = (page: Page, text: string) =>
  stream(page).getByRole('article').filter({ hasText: text });
const capture = (page: Page) =>
  page.getByRole('textbox', { name: 'New note Markdown' });
const edit = (page: Page) =>
  page.getByRole('textbox', { name: 'Edit Markdown' });

async function seed(page: Page, trash = false) {
  await page.goto('/?fixture');
  await capture(page).waitFor();
  await page.evaluate(async (trash) => {
    const { repo, controller } = (window as any).__test;
    const id = (n: number) => `10000000-0000-4000-8000-00000000000${n}`;
    for (const [n, markdown, parent] of [
      [1, 'Project', null],
      [2, 'Needle at root', null],
      [3, 'Needle in project', 1],
      [4, 'Unmatched sibling', 1],
    ] as const) {
      const itemId = parent === null ? null : id(parent);
      await repo.captureItem({
        id: id(n),
        location: { scope: 'live', itemId },
        markdown,
        draft: { key: itemId ? `compose:${itemId}` : 'compose', revision: 0 },
      });
    }
    // Give the root result the latest edit so this navigation order is deterministic.
    repo.snapshot.items.find(
      (item: { id: string }) => item.id === id(2),
    ).updatedAt = Date.now() + 1000;
    if (trash) await repo.deleteItem(id(1));
    await controller.start();
  }, trash);
}

test('Tab enters the results and Enter reveals the selected note for stream shortcuts', async ({
  page,
}) => {
  await seed(page);
  await search(page).fill('nedle');
  await page.keyboard.press('Tab');
  await expect(stream(page)).toBeFocused();
  await expect(card(page, 'Needle at root')).toHaveClass(/selected/);
  const announcement = page.locator('[aria-live="polite"]').filter({
    hasText: 'Result',
  });
  await expect(announcement).toHaveText('Result 1 of 2. Needle at root. Root.');
  await page.keyboard.press('ArrowDown');
  await expect(card(page, 'Needle in project')).toHaveClass(/selected/);
  await expect(announcement).toHaveText(
    'Result 2 of 2. Needle in project. Root / Project.',
  );
  await search(page).focus();
  await page.keyboard.press('Tab');
  await expect(card(page, 'Needle in project')).toHaveClass(/selected/);
  await expect(stream(page)).toHaveAccessibleDescription(
    /Result 2 of 2\. Needle in project\. Root \/ Project\./,
  );
  await page.keyboard.down('Enter');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Root / Project',
  );
  await expect(search(page)).toHaveValue('');
  await expect(card(page, 'Unmatched sibling')).toBeVisible();
  await expect(card(page, 'Needle in project')).toHaveClass(/selected/);
  await expect(card(page, 'Needle in project')).toHaveAttribute(
    'data-kind',
    'note',
  );
  await expect(stream(page)).toBeFocused();
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(card(page, 'Needle in project')).toHaveClass(/selected/);
  await page.keyboard.press('e');
  await expect(edit(page)).toBeFocused();
  await expect(edit(page)).toHaveText('Needle in project');
  await page.keyboard.press('Escape');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Root / Project / Needle in project',
  );
});

test('Tab follows normal order when Search is blank or has no matches', async ({
  page,
}) => {
  await seed(page);
  for (const query of ['', 'no matching source']) {
    await search(page).fill(query);
    const browserOwnsTab = await search(page).evaluate((input) =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(browserOwnsTab).toBe(true);
  }
});

test('double-click reveals a result already in the current tree', async ({
  page,
}) => {
  await seed(page);
  await search(page).fill('at root');
  await card(page, 'Needle at root')
    .getByText('Needle at root', { exact: true })
    .dblclick({ position: { x: 8, y: 8 } });
  await expect(search(page)).toHaveValue('');
  await expect(card(page, 'Needle at root')).toHaveClass(/selected/);
  await expect(stream(page)).toBeFocused();
  await expect(edit(page)).toHaveCount(0);
  await page.keyboard.press('e');
  await expect(edit(page)).toBeFocused();
});

test('Right Arrow enters the result directly from Search', async ({ page }) => {
  await seed(page);
  await search(page).fill('in project');
  await card(page, 'Needle in project').click();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Root / Project / Needle in project',
  );
  await expect(search(page)).toHaveValue('');
  await expect(capture(page)).toBeFocused();
});

test('Enter reveals the owner of a Trash result within Trash', async ({
  page,
}) => {
  await seed(page, true);
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await search(page).fill('in project');
  await card(page, 'Needle in project').click();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Trash / Project',
  );
  await expect(search(page)).toHaveValue('');
  await expect(card(page, 'Needle in project')).toHaveClass(/selected/);
  await expect(stream(page)).toBeFocused();
});

test('a failed checkpoint keeps Search open and Retry reveals the original result', async ({
  page,
}) => {
  await seed(page);
  await page.evaluate(() => ((window as any).__test.repo.fail = 'checkpoint'));
  await capture(page).fill('draft to keep');
  await search(page).fill('needle');
  await card(page, 'Needle in project').click();
  await page.keyboard.press('Enter');
  const retry = page.getByRole('button', { name: 'Retry action', exact: true });
  await expect(retry).toBeVisible();
  await expect(search(page)).toHaveValue('needle');
  await expect(capture(page)).toHaveText('draft to keep');
  await card(page, 'Needle at root').click();
  await page.evaluate(() => ((window as any).__test.repo.fail = null));
  await retry.click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Root / Project',
  );
  await expect(search(page)).toHaveValue('');
  await expect(card(page, 'Needle in project')).toHaveClass(/selected/);
  await expect(stream(page)).toBeFocused();
});

for (const newerQuery of ['unmatched', '']) {
  test(`a pending reveal respects ${newerQuery ? 'newer Search input' : 'Escape from Search'}`, async ({
    page,
  }) => {
    await seed(page);
    await page.evaluate(() => {
      const fixture = (window as any).__test;
      const transition = fixture.repo.transitionLocation.bind(fixture.repo);
      fixture.repo.transitionLocation = async (request: unknown) => {
        await new Promise<void>(
          (resolve) => (fixture.finishNavigation = resolve),
        );
        return transition(request);
      };
    });
    await search(page).fill('in project');
    await card(page, 'Needle in project').click();
    await page.keyboard.press('Enter');
    await expect
      .poll(() =>
        page.evaluate(() => !!(window as any).__test.finishNavigation),
      )
      .toBe(true);
    if (newerQuery) await search(page).fill(newerQuery);
    else {
      await search(page).press('Escape');
      await expect(card(page, 'Needle in project')).toHaveCount(0);
    }
    await page.evaluate(() => (window as any).__test.finishNavigation());
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'Root / Project',
    );
    await expect(search(page)).toHaveValue(newerQuery);
    await expect(card(page, 'Unmatched sibling')).toBeVisible();
    if (newerQuery) await expect(search(page)).toBeFocused();
    else {
      await expect(stream(page)).toBeFocused();
      await expect(card(page, 'Needle in project')).not.toHaveClass(/selected/);
    }
  });
}

test('a result removed during navigation leaves the departure tree open', async ({
  page,
}) => {
  await seed(page);
  await card(page, 'Needle at root').click();
  await page.keyboard.press('ArrowRight');
  const heading = page.getByRole('heading', { level: 1 });
  await expect(heading).toHaveText('Root / Needle at root');
  await page.evaluate(() => {
    const { repo } = (window as any).__test;
    const transition = repo.transitionLocation.bind(repo);
    repo.transitionLocation = async (request: unknown) => {
      await repo.deleteItem('10000000-0000-4000-8000-000000000003');
      return transition(request);
    };
  });
  await search(page).fill('in project');
  await card(page, 'Needle in project').click();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('button', { name: 'Retry action', exact: true }),
  ).toBeVisible();
  await expect(heading).toHaveText('Root / Needle at root');
  await expect(search(page)).toHaveValue('in project');
  await expect(
    page.getByRole('button', { name: 'Open tree Needle at root', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
});

test('the count covers every match while keyboard navigation stops at the fiftieth shown', async ({
  page,
}) => {
  await seed(page);
  await page.evaluate(async () => {
    const { repo, controller } = (window as any).__test;
    const base = repo.snapshot.items[0];
    const rows = Array.from({ length: 54 }, (_, i) => ({
      ...base,
      id: `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      kind: 'note',
      parentId: null,
      position: i,
      createdAt: 1,
      updatedAt: i + 1,
      markdown: `Decision **notes** ${i}`,
    }));
    repo.snapshot.items = rows;
    await controller.refreshFromRepository();
  });
  await search(page).fill('**notes** decisin');
  const results = stream(page).getByRole('article');
  await expect(page.locator('.stream-header').getByRole('status')).toHaveText(
    '54 results found · 50 shown',
  );
  await expect(results).toHaveCount(50);
  await expect(results.first()).toContainText('Decision notes 53');
  await expect(results.last()).toContainText('Decision notes 4');
  await search(page).press('Tab');
  for (let i = 0; i < 50; i++) await page.keyboard.press('ArrowDown');
  await expect(results.last()).toHaveClass(/selected/);
  await page.keyboard.press('Enter');
  await expect(search(page)).toHaveValue('');
  await expect(
    stream(page).locator(
      '[data-entry-id="20000000-0000-4000-8000-000000000004"]',
    ),
  ).toHaveClass(/selected/);
});
