import { expect, test } from '@playwright/test';

test('pending verification recovery explains cancellation and Escape returns to local writing', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 600 });
  await page.goto('/?fixture&authFixture');
  const trigger = page.getByRole('button', { name: 'Sign in / sign up' });
  await trigger.click();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'verifying',
      canCancel: false,
    }),
  );
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('status')).toBeFocused();
  expect((await dialog.boundingBox())!.y).toBe(32);
  expect((await dialog.boundingBox())!.height).toBeLessThanOrEqual(480);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      canCancel: true,
      pendingRecovery: true,
    }),
  );
  await expect(dialog.getByRole('status')).toContainText(
    'A late response will not sign you in after closing.',
  );
  await expect(
    dialog.getByRole('button', { name: 'Verify code', exact: true }),
  ).toBeDisabled();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
  expect(
    await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await page.screenshot({
    path: test.info().outputPath('pending-verification-recovery.png'),
  });
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.fill('Local writing after recovery');
  await expect(composer).toHaveText('Local writing after recovery');
});

test('pending adoption recovery keeps submitted action disabled and closes without claiming cancellation', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('button', { name: 'Sign in / sign up' }).click();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'syncing',
      authenticated: true,
      canCancel: true,
      pendingRecovery: true,
      join: { localNotes: 2, cloudNotes: 3 },
    }),
  );
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('status')).toContainText(
    'The submitted change may still finish.',
  );
  await expect(dialog.getByRole('status')).toBeFocused();
  await expect(
    dialog.getByRole('button', { name: 'Merge notes' }),
  ).toBeDisabled();
  await page.screenshot({
    path: test.info().outputPath('pending-adoption-recovery.png'),
  });
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
});

test('sign-in shows one field and names both steps', async ({ page }) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('button', { name: 'Sign in / sign up' }).click();
  const dialog = page.getByRole('dialog', { name: 'Sign in to sync' });
  await expect(dialog.getByLabel('Email address')).toBeFocused();
  await expect(dialog.locator('[aria-current=step]')).toContainText(
    'Enter email',
  );
  await expect(dialog.getByLabel('Email code')).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: 'Send code' }),
  ).toBeDisabled();
});

test('challenge retains input, locks cancellation while verifying, and returns focus', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  const trigger = page.getByRole('button', { name: 'Sign in / sign up' });
  await trigger.click();
  const dialog = page.getByRole('dialog');
  const email = dialog.getByLabel('Email address');
  const code = dialog.getByLabel('Email code');
  await email.fill('synthetic@example.test');
  await dialog.getByRole('button', { name: 'Send code' }).click();
  await expect(dialog.getByText('Preparing sign-in…')).toBeVisible();
  await expect(email).toHaveValue('synthetic@example.test');
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({ phase: 'code' }),
  );
  await expect(code).toBeFocused();
  await expect(email).toHaveCount(0);
  await expect(dialog.locator('[aria-current=step]')).toContainText(
    'Verify code',
  );
  await expect(dialog.getByText('synthetic@example.test')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
  await code.fill('123456');
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({ error: 'Wrong code' }),
  );
  await expect(dialog.getByRole('alert')).toHaveText('Wrong code');
  await expect(code).toHaveValue('123456');
  await dialog
    .getByRole('button', { name: 'Verify code', exact: true })
    .click();
  await expect(
    dialog.getByText('Finishing sign in. Please wait.'),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'syncing',
      authenticated: true,
      canCancel: true,
      error: 'Network unavailable',
    }),
  );
  await expect(
    dialog.getByText('Signed in. Initial sync is pending.'),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeFocused();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(trigger).toBeVisible();
});

test('sync status distinguishes unknown confirmation and exposes recovery', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await expect(page.getByText('Local only', { exact: true })).toBeVisible();
  await expect(page.getByText('No sync confirmed yet.')).toHaveCount(0);
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      state: 'needs-sync',
      detail: 'Offline',
      recoveries: 1,
      lastConfirmed: 1700000000000,
    }),
  );
  await expect(page.getByText('Offline', { exact: true })).toBeVisible();
  await expect(page.getByText(/Last confirmed/)).toBeHidden();
  await page.getByText('Sync details', { exact: true }).click();
  await expect(page.getByText(/Last confirmed/)).toBeVisible();
  await page.getByRole('button', { name: 'Recovery options' }).click();
  await page.getByRole('button', { name: 'Export recovery' }).click();
  await expect(page.getByText('Recovery exported.')).toBeVisible();
  await page.getByRole('button', { name: 'Retry sync' }).click();
  await expect(page.getByText('Syncing', { exact: true })).toBeVisible();
});

test('unknown email and cancellation keep the challenge editable', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  const trigger = page.getByRole('button', { name: 'Sign in / sign up' });
  await trigger.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Email address').fill('unknown@example.test');
  await dialog.getByRole('button', { name: 'Send code' }).click();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'email',
      error: 'That account does not exist. Sign-up is coming soon.',
    }),
  );
  await expect(dialog.getByRole('alert')).toContainText('does not exist');
  await expect(dialog.getByLabel('Email address')).toHaveValue(
    'unknown@example.test',
  );
  await expect(dialog.getByLabel('Email code')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

test('footer order, themes, focus trap, and screenshots', async ({ page }) => {
  await page.goto('/?fixture&authFixture');
  const nav = page.getByRole('complementary', { name: 'Editor navigation' });
  await expect(
    nav.getByRole('button', { name: 'Sign in / sign up' }),
  ).toBeVisible();
  const footerButtons = nav.locator(
    '.backup-actions button, .auth-footer button',
  );
  const names = [
    'Trash',
    'Export backup',
    'Restore backup',
    'Undo',
    'Redo',
    'Sign in / sign up',
  ];
  await expect(footerButtons).toHaveCount(names.length);
  for (const [index, name] of names.entries()) {
    await expect(footerButtons.nth(index)).toHaveAccessibleName(name);
  }
  await expect(nav.locator('.auth-footer').last()).toHaveCSS(
    'border-top-width',
    '1px',
  );
  await expect(nav.locator('.appearance-setting')).toHaveCSS(
    'border-top-width',
    '1px',
  );
  for (const theme of ['Light', 'Dark', 'System']) {
    await nav.getByRole('radio', { name: theme }).check();
    await page.getByRole('button', { name: 'Sign in / sign up' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('Email address')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.screenshot({
      path: `.projects/2026-11-14-dexie-cloud-implementation/auth-${theme.toLowerCase()}.png`,
    });
    await page.keyboard.press('Escape');
  }
});

test('collapsed details keeps sync recovery accessible', async ({ page }) => {
  await page.goto('/?fixture&authFixture');
  await expect(page.getByText('Local only', { exact: true })).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      state: 'needs-sync',
      detail: 'Offline',
      recoveries: 1,
    }),
  );
  await page.getByRole('button', { name: 'Hide Details' }).click();
  await expect(page.getByText('Offline', { exact: true })).toBeVisible();
  await page.getByText('Sync details', { exact: true }).click();
  await page.getByRole('button', { name: 'Recovery options' }).click();
  await expect(
    page.getByRole('button', { name: 'Export recovery' }),
  ).toBeVisible();
});

test('joining requires explicit confirmation and explains how notes merge', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('button', { name: 'Sign in / sign up' }).click();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'syncing',
      authenticated: true,
      join: { localNotes: 2, cloudNotes: 3 },
    }),
  );
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByText('This Mac has 2 notes. Synced notes: 3.'),
  ).toBeVisible();
  await expect(
    dialog.getByText(
      'Both sets of notes will sync to your account. If a note is in both sets, the most recently changed version is kept.',
    ),
  ).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Merge notes' }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Merge notes' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Note merge requested.');
});

test('retained email can be resubmitted and restart clears a prior challenge', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  const trigger = page.getByRole('button', { name: 'Sign in / sign up' });
  await trigger.click();
  let dialog = page.getByRole('dialog');
  await dialog.getByLabel('Email address').fill('retained@example.test');
  await dialog.getByRole('button', { name: 'Send code' }).click();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'email',
      error: 'Try again',
    }),
  );
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await trigger.click();
  dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Email address')).toHaveValue(
    'retained@example.test',
  );
  await expect(dialog.getByRole('button', { name: 'Send code' })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Send code' }).click();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({ phase: 'code' }),
  );
  await dialog.getByLabel('Email code').fill('123');
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({ error: 'Invalid code' }),
  );
  await expect(dialog.getByLabel('Email code')).toHaveValue('123');
  await dialog.getByRole('button', { name: 'Change email' }).click();
  await expect(dialog.getByLabel('Email address')).toBeFocused();
  await expect(dialog.locator('[aria-current=step]')).toContainText(
    'Enter email',
  );
  await dialog.getByRole('button', { name: 'Send code' }).click();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({ phase: 'code' }),
  );
  await expect(dialog.getByLabel('Email code')).toHaveValue('');
});

test('backdrop respects bounds and verification has a focus target', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  const trigger = page.getByRole('button', { name: 'Sign in / sign up' });
  await trigger.click();
  const dialog = page.getByRole('dialog');
  const box = (await dialog.boundingBox())!;
  await page.mouse.click(box.x + 3, box.y + 3);
  await expect(dialog).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'verifying',
      canCancel: false,
    }),
  );
  await expect(
    dialog.getByText('Finishing sign in. Please wait.'),
  ).toBeFocused();
  await page.mouse.click(1, 1);
  await expect(dialog).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({ phase: 'email', canCancel: true }),
  );
  await page.mouse.click(1, 1);
  await expect(dialog).toBeHidden();
});

test('unavailable explanation and compact needs-sync are discoverable', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByText('Local only', { exact: true }).waitFor();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({ configured: false }),
  );
  await expect(page.getByText('Sign in is not configured.')).toBeVisible();
  await expect(page.locator('#auth-unavailable')).not.toHaveClass('sr-only');
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      state: 'needs-sync',
      detail: null,
      recoveries: 0,
    }),
  );
  await page.getByRole('button', { name: 'Hide Details' }).click();
  await expect(
    page.getByText('Sync needs attention', { exact: true }),
  ).toBeVisible();
});

test('restore preview blocks auth until its decision settles', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  const trigger = page.getByRole('button', { name: 'Sign in / sign up' });
  await trigger.waitFor();
  await page.getByRole('button', { name: 'Export backup' }).click();
  await page.evaluate(() => {
    const t = (window as any).__test;
    t.repo.restoreText = t.repo.exported;
  });
  await page.getByRole('button', { name: 'Restore backup' }).click();
  await expect(
    page.getByRole('button', { name: 'Cancel restore' }),
  ).toBeVisible();
  await expect(trigger).toBeDisabled();
  await trigger.dispatchEvent('click');
  await expect(
    page.getByRole('dialog', { name: 'Sign in to sync' }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel restore' }).click();
  await expect(trigger).toBeEnabled();
});

test('overflow recovery is reachable with no ordinary recovery records and exact correction', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByText('Local only', { exact: true }).waitFor();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      state: 'needs-sync',
      detail: 'Merged library needs recovery.',
      recoveries: 0,
      overflow: { items: 1 },
    }),
  );
  await page.getByRole('button', { name: 'Hide Details' }).click();
  await expect(
    page.getByRole('button', { name: 'Export full raw library' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Review raw notes' }).click();
  const dialog = page.getByRole('dialog', { name: 'Recover merged notes' });
  await expect(dialog).toBeVisible();
  expect((await dialog.boundingBox())!.y).toBe(32);
  await expect(dialog).not.toContainText('00000000-0000');
  await expect(
    dialog.getByRole('button', { name: 'Permanently remove selected' }),
  ).toBeDisabled();
  await dialog
    .getByRole('checkbox', { name: 'Synthetic oversized note' })
    .check();
  await dialog
    .getByRole('button', { name: 'Permanently remove selected' })
    .click();
  await expect(dialog.getByText('No raw notes remain.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(
    page.getByText('Sync needs attention', { exact: true }),
  ).toBeFocused();
});

test('recovery file errors are caught and remain actionable', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/?fixture&authFixture');
  await page.getByText('Local only', { exact: true }).waitFor();
  await page.evaluate(() => {
    const f = (window as any).authUiFixture;
    f.setSync({ recoveries: 1 });
    f.failRecovery(true);
  });
  await page.getByText('Sync details', { exact: true }).click();
  await page.getByRole('button', { name: 'Recovery options' }).click();
  await page.getByRole('button', { name: 'Export recovery' }).click();
  await expect(page.locator('.sync-status [role="alert"]')).toHaveText(
    'Synthetic export failure',
  );
  await page.evaluate(() => (window as any).authUiFixture.failRecovery(false));
  await page.getByRole('button', { name: 'Export recovery' }).click();
  await expect(page.getByText('Recovery exported.')).toBeVisible();
  expect(errors).toEqual([]);
});

test('raw recovery selection never carries into a replacement epoch with reused IDs', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByText('Local only', { exact: true }).waitFor();
  await page.evaluate(() => {
    const f = (window as any).authUiFixture;
    f.setSync({ state: 'needs-sync', overflow: { items: 1 } });
    f.replaceDuringPurge();
  });
  await page.getByRole('button', { name: 'Review raw notes' }).click();
  const dialog = page.getByRole('dialog', { name: 'Recover merged notes' });
  await dialog
    .getByRole('checkbox', { name: 'Synthetic oversized note' })
    .check();
  await dialog
    .getByRole('button', { name: 'Permanently remove selected' })
    .click();
  await expect(
    dialog.getByRole('checkbox', { name: 'New epoch note' }),
  ).not.toBeChecked();
  await expect(
    dialog.getByRole('button', { name: 'Permanently remove selected' }),
  ).toBeDisabled();
});

test('recovery dialog traps keyboard commands and fits narrow light and dark views', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.goto('/?fixture&authFixture');
  await page.getByRole('button', { name: 'Sign in / sign up' }).waitFor();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      state: 'needs-sync',
      overflow: { items: 1 },
    }),
  );
  for (const theme of ['Light', 'Dark']) {
    await page.getByRole('radio', { name: theme, exact: true }).check();
    await page.getByRole('button', { name: 'Review raw notes' }).click();
    const dialog = page.getByRole('dialog', { name: 'Recover merged notes' });
    const checkbox = dialog.getByRole('checkbox');
    await checkbox.focus();
    await checkbox.press('Shift+Tab');
    await expect(
      dialog.getByRole('button', { name: 'Close', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(checkbox).toBeFocused();
    await page.keyboard.press('Meta+n');
    await expect(page.locator('.note-card')).toHaveCount(0);
    expect(
      await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    await page.screenshot({
      path: `.projects/2026-11-14-dexie-cloud-implementation/recovery-ui-${theme.toLowerCase()}.png`,
    });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Review raw notes' }),
    ).toBeFocused();
  }
});

test('raw recovery blocks capture commands and mouse history until closed', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.evaluate(async () => {
    const t = (window as any).__test;
    t.seed({
      items: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          markdown: 'Parent',
          kind: 'tree',
        },
        {
          id: '00000000-0000-4000-8000-000000000002',
          markdown: 'Child',
          kind: 'tree',
          parentId: '00000000-0000-4000-8000-000000000001',
        },
      ],
      drafts: [],
      undoDeleteIds: [],
    });
    await t.controller.start();
  });
  await page
    .locator(
      '[data-entry-id="00000000-0000-4000-8000-000000000001"] .note-body',
    )
    .click();
  await page.keyboard.press('ArrowRight');
  await page
    .locator(
      '[data-entry-id="00000000-0000-4000-8000-000000000002"] .note-body',
    )
    .click();
  await page.keyboard.press('ArrowRight');
  await page.evaluate(() => {
    const t = (window as any).__test;
    const original = t.controller.flush.bind(t.controller);
    t.flushCalls = 0;
    t.controller.flush = (...args: unknown[]) => {
      t.flushCalls++;
      return original(...args);
    };
    (window as any).authUiFixture.setSync({
      state: 'needs-sync',
      overflow: { items: 1 },
    });
  });
  await page.getByRole('button', { name: 'Review raw notes' }).click();
  const dialog = page.getByRole('dialog', { name: 'Recover merged notes' });
  await dialog.getByRole('checkbox').focus();
  for (const key of ['Meta+1', 'Meta+/']) await page.keyboard.press(key);
  await page.evaluate(() =>
    window.dispatchEvent(
      new MouseEvent('mouseup', { button: 3, bubbles: true }),
    ),
  );
  expect(
    await page.evaluate(() => (window as any).__test.controller.state.ownerId),
  ).toBe('00000000-0000-4000-8000-000000000002');
  expect(await page.evaluate(() => (window as any).__test.flushCalls)).toBe(0);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(
    page.getByRole('button', { name: 'Review raw notes' }),
  ).toBeFocused();
  await page.keyboard.press('Meta+1');
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__test.controller.state.ownerId),
    )
    .toBe(null);
});

test('raw recovery inspects exact matching-prefix sources before removing the chosen row', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByText('Local only', { exact: true }).waitFor();
  await page.evaluate(() => {
    const f = (window as any).authUiFixture;
    const prefix = '# Same heading\n' + 'x'.repeat(180);
    f.setRows([
      {
        id: '00000000-0000-4000-8000-000000000001',
        markdown: prefix + '\nFirst unique body',
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        markdown: prefix + '\nSecond unique body',
      },
    ]);
    f.setSync({ state: 'needs-sync', overflow: { items: 2 } });
  });
  await page.getByRole('button', { name: 'Review raw notes' }).click();
  const dialog = page.getByRole('dialog', { name: 'Recover merged notes' });
  await page.setViewportSize({ width: 375, height: 600 });
  const inspect = dialog.getByRole('button', { name: /Inspect raw Markdown/ });
  await inspect.nth(0).focus();
  await page.keyboard.press('Enter');
  await expect(
    dialog.getByRole('textbox', { name: 'Raw Markdown' }),
  ).toHaveValue('# Same heading\n' + 'x'.repeat(180) + '\nFirst unique body');
  await inspect.nth(1).focus();
  await page.keyboard.press('Enter');
  await expect(
    dialog.getByRole('textbox', { name: 'Raw Markdown' }),
  ).toHaveValue('# Same heading\n' + 'x'.repeat(180) + '\nSecond unique body');
  await dialog.getByRole('checkbox').nth(1).check();
  expect(
    await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await expect(dialog).not.toContainText('00000000-0000');
  await dialog
    .getByRole('button', { name: 'Permanently remove selected' })
    .click();
  expect(
    await page.evaluate(() => (window as any).authUiFixture.lastPurge()),
  ).toMatchObject({
    epoch: 'captured-epoch',
    rows: [
      {
        id: '00000000-0000-4000-8000-000000000002',
        markdown: '# Same heading\n' + 'x'.repeat(180) + '\nSecond unique body',
      },
    ],
  });
});

test('sign-out guards input and workspace commands until the local store is ready', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.waitFor();
  await composer.fill('Retained local draft');
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      authenticated: true,
      phase: 'signing-out',
      canCancel: false,
      open: false,
    }),
  );
  await expect(
    page.getByRole('status').filter({ hasText: 'Signing out…' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Sign out', exact: true }),
  ).toBeDisabled();
  await expect(composer).toHaveAttribute('aria-readonly', 'true');
  await expect(
    page.getByRole('button', { name: 'Save note', exact: true }),
  ).toBeDisabled();
  await page.keyboard.press('Meta+n');
  await expect(page.locator('.note-card')).toHaveCount(0);
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      authenticated: false,
      phase: 'signed-out',
      canCancel: true,
    }),
  );
  await expect(composer).toHaveAttribute('aria-readonly', 'false');
  await expect(composer).toHaveText('Retained local draft');
  await expect(page.getByText('Signing out…', { exact: true })).toHaveCount(0);
});

test('initial sync and join adoption provide focused status and actionable decisions', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('button', { name: 'Sign in / sign up' }).click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByText(
      'Sign in with an existing account. Sign-up is coming soon.',
    ),
  ).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'syncing',
      authenticated: true,
      canCancel: false,
    }),
  );
  const status = dialog.getByRole('status');
  await expect(status).toHaveText('Signed in. Initial sync is pending.');
  await expect(status).toBeFocused();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      canCancel: true,
      join: { localNotes: 2, cloudNotes: 3 },
    }),
  );
  const use = dialog.getByRole('button', { name: 'Merge notes' });
  await expect(use).toBeFocused();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({ canCancel: false }),
  );
  await expect(use).toBeDisabled();
  await expect(dialog.getByRole('status')).toBeFocused();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      canCancel: true,
      error: 'Try adoption again',
    }),
  );
  await expect(use).toBeEnabled();
  await expect(use).toBeFocused();
});

test('closed dialog sign-out failure remains visible and retryable in compact details', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('button', { name: 'Hide Details' }).click();
  await page.evaluate(() => {
    const f = (window as any).authUiFixture;
    f.setAuth({ authenticated: true, phase: 'signed-in' });
    f.failSignOut(true);
  });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText(
    'Synthetic sign-out failure',
  );
  await expect(
    page.getByRole('textbox', { name: 'New note Markdown' }),
  ).toHaveAttribute('aria-readonly', 'false');
  await page.evaluate(() => (window as any).authUiFixture.failSignOut(false));
  await page.getByRole('button', { name: 'Retry sign out' }).click();
  await expect(
    page.getByRole('button', { name: 'Sign in / sign up' }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).authUiFixture.signOutAttempts()),
  ).toBe(2);
});

test('reopened sync decisions and retry receive focus without stealing newer outside focus', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('button', { name: 'Sign in / sign up' }).waitFor();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      open: true,
      phase: 'syncing',
      authenticated: true,
      canCancel: true,
      join: { localNotes: 2, cloudNotes: 3 },
    }),
  );
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', { name: 'Merge notes' }),
  ).toBeFocused();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      open: true,
      join: null,
      error: 'Network unavailable',
    }),
  );
  await expect(
    dialog.getByRole('button', { name: 'Retry sync' }),
  ).toBeFocused();
  await dialog.getByRole('button', { name: 'Close' }).click();
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.focus();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({ error: null }),
  );
  await expect(composer).toBeFocused();
});

test('sign-in dialog fits narrow light and dark views', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 600 });
  await page.goto('/?fixture&authFixture');
  for (const theme of ['Light', 'Dark']) {
    await page.getByRole('radio', { name: theme, exact: true }).check();
    await page.getByRole('button', { name: 'Sign in / sign up' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('Email address')).toBeFocused();
    expect(
      await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    await page.keyboard.press('Escape');
  }
});

test('Status describes local work and cloud sync without implying version history', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1400, height: 850 });
  await page.goto('/?fixture&authFixture');
  const status = page.getByRole('region', { name: 'Editor status' });
  await expect(
    status.getByRole('heading', { name: 'Status', exact: true }),
  ).toBeVisible();
  await expect(status.getByText('Notes and drafts on this Mac.')).toBeVisible();
  await page.evaluate(() => {
    const fixture = (window as any).authUiFixture;
    fixture.setAuth({ authenticated: true, phase: 'signed-in' });
    fixture.setSync({ state: 'up-to-date' });
  });
  await expect(status.getByText('Up to date', { exact: true })).toBeVisible();
  await expect(status.getByText('Local saves and cloud sync.')).toHaveCount(0);
  await expect(status.getByText('Notes and drafts on this Mac.')).toHaveCount(
    0,
  );
});

test('native sign-in explains the Keychain request before sending a code', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
    (window as any).isTauri = true;
    (window as any).__TAURI_INTERNALS__ = { invoke: async () => {} };
  });
  await page.setViewportSize({ width: 375, height: 600 });
  await page.goto('/?fixture&authFixture&lifecycle');
  for (const theme of ['Light', 'Dark']) {
    await page.getByRole('radio', { name: theme, exact: true }).check();
    await page.getByRole('button', { name: 'Sign in / sign up' }).click();
    const dialog = page.getByRole('dialog');
    const explanation =
      'Scratchtree uses a protected key on this Mac to keep you signed in. macOS may ask permission to use that key. This permission applies to Scratchtree’s sign-in key, not your entire Keychain.';
    await expect(dialog.getByText(explanation, { exact: true })).toBeVisible();
    await expect(
      dialog.getByLabel('Email address'),
    ).toHaveAccessibleDescription(explanation);
    await expect(dialog.getByLabel('Email address')).toBeFocused();
    expect(
      await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    await page.screenshot({
      path: test.info().outputPath(`sign-in-${theme.toLowerCase()}.png`),
    });
    await page.keyboard.press('Escape');
    await expect(
      page.getByRole('button', { name: 'Sign in / sign up' }),
    ).toBeFocused();
  }
});

test('browser sign-in does not claim a macOS permission will appear', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('button', { name: 'Sign in / sign up' }).click();
  await expect(
    page.getByRole('dialog').getByText(/Scratchtree uses a protected key/),
  ).toHaveCount(0);
});

test('staging verifies email before announcing that sync setup is complete', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture=staging');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.evaluate(() => {
    (window as any).authUiFixture.setAuth({
      phase: 'syncing',
      authenticated: true,
      open: true,
      canCancel: true,
    });
  });
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByText('Email verified. Preparing your synced notes.'),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(
    page.getByRole('button', { name: 'Sign out', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Finish sync setup' }).click();
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    (window as any).authUiFixture.setAuth({ phase: 'signed-in', open: false });
  });
  await expect(
    page.getByRole('button', { name: 'Sign out', exact: true }),
  ).toBeVisible();
});

test('a refused staging upload announces the error and offers retry or cancellation', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture=staging');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.evaluate(() => {
    (window as any).authUiFixture.setAuth({
      phase: 'syncing',
      authenticated: true,
      open: true,
      canCancel: true,
      error:
        'This first upload is too large for staging. Your notes are still on this device. Choose Cancel sync setup to keep working locally.',
    });
  });
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('first upload');
  await expect(
    dialog.getByRole('button', { name: 'Retry sync' }),
  ).toBeFocused();
  await expect(
    dialog.getByRole('button', { name: 'Cancel sync setup' }),
  ).toBeEnabled();
  await expect(dialog.getByRole('status')).toHaveText(
    'Email verified. Sync setup is paused.',
  );
});

async function openPlan(page: import('@playwright/test').Page) {
  const help = page.getByRole('button', { name: 'Show Help & support' });
  if (await help.isVisible()) await help.click();
  await page
    .locator('#workspace-help')
    .getByRole('button', { name: 'Account & plan' })
    .click();
}

test('a paused staged account keeps billing reachable', async ({ page }) => {
  await page.goto('/?fixture&authFixture=staging');
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await page.evaluate(() => {
    (window as any).authUiFixture.setAuth({
      phase: 'signed-in',
      authenticated: true,
    });
  });
  await openPlan(page);
  const dialog = page.getByRole('dialog', { name: 'Account & plan' });
  await expect(dialog.getByText('staging@example.invalid')).toBeVisible();
  await expect(dialog.getByText('Sync paused')).toBeVisible();
  await expect(dialog.getByText(/Renew before/)).toBeVisible();
  await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: /Checkout/ })).toBeDisabled();
  await expect(dialog.getByRole('radio')).toHaveCount(4);
  await dialog.getByRole('radio', { name: 'Generous, US$20 annually' }).check();
  await dialog.getByRole('button', { name: 'Checkout · US$20/year' }).click();
  await expect(
    dialog.getByRole('button', { name: 'Open checkout in browser' }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Manage billing' }).click();
  await expect(
    dialog.getByRole('button', { name: 'Open subscription portal' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(
    page.getByRole('button', { name: 'Account & plan' }),
  ).toBeFocused();
});

test('prepared checkout announces readiness and focuses its Open action', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture=staging');
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'signed-in',
      authenticated: true,
    }),
  );
  await openPlan(page);
  const dialog = page.getByRole('dialog', { name: 'Account & plan' });
  await dialog.getByRole('radio', { name: 'Generous, US$20 annually' }).check();
  await page.evaluate(() => (window as any).authUiFixture.delayBilling());
  await dialog.getByRole('button', { name: 'Checkout · US$20/year' }).click();
  await expect(dialog.getByRole('status')).toContainText('Preparing');
  await page.evaluate(() => (window as any).authUiFixture.finishBilling());
  await expect(dialog.getByRole('status')).toContainText('Checkout is ready');
  await expect(
    dialog.getByRole('button', { name: 'Open checkout in browser' }),
  ).toBeFocused();
});

test('prepared portal announces readiness without stealing newer focus', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture=staging');
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'signed-in',
      authenticated: true,
    }),
  );
  await openPlan(page);
  const dialog = page.getByRole('dialog', { name: 'Account & plan' });
  await page.evaluate(() => (window as any).authUiFixture.delayBilling());
  await dialog.getByRole('button', { name: 'Manage billing' }).click();
  await dialog.getByRole('button', { name: 'Close', exact: true }).focus();
  await page.evaluate(() => (window as any).authUiFixture.finishBilling());
  await expect(dialog.getByRole('status')).toContainText(
    'Subscription portal is ready',
  );
  await expect(
    dialog.getByRole('button', { name: 'Close', exact: true }),
  ).toBeFocused();
  await expect(
    dialog.getByRole('button', { name: 'Open subscription portal' }),
  ).toBeVisible();
});

test('closing and reopening ignores a late prepared payment link', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture=staging');
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'signed-in',
      authenticated: true,
    }),
  );
  await page.getByRole('button', { name: 'Show Help & support' }).click();
  const trigger = page.getByRole('button', { name: 'Account & plan' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Account & plan' });
  await page.evaluate(() => (window as any).authUiFixture.delayBilling());
  await dialog.getByRole('button', { name: 'Manage billing' }).click();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await trigger.click();
  await page.evaluate(() => (window as any).authUiFixture.finishBilling());
  await expect(
    dialog.getByRole('button', { name: 'Open subscription portal' }),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole('heading', { name: 'Account & plan' }),
  ).toBeFocused();
});

for (const environment of ['live', 'sandbox'] as const) {
  test(`only Sandbox billing displays the no-charge notice (${environment})`, async ({
    page,
  }) => {
    await page.goto('/?fixture&authFixture=staging&billingMode=' + environment);
    await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    await page.evaluate(() => {
      (window as any).authUiFixture.setAuth({
        phase: 'signed-in',
        authenticated: true,
      });
    });
    await openPlan(page);
    const dialog = page.getByRole('dialog', { name: 'Account & plan' });
    await expect(
      dialog.getByRole('button', { name: 'Manage billing' }),
    ).toBeVisible();
    await expect(
      dialog.getByText('Paddle Sandbox · No real charges'),
    ).toHaveCount(environment === 'sandbox' ? 1 : 0);
  });
}

async function accountDialog(
  page: import('@playwright/test').Page,
  grant: Partial<import('../../src/lib/sync/staging-account').StagingGrant>,
) {
  await page.goto('/?fixture&authFixture=staging');
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await page.evaluate((patch) => {
    const ui = (window as any).authUiFixture;
    ui.setGrant(patch);
    ui.setAuth({ phase: 'signed-in', authenticated: true });
  }, grant);
  await openPlan(page);
  return page.getByRole('dialog', { name: 'Account & plan' });
}

test('purchase preflight explains the shared storage allowance', async ({
  page,
}) => {
  const dialog = await accountDialog(page, { offer: 'standard-monthly' });
  await expect(dialog.getByText(/32 MB of storage/)).toContainText(
    'plus 4 MB free with no expiry',
  );
  await expect(dialog.getByText(/Markdown in Trash counts/)).toBeVisible();
});

test('purchase preflight blocks excess saved Markdown in Trash and allows the exact limit', async ({
  page,
}) => {
  const dialog = await accountDialog(page, { offer: 'generous-annual' });
  const checkout = dialog.getByRole('button', {
    name: 'Checkout · US$20/year',
  });
  await page.evaluate(() =>
    (window as any).authUiFixture.setStorageUsage(36_000_002, 2),
  );
  await expect(dialog.getByText(/Free at least 2 bytes/)).toBeVisible();
  await expect(dialog.getByText(/keep writing locally/)).toBeVisible();
  await expect(checkout).toBeDisabled();
  await expect(
    dialog.getByRole('button', { name: 'Manage billing' }),
  ).toBeEnabled();
  await expect(
    dialog.getByRole('button', { name: 'Open checkout in browser' }),
  ).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.fill('I can keep working locally.');
  await expect(composer).toHaveText('I can keep working locally.');

  await page.evaluate(() =>
    (window as any).authUiFixture.setStorageUsage(36_000_000),
  );
  await openPlan(page);
  await expect(dialog.getByText(/Free at least/)).toHaveCount(0);
  await expect(checkout).toBeEnabled();
  await checkout.click();
  await page.evaluate(() => {
    window.open = (url) => {
      document.body.dataset.openedCheckout = String(url);
      return null;
    };
  });
  await dialog
    .getByRole('button', { name: 'Open checkout in browser' })
    .click();
  await expect(page.locator('body')).toHaveAttribute(
    'data-opened-checkout',
    'https://account.example.invalid/payments/#synthetic',
  );
});

test('purchase preflight blocks early checkout while usage is unavailable', async ({
  page,
}) => {
  const end = '2027-01-02T12:00:00Z';
  const dialog = await accountDialog(page, {
    state: 'trial',
    canSync: true,
    trialEndsAt: end,
    accessUntil: end,
    canManage: false,
    canCheckout: false,
    canSubscribeEarly: true,
    offer: null,
  });
  await dialog.getByText('Sync plans and pricing').click();
  await dialog.getByRole('radio', { name: 'Generous, US$20 annually' }).check();
  const checkout = dialog.getByRole('button', { name: /Subscribe early/ });
  await expect(checkout).toBeEnabled();
  await page.evaluate(() =>
    (window as any).authUiFixture.setStorageUsage(undefined),
  );
  await expect(
    dialog.getByText(/can’t check your saved Markdown/),
  ).toBeVisible();
  await expect(checkout).toBeDisabled();
  await expect(
    dialog.getByRole('button', { name: 'Open checkout in browser' }),
  ).toHaveCount(0);
});

test('purchase preflight discards delayed and prepared checkout links when storage changes', async ({
  page,
}) => {
  const dialog = await accountDialog(page, { offer: 'generous-annual' });
  const checkout = dialog.getByRole('button', {
    name: 'Checkout · US$20/year',
  });
  const open = dialog.getByRole('button', { name: 'Open checkout in browser' });
  await page.evaluate(() =>
    (window as any).authUiFixture.setStorageUsage(36_000_000),
  );
  await page.evaluate(() => (window as any).authUiFixture.delayBilling());
  await checkout.click();
  await expect(dialog.getByRole('status')).toContainText('Preparing');
  await page.evaluate(() =>
    (window as any).authUiFixture.setStorageUsage(36_000_002),
  );
  await expect(dialog.getByText(/Free at least 2 bytes/)).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setStorageUsage(36_000_000),
  );
  await expect(dialog.getByText(/Free at least/)).toHaveCount(0);
  await page.evaluate(() => (window as any).authUiFixture.finishBilling());
  await expect(checkout).toBeEnabled();
  await expect(open).toHaveCount(0);

  await checkout.click();
  await expect(open).toBeFocused();
  await page.evaluate(() =>
    (window as any).authUiFixture.setStorageUsage(36_000_002),
  );
  await expect(open).toHaveCount(0);
  await expect(checkout).toBeDisabled();
  await expect(
    dialog.getByRole('heading', { name: 'Account & plan' }),
  ).toBeFocused();
  await expect(
    dialog.getByRole('button', { name: 'Manage billing' }),
  ).toBeEnabled();
});

test('a card-free trial shows prices without authorizing an immediate payment', async ({
  page,
}) => {
  const dialog = await accountDialog(page, {
    state: 'trial',
    canSync: true,
    accessUntil: '2027-01-02T12:00:00Z',
    trialEndsAt: '2027-01-02T12:00:00Z',
    trialTerm: '14-days',
    canManage: false,
    canCheckout: false,
  });
  await expect(dialog.getByText('14-day free trial')).toBeVisible();
  await expect(
    dialog.getByText(/won’t be charged automatically/),
  ).toBeVisible();
  await dialog.getByText('Sync plans and pricing').click();
  await expect(dialog.getByRole('table')).toContainText(
    'StandardUS$2US$18GenerousUS$3US$20',
  );
  await expect(
    dialog.getByRole('button', { name: /Checkout|Subscribe now/ }),
  ).toHaveCount(0);
});
test('a paid plan shows one date and changes to grace and back without closing', async ({
  page,
}) => {
  const until = '2027-01-02T12:00:00Z';
  const paid = {
    state: 'paid' as const,
    canSync: true,
    offer: 'generous-annual' as const,
    accessUntil: until,
    renewsAt: until,
    renewalStatus: 'renewing' as const,
  };
  const dialog = await accountDialog(page, paid);
  await expect(dialog.getByText('Subscription active')).toBeVisible();
  await expect(dialog.locator('time')).toHaveCount(1);
  await expect(dialog.getByText(/Renews on/)).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setGrant({
      state: 'grace',
      paymentFailedAt: '2026-12-01T12:00:00Z',
      accessUntil: '2026-12-08T12:00:00Z',
    }),
  );
  await expect(
    dialog.getByText('Payment failed', { exact: true }),
  ).toBeVisible();
  await expect(dialog.getByText(/If sync pauses/)).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Manage subscription' }),
  ).toBeEnabled();
  await expect(dialog.getByText(/Renews on/)).toHaveCount(0);
  await page.evaluate(
    (p) =>
      (window as any).authUiFixture.setGrant({ ...p, paymentFailedAt: null }),
    paid,
  );
  await expect(dialog.getByText('Subscription active')).toBeVisible();
});
for (const colorScheme of ['light', 'dark'] as const) {
  test(`${colorScheme} account actions retain their contrasting text on hover`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    const dialog = await accountDialog(page, { offer: 'generous-annual' });
    const checkout = dialog.getByRole('button', {
      name: 'Checkout · US$20/year',
    });
    await expect(checkout).toBeEnabled();
    await page.mouse.move(1, 1);
    const ink = await checkout.evaluate(
      (button) => getComputedStyle(button).color,
    );
    await checkout.hover();
    await expect(checkout).toHaveCSS('color', ink, { timeout: 1000 });
  });
}
test('a previous plan can be changed by keyboard and a stale checkout is discarded', async ({
  page,
}) => {
  const dialog = await accountDialog(page, { offer: 'generous-annual' });
  await expect(
    dialog.getByRole('button', { name: 'Checkout · US$20/year' }),
  ).toBeVisible();
  await dialog.getByText('Compare or change plans').click();
  const radio = dialog.getByRole('radio', { name: 'Generous, US$20 annually' });
  await expect(radio).toBeChecked();
  await dialog.getByRole('button', { name: 'Checkout · US$20/year' }).click();
  await expect(
    dialog.getByRole('button', { name: 'Open checkout in browser' }),
  ).toBeVisible();
  await radio.press('ArrowLeft');
  await expect(
    dialog.getByRole('button', { name: 'Open checkout in browser' }),
  ).toHaveCount(0);
  await dialog.getByText('Compare or change plans').click();
  await expect(
    dialog.getByRole('button', { name: 'Checkout · US$3/month' }),
  ).toBeVisible();
});
test('recovery deadlines expire while the dialog is open, even without another grant', async ({
  page,
}) => {
  await page.clock.install();
  const dialog = await accountDialog(page, {
    retainUntil: '2026-12-02T00:01:00Z',
  });
  await expect(dialog.getByText(/Renew before/)).toBeVisible();
  await page.clock.fastForward(61000);
  await expect(
    dialog.getByText(/180-day recovery period has ended/),
  ).toBeVisible();
  await expect(dialog.getByRole('button', { name: /Checkout/ })).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: 'Manage billing' }),
  ).toBeEnabled();
});

test('an independent system clock change cannot end recovery, and wake requires fresh confirmation', async ({
  page,
}) => {
  await page.clock.install();
  const dialog = await accountDialog(page, {
    retainUntil: '2026-12-02T00:01:00Z',
  });
  await page.clock.setSystemTime(new Date('2040-01-01T00:00:00Z'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(
    dialog.getByText(/180-day recovery period has ended/),
  ).toHaveCount(0);
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange')),
  );
  await expect(dialog.getByText(/Renew before/)).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: /Checkout/ })).toHaveCount(0);
  await page.evaluate(() =>
    (window as any).authUiFixture.setGrant({
      serverTime: '2026-12-02T00:00:32Z',
    }),
  );
  await expect(dialog.getByText(/Renew before/)).toBeVisible();
});
test('a changed account rejects a delayed checkout and clears its prior selection', async ({
  page,
}) => {
  const dialog = await accountDialog(page, { offer: 'generous-annual' });
  await page.evaluate(() => (window as any).authUiFixture.delayBilling());
  await dialog.getByRole('button', { name: 'Checkout · US$20/year' }).click();
  await page.evaluate(() => {
    const ui = (window as any).authUiFixture;
    ui.setGrant({
      subject: 'new',
      email: 'other@example.invalid',
      offer: null,
    });
    ui.finishBilling();
  });
  await expect(dialog.getByText('other@example.invalid')).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Open checkout in browser' }),
  ).toHaveCount(0);
  await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
});
test.describe('account deadline in South Australia', () => {
  test.use({ timezoneId: 'Australia/Adelaide' });
  test('preserves the local zone name', async ({ page }) => {
    const dialog = await accountDialog(page, {});
    await expect(dialog.getByText(/Australian US Central/)).toHaveCount(0);
    await expect(dialog.locator('time').last()).toContainText(
      /Australian Central|GMT/,
    );
  });
});

test('early subscription confirms zero due, binds the original date, and allows explicit cancellation', async ({
  page,
}) => {
  const end = '2027-01-02T12:00:00Z';
  const dialog = await accountDialog(page, {
    state: 'trial',
    canSync: true,
    trialEndsAt: end,
    accessUntil: end,
    canManage: false,
    canCheckout: false,
    canSubscribeEarly: true,
    offer: null,
  });
  await dialog.getByText('Sync plans and pricing').click();
  await dialog.getByRole('radio', { name: 'Generous, US$20 annually' }).check();
  await expect(dialog.getByText(/US\$0 today/)).toBeVisible();
  const button = dialog.getByRole('button', { name: /Subscribe early/ });
  await expect(dialog.getByLabel(/Billing country|Postal code/)).toHaveCount(0);
  await expect(dialog).toContainText(
    /Cancel before .* to\s+avoid your first payment/,
  );
  await expect(dialog).not.toContainText('Paddle locks');
  await expect(button).toBeEnabled();
  await button.click();
  await expect(
    dialog.getByRole('button', { name: 'Open checkout in browser' }),
  ).toBeFocused();
  await page.evaluate(
    (firstChargeAt) =>
      (window as any).authUiFixture.setGrant({
        firstChargeAt,
        offer: 'generous-annual',
        earlyId: 'synthetic',
        earlyStatus: 'scheduled',
        canSubscribeEarly: false,
      }),
    end,
  );
  await expect(dialog.getByText('Subscription scheduled')).toBeVisible();
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancel subscription' }).click();
  await expect(
    dialog.getByRole('button', { name: 'Keep subscription' }),
  ).toBeFocused();
  await dialog.getByRole('button', { name: 'Keep subscription' }).click();
  await expect(
    dialog.getByRole('button', { name: 'Cancel subscription' }),
  ).toBeFocused();
  await page.evaluate(() =>
    (window as any).authUiFixture.setGrant({
      earlyStatus: 'unknown',
      firstChargeAt: null,
    }),
  );
  await expect(dialog.getByText('Checking subscription')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel subscription' }).click();
  await dialog.getByRole('button', { name: 'Confirm cancellation' }).click();
  await expect(dialog.getByText('Trial active')).toBeVisible();
});

test('first payment keeps sync available only through the verified deadline', async ({
  page,
}) => {
  const start = Date.now();
  const until = new Date(start + 600000).toISOString();
  const dialog = await accountDialog(page, {
    state: 'checking-renewal',
    canSync: true,
    earlyId: '00000000-0000-4000-8000-000000000001',
    earlyStatus: 'collecting',
    offer: 'standard-monthly',
    canManage: true,
    canCheckout: false,
    serverTime: new Date(start).toISOString(),
    trialEndsAt: new Date(start).toISOString(),
    accessUntil: until,
    trialTerm: '14-days',
    firstPaymentSyncUntil: until,
  });
  await expect(dialog.getByText('Checking first payment')).toBeVisible();
  await expect(
    dialog.getByText(/Sync can continue for up to 10 minutes/),
  ).toBeVisible();
  await expect(dialog.getByText(/resume automatically/)).toHaveCount(0);
  await expect(dialog.getByText(/Sync access through/)).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Manage subscription' }),
  ).toBeVisible();
});
test('first payment processing explains automatic recovery until a definitive decline', async ({
  page,
}) => {
  const dialog = await accountDialog(page, {
    state: 'checking-renewal',
    canSync: false,
    earlyId: 'synthetic',
    earlyStatus: 'collecting',
    offer: 'standard-monthly',
    canManage: true,
    canCheckout: false,
  });
  await expect(dialog.getByText('Checking first payment')).toBeVisible();
  await expect(dialog.getByText('resume automatically')).toBeVisible();
  await expect(dialog.getByText('keep editing locally')).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setGrant({ earlyStatus: 'failed' }),
  );
  await expect(dialog.getByText('First payment failed')).toBeVisible();
  await expect(dialog.getByText('resume automatically')).toHaveCount(0);
  await expect(dialog.getByText(/Update your payment method/)).toBeVisible();
});

test('first payment announces the recovery action without moving focus', async ({
  page,
}) => {
  const dialog = await accountDialog(page, {
    state: 'checking-renewal',
    earlyId: 'synthetic',
    earlyStatus: 'scheduled',
    canCheckout: false,
    canSync: false,
    canManage: true,
  });
  const close = dialog.getByRole('button', { name: 'Close' });
  await close.focus();
  await page.evaluate(() =>
    (window as any).authUiFixture.setGrant({ earlyStatus: 'failed' }),
  );
  await expect(
    dialog
      .locator('[aria-live="polite"]')
      .filter({ hasText: 'First payment failed' }),
  ).toContainText('Manage subscription');
  await expect(close).toBeFocused();
});
