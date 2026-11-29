import { expect, test } from '@playwright/test';

test('search ranks saved content and only the acknowledged group move promotes the destination', async ({
  page,
}) => {
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  const ids = await page.evaluate(async () => {
    const t = (window as any).__test;
    const ids = Array.from({ length: 7 }, () => crypto.randomUUID());
    t.seed({
      items: [
        'Source one',
        'Source two',
        'Quick Notes',
        'Quik Notes',
        'Meeting recap\nQuick Notes',
        'Receipts',
        'Quick Notes Archive',
      ].map((markdown, i) => ({
        id: ids[i],
        kind: i === 2 ? 'tree' : 'note',
        parentId: i === 5 ? ids[2] : null,
        markdown,
      })),
      drafts: [],
      undoDeleteIds: [],
    });
    await t.controller.start();
    return ids;
  });
  await page.locator('[data-entry-id="' + ids[0] + '"]').click();
  await page
    .locator('[data-entry-id="' + ids[1] + '"]')
    .click({ modifiers: ['Meta'] });
  await page.keyboard.press('m');
  const dialog = page.getByRole('dialog', { name: 'Move notes' });
  const search = dialog.getByRole('searchbox');
  await search.fill('Quick Notes');
  await expect(dialog.getByRole('listbox')).toHaveAttribute(
    'aria-busy',
    'false',
  );
  const first = await dialog
    .getByRole('option')
    .evaluateAll((rows) => rows.map((x) => x.getAttribute('data-destination')));
  expect(first[0]).toEqual(ids[2]);
  expect(first).not.toContain(ids[5]);
  expect(first).toEqual(expect.arrayContaining([ids[3], ids[4]]));
  expect(first.indexOf(ids[3])).toBeLessThan(first.indexOf(ids[4]));
  // An Enter in the input event turn must never submit the previous result.
  await search.evaluate((node) => {
    (node as HTMLInputElement).value = 'quik notes';
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('listbox')).toHaveAttribute(
    'aria-busy',
    'false',
  );
  await expect(
    dialog.locator('[data-destination="' + ids[4] + '"]'),
  ).toHaveCount(0);
  await search.press('Escape');
  const kind = () =>
    page.evaluate(
      (id) =>
        (window as any).__test.repo.snapshot.items.find((x: any) => x.id === id)
          .kind,
      ids[3],
    );
  expect(await kind()).toBe('note');
  await page.keyboard.press('m');
  await search.fill('Quik Notes');
  await expect(dialog.getByRole('listbox')).toHaveAttribute(
    'aria-busy',
    'false',
  );
  await search.press('Enter');
  await expect(dialog).toHaveCount(0);
  expect(await kind()).toBe('tree');
  const children = () =>
    page.evaluate(
      (id) =>
        (window as any).__test.repo.snapshot.items
          .filter((x: any) => x.parentId === id)
          .sort((a: any, b: any) => a.position - b.position)
          .map((x: any) => x.id),
      ids[3],
    );
  expect(await children()).toEqual(ids.slice(0, 2));
  expect(
    await page.evaluate(() => (window as any).__test.controller.undoRemove()),
  ).toBe(true);
  expect(await children()).toEqual([]);
});

test('Home and End reach both ends of a long destination list while retaining a bounded first render', async ({
  page,
}) => {
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  const source = await page.evaluate(async () => {
    const t = (window as any).__test;
    const items = Array.from({ length: 202 }, (_, i) => ({
      id: crypto.randomUUID(),
      markdown: i ? 'Travel ' + i : 'Move this',
      parentId: null,
      kind: 'note',
    }));
    t.seed({ items, drafts: [], undoDeleteIds: [] });
    await t.controller.start();
    return items[0].id;
  });
  await page.locator('[data-entry-id="' + source + '"]').click();
  await page.keyboard.press('m');
  const dialog = page.getByRole('dialog', { name: 'Move notes' });
  const search = dialog.getByRole('searchbox');
  const list = dialog.getByRole('listbox');
  await search.fill('travel');
  await expect(list.getByRole('option').first()).toHaveAttribute(
    'aria-setsize',
    '201',
  );
  for (
    let i = 0;
    i < 6 && !(await list.locator('[aria-posinset="201"]').count());
    i++
  ) {
    const tail = await list
      .getByRole('option')
      .last()
      .getAttribute('aria-posinset');
    await list.evaluate((node) => (node.scrollTop = node.scrollHeight));
    await expect(list.getByRole('option').last()).not.toHaveAttribute(
      'aria-posinset',
      tail!,
    );
    expect(await list.getByRole('option').count()).toBeLessThanOrEqual(81);
    await expect(list.getByRole('option', { selected: true })).toHaveAttribute(
      'aria-posinset',
      '1',
    );
  }
  await expect(list.getByRole('option').last()).toHaveAttribute(
    'aria-posinset',
    '201',
  );
  await search.press('ArrowDown');
  await list.press('End');
  await expect(list.getByRole('option', { selected: true })).toHaveAttribute(
    'aria-posinset',
    '201',
  );
  expect(await list.getByRole('option').count()).toBeLessThan(100);
  await list.press('ArrowUp');
  await expect(list.getByRole('option', { selected: true })).toHaveAttribute(
    'aria-posinset',
    '200',
  );
  await list.press('Home');
  await expect(list.getByRole('option', { selected: true })).toHaveAttribute(
    'aria-posinset',
    '1',
  );
  await list.press('ArrowUp');
  await expect(search).toBeFocused();
});

test('a short window retains a scrollable list and reachable actions', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 256 });
  await page.goto('/?fixture');
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  for (const label of ['Source', 'Travel']) {
    await composer.fill(label);
    await page.getByRole('button', { name: 'Save note' }).click();
  }
  await page.getByText('Source', { exact: true }).first().click();
  await page.keyboard.press('m');
  const dialog = page.getByRole('dialog', { name: 'Move notes' });
  const list = dialog.getByRole('listbox');
  expect(
    await list.evaluate((node) => node.clientHeight),
  ).toBeGreaterThanOrEqual(40);
  await dialog.getByRole('searchbox').fill('travel');
  await list.getByRole('option', { name: 'Travel, Root' }).click();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test('a failed search worker still permits browsing and moving to a captured destination', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.Worker = class extends Worker {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        if (String(args[0]).includes('minisearch'))
          throw new Error('Search worker unavailable');
        super(...args);
      }
    };
  });
  await page.goto('/?fixture');
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  for (const label of ['Source', 'Travel']) {
    await composer.fill(label);
    await page.getByRole('button', { name: 'Save note' }).click();
  }
  await page.getByText('Source', { exact: true }).first().click();
  await page.keyboard.press('m');
  const dialog = page.getByRole('dialog', { name: 'Move notes' });
  const search = dialog.getByRole('searchbox');
  await search.fill('travel');
  await expect(dialog.getByRole('alert')).toContainText(
    'Destination search failed',
  );
  await search.fill('');
  await dialog.getByRole('option', { name: 'Travel, Root' }).click();
  await dialog.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole('region', { name: 'Move confirmation' }),
  ).toContainText('Travel');
});

test('clearing a pending search immediately restores browsable results', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message: unknown, ...args: any[]) {
      if ((message as { type?: string }).type === 'search') {
        document.documentElement.dataset.heldMoveQuery = 'true';
        return;
      }
      Reflect.apply(post, this, [message, ...args]);
    };
  });
  await page.goto('/?fixture');
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.fill('Test source');
  await page.getByRole('button', { name: 'Save note' }).click();
  await page.getByText('Test source', { exact: true }).click();
  await page.keyboard.press('m');
  const dialog = page.getByRole('dialog', { name: 'Move notes' });
  const search = dialog.getByRole('searchbox');
  await search.fill('pending');
  await expect(dialog.getByRole('listbox')).toHaveAttribute(
    'aria-busy',
    'true',
  );
  await expect(page.locator('html')).toHaveAttribute(
    'data-held-move-query',
    'true',
  );
  await search.fill('');
  await expect(
    dialog.getByRole('option', { name: 'Root', exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Move', exact: true }),
  ).toBeEnabled();
});

test('the destination list meets the input and short result rows span its inner width', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  for (const text of ['Move source', 'Travel plans', 'Travel work']) {
    await composer.fill(text);
    await page.getByRole('button', { name: 'Save note' }).click();
  }
  await page.getByText('Move source', { exact: true }).click();
  await page.keyboard.press('m');
  const dialog = page.getByRole('dialog', { name: 'Move notes' });
  await dialog.getByRole('searchbox').fill('travel');
  await expect(dialog.getByRole('option')).toHaveCount(2);
  const gaps = await dialog.evaluate((node) => {
    const input = node.querySelector('input')!.getBoundingClientRect();
    const list = node.querySelector<HTMLElement>('[role=listbox]')!;
    const box = list.getBoundingClientRect();
    const row = list.querySelector('[role=option]')!.getBoundingClientRect();
    return {
      seam: box.top - input.bottom,
      rightEdge: box.right - input.right,
      rowInset:
        box.right -
        row.right -
        parseFloat(getComputedStyle(list).borderRightWidth),
    };
  });
  for (const gap of Object.values(gaps))
    expect(Math.abs(gap)).toBeLessThanOrEqual(1);
});
