import { expect, test, type Page } from '@playwright/test';

test('View Storage is informational and returns focus without duplicating backup actions', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'signed-in',
      authenticated: true,
    }),
  );
  await page.getByRole('button', { name: 'Show Help & support' }).click();
  const trigger = page.getByRole('button', {
    name: 'View Storage',
    exact: true,
  });
  await expect(trigger).toBeVisible({ timeout: 2500 });
  await trigger.click();
  const dialog = page.getByRole('dialog', {
    name: 'View Storage',
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button')).toHaveCount(1);
  await expect(
    dialog.getByRole('button', { name: 'Close', exact: true }),
  ).toBeVisible();
  await expect(dialog).toContainText('32 MB');
  await expect(dialog).toContainText('4 MB');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await trigger.click();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(trigger).toBeFocused();
});

async function measure(page: Page, local: number, cloud: number, trash = 0) {
  await page.evaluate(
    async ({ local, cloud, trash }) => {
      const fixture = (window as any).authUiFixture;
      fixture.setAuth({ phase: 'signed-in', authenticated: true });
      fixture.setSync({
        state: local === cloud ? 'up-to-date' : 'offline',
        pending: local !== cloud,
        confirmedStorage: { epoch: 'fixture', bytes: cloud },
      });
      await fixture.setStorageUsage(local, trash);
    },
    { local, cloud, trash },
  );
}

const notice = (page: Page) =>
  page.getByRole('region', { name: 'Sync storage' });

test('Help alone shows storage notices, dismissible per stage and sync session', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({ scope: {} }),
  );
  const help = page.locator('#workspace-help');
  const card = notice(page);
  const dismiss = card.getByRole('button', { name: 'Dismiss storage message' });
  const trigger = card.getByRole('button', { name: 'View Storage' });
  const dialog = page.getByRole('dialog', { name: 'View Storage' });
  const show = page.getByRole('button', { name: 'Show Help & support' });
  const hide = page.getByRole('button', { name: 'Hide Help & support' });
  await measure(page, 27_999_999, 27_999_999);
  await show.click();
  await expect(page.getByText('Storage is within your plan.')).toHaveCount(0);
  await expect(card).toHaveCount(0);
  for (const [amount, title, detail] of [
    [28_000_000, 'Approaching 32 MB', '4 MB extra included.'],
    [32_000_000, 'Using extra storage', '4 MB extra at no charge.'],
    [35_000_000, 'Almost full', 'Sync limit is 36 MB.'],
    [36_000_000, 'Storage full', 'Adding text will pause sync.'],
    [36_000_001, 'Sync paused', 'Free up at least 1 byte'],
  ] as const) {
    const cloud = Math.min(amount, 36_000_000);
    await measure(page, amount, cloud, 1_000_000);
    await expect(help.getByRole('status')).toContainText(title);
    await expect(card).toContainText(detail);
    await expect(
      page
        .locator('.sidebar')
        .getByRole('button', { name: /View Storage|Dismiss storage message/ }),
    ).toHaveCount(0);
    await trigger.press('Enter');
    await expect(dialog).toBeVisible();
    if (amount === 36_000_000) {
      await expect(dialog).toContainText('0 bytes remaining');
      await expect(dialog).not.toContainText('Sync is paused');
    }
    if (amount > 36_000_000) {
      await expect(dialog).toContainText('Free up at least 1 byte');
      await expect(dialog).toContainText('including 1 MB in Trash');
      await expect(dialog).toContainText(
        'Moving notes to Trash does not free up space',
      );
    }
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await dismiss.press('Enter');
    await expect(hide).toBeFocused();
    await hide.click();
    await measure(page, amount, cloud);
    await show.click();
    await expect(card).toHaveCount(0);
    await expect(
      help.getByRole('button', { name: 'View Storage' }),
    ).toHaveCount(1);
  }
  await measure(page, 27_000_000, 36_000_000);
  await expect(card).toContainText('Waiting for sync');
  await expect(card).toContainText('Your notes fit again.');
  await dismiss.click();
  await expect(card).toHaveCount(0);
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({ scope: {} }),
  );
  await expect(card).toContainText('Storage full');
  await measure(page, 27_000_000, 27_000_000);
  await expect(card).toHaveCount(0);
});

test('confirmed storage still warns when local usage is unavailable', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.getByRole('button', { name: 'Show Help & support' }).click();
  const card = notice(page);
  const dismiss = card.getByRole('button', { name: 'Dismiss storage message' });
  await measure(page, 28_000_000, 28_000_000);
  await dismiss.focus();
  await page.evaluate(() => (window as any).authUiFixture.setStorageUsage());
  await expect(card).toContainText('Approaching 32 MB');
  await expect(dismiss).toBeFocused();
  await dismiss.click();
  const confirm = (bytes: number) =>
    page.evaluate(
      (bytes) =>
        (window as any).authUiFixture.setSync({
          confirmedStorage: { epoch: 'fixture', bytes },
        }),
      bytes,
    );
  await confirm(29_000_000);
  await expect(card).toHaveCount(0);
  await confirm(35_000_000);
  await expect(card).toContainText('Almost full');
  await dismiss.click();
  await confirm(36_000_000);
  await expect(card).toContainText('Storage full');
  await measure(page, 1000, 1000);
  await expect(card).toHaveCount(0);
});

test('a measurement gap after shrinking does not announce a new pause', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.getByRole('button', { name: 'Show Help & support' }).click();
  const card = notice(page);
  const local = (bytes?: number) =>
    page.evaluate(
      (n) => (window as any).authUiFixture.setStorageUsage(n),
      bytes,
    );
  await measure(page, 37_000_000, 26_000_000);
  await expect(card).toContainText('Sync paused');
  await local(34_000_000);
  await expect(card).toContainText('Waiting for sync');
  await local();
  await expect(card).toContainText('Waiting for sync');
  await local(27_000_000);
  await expect(card).toHaveCount(0);
  await local();
  await expect(card).toHaveCount(0);
  await local(37_000_000);
  await expect(card).toContainText('Sync paused');
  await local();
  await expect(card).toContainText('You can keep writing locally.');
  await expect(card).not.toContainText('Free up');
});

test('storage notices follow real focus and fresh confirmation, even with equal byte counts', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.getByRole('button', { name: 'Show Help & support' }).click();
  const dismiss = page.getByRole('button', { name: 'Dismiss storage message' });
  await measure(page, 28_000_000, 27_000_000);
  await dismiss.click();
  const local = (n?: number) =>
    page.evaluate(
      (bytes) => (window as any).authUiFixture.setStorageUsage(bytes),
      n,
    );
  await local();
  await expect(dismiss).toHaveCount(0);
  await measure(page, 35_999_999, 35_999_999);
  await dismiss.focus();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      confirmedStorage: { epoch: 'fixture', bytes: 36_000_000 },
    }),
  );
  await expect(dismiss).toBeFocused();
  await local(36_000_001);
  const status = (text: string) =>
    page.getByRole('status').filter({ hasText: text });
  await expect(status('Sync paused')).toBeVisible();
  await local(36_000_000);
  await expect(status('Waiting for sync')).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      confirmedStorage: { epoch: 'fixture', bytes: 36_000_000 },
    }),
  );
  await expect(status('Storage full')).toBeVisible();
  // A successful reply may be published before the smaller local page.
  await local(36_000_001);
  await expect(status('Sync paused')).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      confirmedStorage: { epoch: 'fixture', bytes: 30_000_000 },
    }),
  );
  await expect(status('Sync paused')).toBeVisible();
  await local(30_000_000);
  await expect(status('Approaching')).toBeVisible();
  await dismiss.focus();
  await measure(page, 1000, 1000);
  await expect(
    page.getByRole('button', { name: 'Hide Help & support' }),
  ).toBeFocused();
});

test('short Help panel keeps the notice and version together as its links scroll', async ({
  page,
}) => {
  await page.setViewportSize({ width: 836, height: 500 });
  await page.goto('/?fixture&authFixture=staging');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await measure(page, 37_500_000, 35_800_000);
  await expect(notice(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Show Help & support' }).click();
  const card = notice(page);
  const version = page.locator('#workspace-help').getByText(/^Scratchtree \d/);
  await expect(card).toContainText(
    'Keep writing locally. Free up at least 1.5 MB to resume sync.',
  );
  await expect(card).toBeInViewport({ ratio: 1 });
  await expect(version).toBeInViewport({ ratio: 1 });
  const before = await card.boundingBox();
  expect(before!.y + before!.height).toBeLessThan(
    (await version.boundingBox())!.y,
  );
  const history = page.getByRole('button', { name: 'Storage history' });
  await history.focus();
  await expect(history).toBeInViewport();
  expect(await card.boundingBox()).toEqual(before);
  const trigger = card.getByRole('button', { name: 'View Storage' });
  await trigger.click();
  await measure(page, 10_000_000, 10_000_000);
  await page.keyboard.press('Escape');
  await expect(
    page.getByRole('button', { name: 'Hide Help & support' }),
  ).toBeFocused();
  await expect(card).toHaveCount(0);
});

test('local size, confirmed cloud use, and minimum reduction are distinct at narrow width', async ({
  page,
  browserName,
}) => {
  const tab = browserName === 'webkit' ? 'Alt+Tab' : 'Tab';
  await page.setViewportSize({ width: 620, height: 395 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/?fixture&authFixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await page.addStyleTag({ content: 'html {font-size:150% !important}' });
  await measure(page, 37500000, 35800000, 2500000);
  await page.getByRole('button', { name: 'Show Help & support' }).click();
  await expect(notice(page)).toBeInViewport({ ratio: 1 });
  await expect(
    page.locator('#workspace-help').getByText(/^Scratchtree \d/),
  ).toBeInViewport({ ratio: 1 });
  await notice(page).getByRole('button', { name: 'View Storage' }).click();
  const dialog = page.getByRole('dialog', { name: 'View Storage' });
  await expect(dialog).toContainText('37.5 MB including 2.5 MB in Trash');
  await expect(dialog).toContainText('35.8 MB · 200 KB remaining');
  await expect(dialog).toContainText('Free up at least 1.5 MB');
  await expect(
    dialog.getByRole('heading', { name: 'View Storage' }),
  ).toBeFocused();
  const close = dialog.getByRole('button', { name: 'Close' });
  await expect(close).toBeInViewport();
  await page.keyboard.press(tab);
  const body = dialog.getByRole('region', { name: 'Storage details' });
  await expect(body).toBeFocused();
  await page.keyboard.press('PageDown');
  await expect
    .poll(() => body.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
  await page.keyboard.press(tab);
  await expect(close).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'signed-out',
      authenticated: false,
    }),
  );
  await expect(notice(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'View Storage' }).click();
  await expect(dialog).not.toContainText('35.8 MB');
  await expect(dialog).toContainText('Sign in to see cloud use');
});

test('Help groups library actions, tracks sign-in and returns focus if the panel collapses', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture=staging');
  const b = (name: string) => page.getByRole('button', { name, exact: true });
  await b('Sign in').waitFor();
  const nav = page.locator('.sidebar');
  await expect(
    nav.getByRole('button', {
      name: /View Storage|Sync account|Account & plan/,
    }),
  ).toHaveCount(0);
  await b('Show Help & support').click();
  const help = page.locator('#workspace-help');
  await expect(help.getByRole('heading', { name: 'Library' })).toBeVisible();
  await expect(b('Storage history')).toBeVisible();
  await expect(b('Account & plan')).toHaveCount(0);
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'signed-in',
      authenticated: true,
    }),
  );
  await expect(
    help.getByRole('button', { name: 'Account & plan' }),
  ).toBeVisible();
  const trigger = help.getByRole('button', { name: 'View Storage' });
  await trigger.press('Enter');
  await expect(
    page.getByRole('dialog', { name: 'View Storage' }),
  ).toBeVisible();
  await page.setViewportSize({ width: 860, height: 640 });
  await expect(help).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(b('Show Help & support')).toBeFocused();
});

test('Help shows one severity dot for the current notice, including while closed', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  const toggle = page.getByRole('button', {
    name: /^(Show|Hide) Help & support$/,
  });
  await toggle.waitFor();
  const box = await toggle.boundingBox();
  const dot = () =>
    toggle.evaluate((button) => {
      const style = getComputedStyle(button, '::after');
      return style.content === 'none' ? null : style.backgroundColor;
    });
  const darkColors = {
    info: 'rgb(146, 202, 255)',
    warning: 'rgb(255, 196, 97)',
    urgent: 'rgb(255, 137, 130)',
  };
  await measure(page, 27_999_999, 27_999_999);
  await expect.poll(dot).toBeNull();
  for (const [amount, label, tone] of [
    [28_000_000, 'Approaching 32 MB', 'info'],
    [32_000_000, 'Using extra storage', 'info'],
    [35_000_000, 'Almost full', 'warning'],
    [36_000_000, 'Storage full', 'urgent'],
    [36_000_001, 'Sync paused', 'urgent'],
    [34_000_000, 'Waiting for sync', 'urgent'],
  ] as const) {
    await measure(
      page,
      amount,
      amount === 34_000_000 ? 36_000_000 : Math.min(amount, 36_000_000),
    );
    await expect(toggle).toHaveAccessibleDescription(new RegExp(label));
    await expect(toggle).toHaveAttribute(
      'title',
      'Show Help & support · Sync storage — ' + label,
    );
    await expect(toggle).toHaveAttribute('data-indicator', tone);
    await expect.poll(dot).toBe(darkColors[tone]);
    expect(await toggle.boundingBox()).toEqual(box);
    await toggle.click();
    await expect(notice(page)).toContainText(label);
    await expect(toggle).toHaveAttribute(
      'title',
      'Hide Help & support · Sync storage — ' + label,
    );
    await expect(toggle).toHaveAttribute('data-indicator', tone);
    await page.getByRole('button', { name: 'Dismiss storage message' }).click();
    await expect(toggle).toBeFocused();
    await expect.poll(dot).toBeNull();
    await expect(toggle).toHaveAttribute('title', 'Hide Help & support');
    await expect(toggle).not.toHaveAttribute('aria-describedby');
    await toggle.click();
    await expect.poll(dot).toBeNull();
  }
  await measure(page, 35_000_000, 35_000_000);
  await expect(toggle).toHaveAccessibleDescription(/Almost full/);
  await page.evaluate(() =>
    (window as any).authUiFixture.setAuth({
      phase: 'signed-out',
      authenticated: false,
    }),
  );
  await expect.poll(dot).toBeNull();
});

test('a storage warning takes priority over the running troubleshooting dot', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  const toggle = page.getByRole('button', {
    name: /^(Show|Hide) Help & support$/,
  });
  await toggle.click();
  await page.getByRole('button', { name: 'Start troubleshooting' }).click();
  await toggle.click();
  await measure(page, 36_000_000, 36_000_000);
  await expect(toggle).toHaveAttribute('data-indicator', 'urgent');
  await expect(toggle).toHaveAccessibleDescription(/Storage full/);
  await expect(toggle).toHaveAccessibleDescription(
    /Troubleshooting in progress/,
  );
  await toggle.click();
  await page.getByRole('button', { name: 'Dismiss storage message' }).click();
  await expect(toggle).toHaveAttribute('data-indicator', 'info');
  await expect(toggle).toHaveAccessibleDescription(
    'Troubleshooting in progress',
  );
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(toggle).not.toHaveAttribute('data-indicator', /.+/);
});

test('the Help dot prioritizes a diagnostic save alert, alone or with a warning', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const remove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (key) {
      if (key === 'scratchtree.preview.client-errors.v1')
        throw new Error('Synthetic storage failure');
      remove.call(this, key);
    };
  });
  await page.goto('/?fixture&authFixture');
  const toggle = page.getByRole('button', { name: 'Show Help & support' });
  await expect(toggle).toHaveAccessibleDescription(
    /couldn’t save diagnostic history/,
  );
  await expect(toggle).toHaveAttribute('data-indicator', 'urgent');
  await measure(page, 35_000_000, 35_000_000);
  await expect(toggle).toHaveAccessibleDescription(
    /couldn’t save diagnostic history.*Almost full/,
  );
  await expect(toggle).toHaveAttribute('data-indicator', 'urgent');
  await toggle.click();
  await expect(
    page.locator('#workspace-help').getByRole('alert'),
  ).toContainText('couldn’t save diagnostic history');
});
