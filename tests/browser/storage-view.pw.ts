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

test('dismissal applies to the current stage, with permanent full and paused notices', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  const trigger = page.getByRole('button', { name: 'View Storage' });
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({ scope: {} }),
  );
  const dismiss = page.getByRole('button', { name: 'Dismiss storage message' });
  for (const [amount, text] of [
    [1000, /within your plan/],
    [28000000, /approaching/],
    [32000000, /at no charge/],
    [35000000, /nearly at/],
  ] as const) {
    await measure(page, amount, amount);
    const message = page.getByRole('status').filter({ hasText: text });
    await expect(message).toBeVisible();
    await dismiss.click();
    await expect(
      page.getByRole('button', { name: 'Show Help & support' }),
    ).toBeFocused();
    await measure(page, amount + 1, amount + 1);
    await expect(message).toHaveCount(0);
    await expect(dismiss).toHaveCount(0);
  }
  await measure(page, 36000000, 36000000);
  await expect(
    page.getByRole('status').filter({ hasText: /storage is full/ }),
  ).toBeVisible();
  await expect(dismiss).toHaveCount(0);
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'View Storage' });
  await expect(dialog).toContainText('0 bytes remaining');
  await expect(dialog).not.toContainText('Sync is paused');
  await page.keyboard.press('Escape');
  await measure(page, 36000001, 36000000, 1000000);
  const paused = page.getByRole('status').filter({ hasText: /Sync is paused/ });
  await expect(paused).toBeVisible();
  await expect(dismiss).toHaveCount(0);
  await trigger.click();
  await expect(dialog).toContainText('Free up at least 1 byte');
  await expect(dialog).toContainText('including 1 MB in Trash');
  await expect(dialog).toContainText(
    'Moving notes to Trash does not free up space',
  );
  await expect(dialog.getByRole('button')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(paused).toBeVisible();
  await measure(page, 27000000, 36000000);
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: /Waiting for sync confirmation/ }),
  ).toBeVisible();
  await expect(dismiss).toHaveCount(0);
  await measure(page, 27000000, 27000000);
  await expect(paused).toHaveCount(0);
  await expect(dismiss).toBeVisible();
  await dismiss.click();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({ scope: {} }),
  );
  await expect(dismiss).toBeVisible();
});

test('storage notices follow real focus and fresh confirmation, even with equal byte counts', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  const trigger = page.getByRole('button', { name: 'View Storage' });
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
  await expect(trigger).toBeFocused();
  await local(36_000_001);
  const status = (text: string) =>
    page.getByRole('status').filter({ hasText: text });
  await expect(status('Sync is paused')).toBeVisible();
  await local(36_000_000);
  await expect(status('Waiting for sync confirmation')).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      confirmedStorage: { epoch: 'fixture', bytes: 36_000_000 },
    }),
  );
  await expect(status('Your storage is full')).toBeVisible();
  // A successful reply may be published before the smaller local page.
  await local(36_000_001);
  await expect(status('Sync is paused')).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      confirmedStorage: { epoch: 'fixture', bytes: 30_000_000 },
    }),
  );
  await expect(status('Sync is paused')).toBeVisible();
  await local(30_000_000);
  await expect(status('approaching')).toBeVisible();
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
  await page.getByRole('button', { name: 'View Storage' }).click();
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
  await page.getByRole('button', { name: 'Show Help & support' }).click();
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
