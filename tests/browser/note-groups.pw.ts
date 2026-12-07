import { expect, test, type Locator } from '@playwright/test';

test('Favorites stays available and named groups can be created', async ({
  page,
}) => {
  await page.goto('/?fixture');
  await page.getByRole('button', { name: 'Show open tabs' }).click();
  const rail = page.getByRole('complementary', {
    name: 'Favorites and groups',
  });
  await expect(rail.getByRole('button', { name: 'Favorites' })).toBeVisible();
  await rail.getByRole('button', { name: 'New group…' }).click();
  const dialog = page.getByRole('dialog', { name: 'New group' });
  await dialog
    .getByRole('textbox', { name: 'Group name' })
    .fill('Release week');
  await dialog.getByRole('textbox', { name: 'Group name' }).press('Enter');
  await expect(
    rail.getByRole('button', { name: 'Release week', exact: true }),
  ).toBeVisible();
});

test('groups retain notes, expose membership actions, and undo deletion at 800px', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 700 });
  await page.goto('/?fixture');
  const capture = page.getByRole('textbox', { name: 'New note Markdown' });
  await capture.fill('Synthetic release note');
  await capture.press('Enter');
  const note = page.getByRole('article', { name: 'Saved note' });
  await note.click();
  await page.keyboard.press('f');
  await expect(page.locator('#group-status')).toHaveText(
    'Added 1 note to Favorites.',
  );
  await page.getByRole('button', { name: 'Show open tabs' }).click();
  const rail = page.getByRole('complementary', {
    name: 'Favorites and groups',
  });
  await expect(
    rail.getByRole('button', {
      name: 'Remove Synthetic release note from Favorites',
    }),
  ).toBeVisible();
  for (const name of ['Release', 'Review']) {
    await rail.getByRole('button', { name: /New group/ }).click();
    const dialog = page.getByRole('dialog', { name: 'New group' });
    await dialog.getByRole('textbox', { name: 'Group name' }).fill(name);
    await dialog.getByRole('textbox', { name: 'Group name' }).press('Enter');
  }
  await note.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Add to group/ }).click();
  const add = page.getByRole('dialog', { name: 'Add to group' });
  await add.getByRole('option', { name: 'Release', exact: true }).click();
  await add.getByRole('button', { name: 'Add to group' }).click();
  await expect(
    rail.getByRole('button', {
      name: 'Remove Synthetic release note from Release',
    }),
  ).toBeVisible();
  await rail.getByRole('button', { name: 'Move Review up' }).click();
  await expect(
    rail.getByRole('button', { name: 'Review', exact: true }),
  ).toBeFocused();
  await rail.getByRole('button', { name: 'Delete group Release' }).click();
  await expect(
    rail.getByRole('button', { name: 'Release', exact: true }),
  ).toHaveCount(0);
  await expect(rail.getByRole('button', { name: 'Undo' })).toHaveCount(0);
  await expect(rail).not.toContainText('Group deleted');
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(
    rail.getByRole('button', { name: 'Release', exact: true }),
  ).toBeVisible();
  await expect(
    rail.getByRole('button', {
      name: 'Remove Synthetic release note from Release',
    }),
  ).toBeVisible();
  await expect(note).toBeVisible();
  const details = page.getByRole('complementary', { name: 'Note details' });
  if (!(await details.isVisible()))
    await page.getByRole('button', { name: 'Show Details' }).click();
  expect((await rail.boundingBox())!.width).toBe(240);
  expect((await details.boundingBox())!.width).toBe(240);
});

test('multi-selection context targets selected notes and sections collapse independently', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const capture = page.getByRole('textbox', { name: 'New note Markdown' });
  for (const name of ['First synthetic', 'Second synthetic']) {
    await capture.fill(name);
    await capture.press('Enter');
  }
  const notes = page.getByRole('article', { name: 'Saved note' });
  await notes.nth(0).click();
  // Ordinary web uses the shell's Command modifier, even on Linux.
  await notes.nth(1).click({ modifiers: ['Meta'] });
  await notes.nth(1).click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Actions for 2 notes' });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: /Add to Favorites/ }).click();
  await page.getByRole('button', { name: 'Show open tabs' }).click();
  const rail = page.getByRole('complementary', {
    name: 'Favorites and groups',
  });
  const favorites = rail.getByRole('button', {
    name: 'Favorites',
    exact: true,
  });
  await expect(
    rail.getByRole('button', { name: /Remove First synthetic from Favorites/ }),
  ).toBeVisible();
  await expect(
    rail.getByRole('button', {
      name: /Remove Second synthetic from Favorites/,
    }),
  ).toBeVisible();
  await favorites.click();
  await expect(favorites).toHaveAttribute('aria-expanded', 'false');
  await expect(
    rail.getByRole('button', { name: /Remove First synthetic from Favorites/ }),
  ).toHaveCount(0);
  await page.reload();
  const showRail = page.getByRole('button', { name: 'Show open tabs' });
  if (await showRail.isVisible()) await showRail.click();
  await expect(favorites).toHaveAttribute('aria-expanded', 'false');
  await favorites.click();
  await expect(favorites).toHaveAttribute('aria-expanded', 'true');
});

test('keyboard context menu closes with Escape and returns focus to the stream', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const capture = page.getByRole('textbox', { name: 'New note Markdown' });
  await capture.fill('Keyboard target');
  await capture.press('Enter');
  await page.getByRole('article', { name: 'Saved note' }).click();
  const stream = page.getByRole('region', { name: 'Note stream' });
  await expect(stream).toBeFocused();
  await page.keyboard.press('Shift+F10');
  const menu = page.getByRole('menu', { name: 'Note actions' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(
    menu.getByRole('menuitem', { name: /Add to group/ }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(stream).toBeFocused();
});

for (const width of [500, 800, 1280]) {
  test(`the first note has equal top and side insets at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/?fixture');
    const capture = page.getByRole('textbox', { name: 'New note Markdown' });
    await capture.fill('A synthetic note');
    await capture.press('Enter');
    const editor = (await page
      .getByRole('region', { name: 'Notes editor' })
      .boundingBox())!;
    const note = (await page
      .getByRole('article', { name: 'Saved note' })
      .boundingBox())!;
    expect(Math.abs(note.y - editor.y - (note.x - editor.x))).toBeLessThan(1);
    expect(
      Math.abs(
        note.y - editor.y - (editor.x + editor.width - note.x - note.width),
      ),
    ).toBeLessThan(1);
  });
}

test('both panels remain reachable at a 500px window width', async ({
  page,
}) => {
  await page.setViewportSize({ width: 500, height: 700 });
  await page.goto('/?fixture');
  await page.getByRole('button', { name: 'Show open tabs' }).click();
  const detailsToggle = page.getByRole('button', { name: 'Show Details' });
  if (await detailsToggle.isVisible()) await detailsToggle.click();
  const rail = page.getByRole('complementary', {
    name: 'Favorites and groups',
  });
  const details = page.getByRole('complementary', { name: 'Note details' });
  await rail
    .getByRole('button', { name: 'Favorites', exact: true })
    .scrollIntoViewIfNeeded();
  await expect(
    rail.getByRole('button', { name: 'Favorites', exact: true }),
  ).toBeInViewport();
  await details
    .getByRole('heading', { name: 'Details and shortcuts' })
    .scrollIntoViewIfNeeded();
  await expect(
    details.getByRole('heading', { name: 'Details and shortcuts' }),
  ).toBeInViewport();
  await page.getByRole('button', { name: 'Hide Details' }).click();
  await page.getByRole('button', { name: 'Hide open tabs' }).click();
  await expect(rail).toHaveCount(0);
  await expect(details).toBeHidden();
});

test('removing a membership and deleting its group restore keyboard focus', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const capture = page.getByRole('textbox', { name: 'New note Markdown' });
  await capture.fill('Focus target');
  await capture.press('Enter');
  await page.getByRole('article', { name: 'Saved note' }).click();
  await page.keyboard.press('f');
  await page.getByRole('button', { name: 'Show open tabs' }).click();
  const rail = page.getByRole('complementary', {
    name: 'Favorites and groups',
  });
  const remove = rail.getByRole('button', {
    name: 'Remove Focus target from Favorites',
  });
  await remove.focus();
  await page.keyboard.press('Enter');
  await expect(
    rail.getByRole('button', { name: 'Favorites', exact: true }),
  ).toBeFocused();
  await rail.getByRole('button', { name: /New group/ }).click();
  const dialog = page.getByRole('dialog', { name: 'New group' });
  await dialog.getByRole('textbox', { name: 'Group name' }).fill('To delete');
  await dialog.getByRole('textbox', { name: 'Group name' }).press('Enter');
  const deleteGroup = rail.getByRole('button', {
    name: 'Delete group To delete',
  });
  await deleteGroup.focus();
  await page.keyboard.press('Enter');
  await expect(
    rail.getByRole('button', { name: 'Favorites', exact: true }),
  ).toBeFocused();
});

for (const key of ['Tab', 'Shift+Tab']) {
  test(`context menu ${key} continues from the note stream`, async ({
    page,
    browserName,
  }) => {
    await page.goto('/?fixture');
    const capture = page.getByRole('textbox', { name: 'New note Markdown' });
    await capture.fill('Keyboard traversal');
    await capture.press('Enter');
    await page.getByRole('article', { name: 'Saved note' }).click();
    const stream = page.getByRole('region', { name: 'Note stream' });
    await expect(stream).toBeFocused();
    await page.keyboard.press(key);
    await page.evaluate(() =>
      document.activeElement?.setAttribute('data-expected-focus', 'true'),
    );
    await stream.focus();
    await page.keyboard.press('Shift+F10');
    await expect(
      page.getByRole('menu', { name: 'Note actions' }),
    ).toBeVisible();
    await page.keyboard.press(key);
    await expect(page.getByRole('menu', { name: 'Note actions' })).toHaveCount(
      0,
    );
    if (browserName === 'webkit' && key === 'Shift+Tab') {
      await expect(page.getByRole('searchbox')).toBeFocused();
    } else {
      await expect(page.locator('[data-expected-focus="true"]')).toBeFocused();
    }
  });
}

test('rail navigation retries the captured leaf and follows its tree through Trash', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const capture = page.getByRole('textbox', { name: 'New note Markdown' });
  await capture.waitFor();
  await page.evaluate(async () => {
    const { seed, controller } = (window as any).__test;
    const tree = '10000000-0000-4000-8000-000000000001',
      leaf = '10000000-0000-4000-8000-000000000002',
      root = '10000000-0000-4000-8000-000000000003';
    seed({
      items: [
        { id: tree, kind: 'tree', markdown: 'Project' },
        { id: leaf, parentId: tree, markdown: 'Nested synthetic note' },
        { id: root, markdown: 'Root synthetic note' },
      ],
      drafts: [],
      undoDeleteIds: [],
      groups: [{ id: 'favorites', name: 'Favorites', itemIds: [leaf, tree] }],
    });
    await controller.start();
  });
  await page.getByRole('button', { name: 'Show open tabs' }).click();
  const rail = page.getByRole('complementary', {
    name: 'Favorites and groups',
  });
  const nested = rail.getByRole('button', {
    name: 'Nested synthetic note',
    exact: true,
  });
  const stream = page.getByRole('region', { name: 'Note stream' });
  await rail.getByRole('button', { name: 'Project', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Root / Project',
  );
  await page.getByRole('button', { name: 'Root', exact: true }).first().click();
  await nested.click();
  await expect(stream.locator('.note-card.selected')).toHaveText(
    /Nested synthetic note/,
  );
  await expect(stream).toBeFocused();
  await page.getByRole('button', { name: 'Root', exact: true }).first().click();
  await capture.fill('keep outgoing draft');
  await page.evaluate(() => {
    (window as any).__test.repo.fail = 'checkpoint';
  });
  await nested.click();
  await expect(page.getByRole('alert')).toContainText(/checkpoint failure/i);
  await expect(capture).toHaveText('keep outgoing draft');
  await page.evaluate(() => {
    (window as any).__test.repo.fail = null;
  });
  await page.getByRole('button', { name: 'Retry action', exact: true }).click();
  await expect(stream.locator('.note-card.selected')).toHaveText(
    /Nested synthetic note/,
  );
  await page.evaluate(async () => {
    const { repo, controller } = (window as any).__test;
    await repo.deleteItem('10000000-0000-4000-8000-000000000001');
    await controller.start();
  });
  await expect(nested).toHaveCount(0);
  await page.evaluate(async () => {
    const { repo, controller } = (window as any).__test;
    await repo.restoreItem('10000000-0000-4000-8000-000000000001');
    await controller.start();
  });
  await expect(nested).toBeVisible();
});

test('group headers use the tree sidebar chevron in both disclosure states', async ({
  page,
}) => {
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.evaluate(async () => {
    const { seed, controller } = (window as any).__test;
    const tree = crypto.randomUUID();
    seed({
      items: [
        { id: tree, kind: 'tree', markdown: 'Project' },
        {
          id: crypto.randomUUID(),
          kind: 'tree',
          parentId: tree,
          markdown: 'Drafts',
        },
      ],
      drafts: [],
      undoDeleteIds: [],
    });
    await controller.start();
  });
  await page.getByRole('button', { name: 'Show open tabs' }).click();
  const group = page.getByRole('button', { name: 'Favorites', exact: true });
  const tree = page.locator('.tree-expand').first();
  const icon = async (button: Locator) =>
    button.locator('svg').evaluate((node) => ({
      path: node.querySelector('path')?.getAttribute('d'),
      width: getComputedStyle(node).width,
      height: getComputedStyle(node).height,
      stroke: getComputedStyle(node).strokeWidth,
      rotation: getComputedStyle(node.parentElement!).transform,
    }));
  await expect(group.locator('svg')).toHaveCount(1);
  await group.click();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  expect(await icon(group)).toEqual(await icon(tree));
  await tree.click();
  await group.click();
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  expect(await icon(group)).toEqual(await icon(tree));
});

async function seedGroupNotes(page: import('@playwright/test').Page) {
  await page.goto('/?fixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.evaluate(async () => {
    const { seed, controller } = (window as any).__test;
    const ids = Array.from({ length: 4 }, () => crypto.randomUUID());
    seed({
      items: [
        { id: ids[0], markdown: 'Plan' },
        { id: ids[1], markdown: 'Review' },
      ],
      groups: [
        { id: 'favorites', name: 'Favorites', itemIds: ids.slice(0, 2) },
        { id: ids[2], name: 'Launch', itemIds: [] },
        { id: ids[3], name: 'Reference', itemIds: [ids[0]] },
      ],
      drafts: [],
      undoDeleteIds: [],
    });
    await controller.start();
  });
  await page.getByRole('button', { name: 'Show open tabs' }).click();
  return page.getByRole('complementary', { name: 'Favorites and groups' });
}

test('group membership drag reorders and moves entries without moving the notes', async ({
  page,
}) => {
  const rail = await seedGroupNotes(page);
  const planGrip = rail.getByRole('button', { name: 'Move Plan in Favorites' });
  const favorites = rail.getByRole('region', { name: 'Favorites' });
  const review = favorites.getByRole('button', { name: 'Review', exact: true });
  const order = (section: Locator) => section.locator('button.entry');
  await expect(order(favorites)).toHaveText(['Plan', 'Review']);
  await favorites.getByRole('button', { name: 'Plan', exact: true }).hover();
  await planGrip.dragTo(review, {
    steps: 12,
    targetPosition: { x: 12, y: 22 },
  });
  await expect(order(favorites)).toHaveText(['Review', 'Plan']);

  const launch = rail.getByRole('region', { name: 'Launch' });
  await launch.getByRole('button', { name: 'Launch', exact: true }).click();
  await favorites.getByRole('button', { name: 'Plan', exact: true }).hover();
  await planGrip.dragTo(
    launch.getByRole('button', { name: 'Launch', exact: true }),
    { steps: 12 },
  );
  await expect(order(favorites)).toHaveText(['Review']);
  await launch.getByRole('button', { name: 'Launch', exact: true }).click();
  await expect(order(launch)).toHaveText(['Plan']);

  const launchPlan = launch.getByRole('button', { name: 'Plan', exact: true });
  const movedGrip = launch.getByRole('button', { name: 'Move Plan in Launch' });
  const stream = page.getByRole('region', { name: 'Note stream' });
  await launchPlan.hover();
  await movedGrip.dragTo(
    stream.getByRole('article', { name: 'Saved note' }).first(),
    { steps: 12 },
  );
  await expect(order(launch)).toHaveText(['Plan']);
  await launchPlan.hover();
  await movedGrip.dragTo(
    rail.getByRole('button', { name: 'Reference', exact: true }),
    { steps: 12 },
  );
  await expect(order(launch)).toHaveText(['Plan']);
  await expect(stream.getByRole('article', { name: 'Saved note' })).toHaveText([
    /Plan/,
    /Review/,
  ]);

  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(order(favorites)).toHaveText(['Review', 'Plan']);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(order(favorites)).toHaveText(['Plan', 'Review']);
  await page.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(order(favorites)).toHaveText(['Review', 'Plan']);
});

test('Add to group stages enabled choices with Move dialog keys and fixed geometry', async ({
  page,
}) => {
  const rail = await seedGroupNotes(page);
  const note = page
    .getByRole('article', { name: 'Saved note' })
    .filter({ hasText: 'Plan' });
  await note.click();
  await page.keyboard.press('g');
  const dialog = page.getByRole('dialog', { name: 'Add to group' });
  const search = dialog.getByRole('searchbox', {
    name: 'Find or create a group',
  });
  const list = dialog.getByRole('listbox', { name: 'Groups' });
  const submit = dialog.getByRole('button', { name: 'Add to group' });
  await expect(search).toBeFocused();
  const bounds = () =>
    Promise.all([
      dialog.boundingBox(),
      search.boundingBox(),
      list.boundingBox(),
      submit.boundingBox(),
    ]);
  const geometry = await bounds();
  await expect(list.getByRole('option', { name: /Favorites/ })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await search.press('ArrowDown');
  await expect(list).toBeFocused();
  await expect(list.getByRole('option', { name: 'Launch' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await list.press('ArrowUp');
  await expect(search).toBeFocused();
  await search.fill('Favorites');
  await expect(submit).toBeDisabled();
  expect(await bounds()).toEqual(geometry);
  await search.fill('Next sprint');
  await search.press('Tab');
  await expect(list).toBeFocused();
  await list.press('Enter');
  await expect(
    rail.getByRole('button', { name: 'Remove Plan from Next sprint' }),
  ).toBeVisible();
  await expect(page.getByRole('region', { name: 'Note stream' })).toBeFocused();
});

test('the grip activates keyboard movement and restores focus to the moved member', async ({
  page,
}) => {
  const rail = await seedGroupNotes(page);
  const grip = rail.getByRole('button', { name: 'Move Plan in Favorites' });
  await grip.press('Enter');
  await expect(grip).toHaveAttribute('aria-pressed', 'true');
  await grip.press('ArrowRight');
  const moved = rail.getByRole('button', { name: 'Move Plan in Launch' });
  await expect(moved).toBeFocused();
  await expect(moved).toHaveAttribute('aria-pressed', 'false');
});

test('Add to group keeps its target through a failed write and Retry', async ({
  page,
}) => {
  const rail = await seedGroupNotes(page);
  await page
    .getByRole('article', { name: 'Saved note' })
    .filter({ hasText: 'Plan' })
    .click();
  await page.keyboard.press('g');
  const dialog = page.getByRole('dialog', { name: 'Add to group' });
  const search = dialog.getByRole('searchbox');
  await page.evaluate(() => {
    (window as any).__test.repo.fail = 'groups';
  });
  await search.press('Enter');
  await expect(dialog.getByRole('alert')).toContainText(
    'Synthetic local groups failure',
  );
  await expect(search).toBeDisabled();
  await expect(
    rail.getByRole('button', {
      name: 'Remove Plan from Launch',
      includeHidden: true,
    }),
  ).toHaveCount(0);
  await page.evaluate(() => {
    (window as any).__test.repo.fail = null;
  });
  await dialog.getByRole('button', { name: 'Retry add' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    rail.getByRole('button', { name: 'Remove Plan from Launch' }),
  ).toBeVisible();
});

test('Add to group does not submit a different row when the staged group disappears', async ({
  page,
}) => {
  const rail = await seedGroupNotes(page);
  await page
    .getByRole('article', { name: 'Saved note' })
    .filter({ hasText: 'Review' })
    .click();
  await page.keyboard.press('g');
  const dialog = page.getByRole('dialog', { name: 'Add to group' });
  const search = dialog.getByRole('searchbox');
  await expect(dialog.getByRole('option', { name: 'Launch' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.evaluate(async () => {
    const { controller } = (window as any).__test;
    const groups = controller.state.snapshot.groups;
    await controller.changeGroups({
      type: 'deleteGroup',
      group: groups[1],
      before: groups.map(({ id }: { id: string }) => id),
    });
  });
  await expect(dialog.getByRole('option', { name: 'Launch' })).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: 'Add to group' }),
  ).toBeDisabled();
  await search.press('Enter');
  await expect(dialog).toBeVisible();
  await search.press('Escape');
  await expect(
    rail.getByRole('button', { name: 'Remove Review from Reference' }),
  ).toHaveCount(0);
});
