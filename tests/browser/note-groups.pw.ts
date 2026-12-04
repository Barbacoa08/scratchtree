import { expect, test } from '@playwright/test';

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
  await dialog.getByRole('button', { name: 'Create “Release week”' }).click();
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
    await dialog.getByRole('button', { name: `Create “${name}”` }).click();
  }
  await note.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Add to group/ }).click();
  await page
    .getByRole('dialog', { name: 'Add to group' })
    .getByRole('button', { name: 'Release', exact: true })
    .click();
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
  await rail.getByRole('button', { name: 'Undo' }).press('Enter');
  await expect(
    rail.getByRole('button', { name: 'Release', exact: true }),
  ).toBeFocused();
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
  await notes
    .nth(1)
    .click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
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
  await dialog.getByRole('button', { name: 'Create “To delete”' }).click();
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
