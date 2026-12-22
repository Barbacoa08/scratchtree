import { test, expect, type Page } from '@playwright/test';

test.describe('selected note metadata', () => {
  test.use({ locale: 'en-GB', timezoneId: 'America/Chicago' });
  test('shows a named zone and saved color without displacing the shortcuts', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/?fixture');
    const rail = page.getByRole('complementary', { name: 'Note details' });
    await page
      .getByRole('button', { name: 'Hide Details', exact: true })
      .waitFor();
    await expect(rail).toBeVisible();
    await page.evaluate(async () => {
      const fixture = (window as any).__test;
      fixture.seed({
        items: [
          {
            id: '00000000-0000-4000-8000-000000000001',
            markdown: 'Synthetic note',
            createdAt: Date.parse('2026-01-12T20:03:23Z'),
            updatedAt: Date.parse('2026-01-12T20:03:23Z'),
            color: 'blue',
          },
        ],
        drafts: [],
        undoDeleteIds: [],
      });
      await fixture.controller.start();
    });
    const shortcuts = rail.locator('.shortcut-list');
    const before = await shortcuts.boundingBox();
    await expect(rail.getByText('1 note', { exact: true })).toBeVisible();
    await expect(
      rail.getByRole('button', { name: /Assign color/ }),
    ).toHaveCount(0);
    const card = page.getByRole('article', { name: 'Saved note' });
    await card.click();
    const created = rail.locator('time');
    await expect(created).toHaveText(/January 12th 2026\s*14:03:23 US Central/);
    await expect(created).toHaveAttribute(
      'datetime',
      '2026-01-12T20:03:23.000Z',
    );
    expect(await shortcuts.boundingBox()).toEqual(before);

    const assign = rail.getByRole('button', { name: 'Blue Assign color' });
    await expect(assign).toBeVisible();
    await assign.press('Enter');
    const palette = page.getByRole('dialog', { name: 'Assign color' });
    await expect(palette.getByRole('button', { name: 'Blue' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await palette.getByRole('button', { name: 'Red' }).click();
    await expect(palette).toHaveCount(0);
    await expect(
      rail.getByRole('button', { name: 'Red Assign color' }),
    ).toBeVisible();
    expect(await shortcuts.boundingBox()).toEqual(before);
    const savedColor = await page.evaluate(
      () => (window as any).__test.repo.snapshot.items[0].color,
    );
    expect(savedColor).toBe('red');
    const stream = page.getByRole('region', { name: 'Note stream' });
    await stream.click({
      position: { x: 10, y: (await stream.boundingBox())!.height - 12 },
    });
    await expect(
      rail.getByText('Select a note to see its details.'),
    ).toBeVisible();
    await expect(
      rail.getByRole('button', { name: /Assign color/ }),
    ).toHaveCount(0);
    expect(await shortcuts.boundingBox()).toEqual(before);
  });
});

test('routine syncing and detached recovery stay out of collapsed Details', async ({
  page,
}) => {
  await page.setViewportSize({ width: 850, height: 700 });
  await page.goto('/?fixture&authFixture');
  await expect(
    page.getByRole('button', { name: 'Show Details', exact: true }),
  ).toBeVisible();
  for (const state of ['local-only', 'syncing', 'up-to-date']) {
    await page.evaluate((state) => {
      (window as any).authUiFixture.setSync({
        state,
        detail: 'Retrieving your synced notes.',
        recoveries: 2,
      });
    }, state);
    await expect(page.locator('.workspace-feedback.compact')).toHaveClass(
      /sr-only/,
    );
  }
});

test('recovery options stay folded until requested and can be dismissed', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/?fixture&authFixture');
  await expect(
    page.getByRole('button', { name: 'Hide Details', exact: true }),
  ).toBeVisible();
  await page.evaluate(() => {
    (window as any).authUiFixture.setSync({
      state: 'up-to-date',
      lastConfirmed: 1700000000000,
      recoveries: 2,
      detail: 'Alternative input is retained in recovery.',
    });
  });
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.fill('A note stays selected while viewing sync details');
  await composer.press('Enter');
  await page.getByRole('article', { name: 'Saved note' }).click();

  const status = page.getByRole('region', { name: 'Editor status' });
  await expect(status.getByText('Up to date', { exact: true })).toBeVisible();
  const exportRecovery = status.getByRole('button', {
    name: 'Export recovery',
  });
  const options = status.getByRole('button', { name: 'Recovery options' });
  await expect(exportRecovery).toBeHidden();
  await expect(options).toBeHidden();
  await expect(status.getByText(/Last confirmed/)).toBeHidden();
  const disclosure = status.getByText('Sync details', { exact: true });
  await disclosure.press('Enter');
  await expect(status.getByText(/Last confirmed/)).toBeVisible();
  await expect(disclosure).toBeFocused();
  await expect(exportRecovery).toBeHidden();
  await options.click();
  await expect(exportRecovery).toBeVisible();
  await exportRecovery.click();
  await expect(
    status.getByText('Recovery exported.', { exact: true }),
  ).toBeVisible();
  await status.getByRole('button', { name: 'Dismiss recovery' }).click();
  await expect(exportRecovery).toBeHidden();
  await expect(options).toBeFocused();
  await disclosure.press('Space');
  await expect(status.getByText(/Last confirmed/)).toBeHidden();
  await expect(disclosure).toBeFocused();
  await expect(page.getByRole('article', { name: 'Saved note' })).toHaveCount(
    1,
  );
  await expect(
    page
      .getByRole('complementary', { name: 'Note details' })
      .getByText('Created', { exact: true }),
  ).toBeVisible();
});

test('routine editor activity only appears in Sync details and keeps its geometry stable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/?fixture&authFixture');
  await page
    .getByRole('button', { name: 'Hide Details', exact: true })
    .waitFor();
  await page.evaluate(() => {
    (window as any).authUiFixture.setSync({
      state: 'up-to-date',
      lastConfirmed: 1700000000000,
    });
  });
  const status = page.getByRole('region', { name: 'Editor status' });
  const disclosure = status.getByText('Sync details', { exact: true });
  await disclosure.waitFor();
  const report = (message: string) =>
    page.evaluate(
      (text) => (window as any).__test.controller.feedback(text),
      message,
    );
  const collapsed = await disclosure.boundingBox();
  await report('Permanently deleted');
  await expect(
    status.getByText('Permanently deleted', { exact: true }),
  ).toBeHidden();
  expect(await disclosure.boundingBox()).toEqual(collapsed);
  await disclosure.click();
  await expect(
    status.getByText('Permanently deleted', { exact: true }),
  ).toBeVisible();
  const expanded = await status.boundingBox();
  const summary = await disclosure.boundingBox();
  await report('Moved notes to a tree with a long title '.repeat(35));
  await expect(status.getByText(/Moved notes to a tree/)).toBeVisible();
  expect(await status.boundingBox()).toEqual(expanded);
  expect(await disclosure.boundingBox()).toEqual(summary);
  const activity = status.locator('.sync-detail-activity');
  await activity.focus();
  // WebKit can release a zero-duration keypress before scrolling starts.
  await activity.press('ArrowDown', { delay: 80 });
  await expect
    .poll(() => activity.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
});

test('an open recovery view retains keyboard focus as Details resizes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.goto('/?fixture&authFixture');
  await page
    .getByRole('button', { name: 'Hide Details', exact: true })
    .waitFor();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      state: 'needs-sync',
      recoveries: 1,
    }),
  );
  await page.getByRole('button', { name: 'Show open tabs' }).click();
  await page.getByText('Sync details', { exact: true }).click();
  await page.getByRole('button', { name: 'Recovery options' }).click();
  const exportRecovery = page.getByRole('button', { name: 'Export recovery' });
  await exportRecovery.focus();
  await page.setViewportSize({ width: 850, height: 700 });
  await expect(
    page.getByRole('button', { name: 'Show Details', exact: true }),
  ).toBeVisible();
  await expect(exportRecovery).toBeFocused();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({ recoveries: 0 }),
  );
  await expect(
    page.getByText('Sync needs attention', { exact: true }),
  ).toBeFocused();
});

test('closing raw recovery returns focus to Details once the compact panel clears', async ({
  page,
}) => {
  await page.setViewportSize({ width: 850, height: 700 });
  await page.goto('/?fixture&authFixture');
  const details = page.getByRole('button', {
    name: 'Show Details',
    exact: true,
  });
  await details.waitFor();
  await page.evaluate(() => {
    (window as any).authUiFixture.setSync({
      state: 'needs-sync',
      overflow: { items: 1 },
    });
  });
  await page
    .getByRole('button', { name: 'Review raw notes', exact: true })
    .press('Enter');
  const recovery = page.getByRole('dialog', { name: 'Recover merged notes' });
  await expect(recovery).toBeVisible();
  await page.evaluate(() => {
    (window as any).authUiFixture.setSync({
      state: 'up-to-date',
      overflow: undefined,
    });
  });
  await recovery
    .getByRole('button', { name: 'Close', exact: true })
    .press('Enter');
  await expect(recovery).toHaveCount(0);
  await expect(page.locator('.workspace-feedback.compact')).toHaveClass(
    /sr-only/,
  );
  await expect(details).toBeFocused();
});

test('Retry sync keeps keyboard focus in the open Status section', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/?fixture&authFixture');
  await page
    .getByRole('button', { name: 'Hide Details', exact: true })
    .waitFor();
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.fill('Keep this note selected');
  await composer.press('Enter');
  const note = page.getByRole('article', { name: 'Saved note' });
  await note.click();
  await page.evaluate(() => {
    (window as any).authUiFixture.setSync({ state: 'needs-sync' });
  });
  await page
    .getByRole('button', { name: 'Retry sync', exact: true })
    .press('Enter');
  const syncing = page.getByText('Syncing', { exact: true });
  await expect(syncing).toBeFocused();
  await syncing.press('Enter');
  await expect(syncing).toBeFocused();
  await expect(note).toBeVisible();
});

async function openCreatedNote(page: Page) {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/?fixture');
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.fill('A note with a real UTC instant');
  await composer.press('Enter');
  const note = page.getByRole('article', { name: 'Saved note' });
  await note.click();
  const created = page
    .getByRole('complementary', { name: 'Note details' })
    .locator('time');
  return { note, created };
}

test.describe('Created in UTC', () => {
  test.use({ locale: 'en-NZ', timezoneId: 'UTC' });

  test('shows UTC by name', async ({ page }) => {
    const { created } = await openCreatedNote(page);
    await expect(created).toHaveText(/\d{2}:\d{2}:\d{2} UTC$/);
  });
});

test('Created picks up a changed viewer zone on reselection', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'Changing the viewer zone in a live context uses CDP.',
  );
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setTimezoneOverride', {
    timezoneId: 'America/Chicago',
  });
  const { note, created } = await openCreatedNote(page);
  await expect(created).toHaveText(/\d{2}:\d{2}:\d{2} US Central$/);
  await session.send('Emulation.setTimezoneOverride', { timezoneId: '' });
  await session.send('Emulation.setTimezoneOverride', {
    timezoneId: 'Asia/Kathmandu',
  });
  const stream = page.getByRole('region', { name: 'Note stream' });
  await stream.click({
    position: { x: 10, y: (await stream.boundingBox())!.height - 12 },
  });
  await expect(created).toHaveCount(0);
  await note.click();
  await expect(created).toHaveText(
    /\d{2}:\d{2}:\d{2} (?:Nepal Time|Kat[h]?mandu)$/,
  );
});
