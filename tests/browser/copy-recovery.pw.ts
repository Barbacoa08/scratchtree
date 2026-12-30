import { expect, test } from '@playwright/test';

test('export and verify both copies before explicit archival, then retrieve them again', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await expect(page.getByText('Local only', { exact: true })).toBeVisible();
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  const link = (name: string) => page.getByRole('link', { name, exact: true });
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      copyConflict: true,
      state: 'up-to-date',
    }),
  );
  const prepare = button('Export both copies');
  const archive = button('Archive both copies');
  const checked = page.getByRole('checkbox', {
    name: 'I saved and checked the recovery file.',
  });
  await expect(prepare).toBeVisible();
  await expect(archive).toHaveCount(0);
  await prepare.press('Enter');
  await expect(checked).toBeDisabled();
  await expect(archive).toBeDisabled();
  const download = link('Download both copies');
  const save = async (link: ReturnType<typeof page.getByRole>) => {
    const event = page.waitForEvent('download');
    await link.press('Enter');
    const file = await event;
    const stream = await file.createReadStream();
    return JSON.parse(Buffer.concat(await stream.toArray()).toString());
  };
  await expect(download).toBeFocused();
  expect(await save(download)).toEqual({ synthetic: 'both copies' });
  await checked.check();
  await page.evaluate(() => (window as any).authUiFixture.failRecovery(true));
  await archive.press('Enter');
  await expect(archive).toHaveCount(0);
  await expect(prepare).toBeFocused();
  await expect(page.getByText(/Export both copies again/)).toBeVisible();
  await page.evaluate(() => (window as any).authUiFixture.failRecovery(false));
  await prepare.press('Enter');
  await save(download);
  await checked.check();
  await archive.press('Enter');
  await expect(prepare).toHaveCount(0);
  await expect(page.getByText(/Both copies are archived/)).toBeVisible();
  await page.getByText('Sync details', { exact: true }).click();
  await button('Export archived copies').click();
  expect(await save(link('Download archived copies'))).toEqual({
    synthetic: 'archived copies',
  });
});

test('recovery is reachable from a blocked startup without loading the editor', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 520 });
  await page.goto('/?fixture&authFixture&failLoad');
  await expect(
    page.getByRole('button', { name: 'Retry loading library' }),
  ).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      copyConflict: true,
      readOnlyRecovery: true,
      state: 'needs-sync',
    }),
  );
  await expect(page.getByRole('button', { name: /Retry/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Export both copies' }).click();
  const event = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download both copies' }).click();
  await event;
  await page
    .getByRole('checkbox', { name: 'I saved and checked the recovery file.' })
    .check();
  const panel = page.getByRole('region', { name: 'Library loading' });
  expect(
    await panel.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await page.getByRole('button', { name: 'Archive both copies' }).click();
  await expect(page.getByText(/Reopen Scratchtree to continue/)).toBeFocused();
  await expect(
    page.getByRole('textbox', { name: 'New note Markdown' }),
  ).toHaveCount(0);
});

test('a healthy session with Details closed retains the archival confirmation and next action', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await button('Hide Details').click();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      copyConflict: true,
      state: 'up-to-date',
    }),
  );
  await button('Export both copies').press('Enter');
  await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download both copies' }).press('Enter'),
  ]);
  await page
    .getByRole('checkbox', { name: 'I saved and checked the recovery file.' })
    .check();
  await button('Archive both copies').press('Enter');
  const message = page.getByText(
    /Both copies are archived.*Try signing out again/,
  );
  await expect(message).toBeVisible();
  await expect(message).toBeFocused();
});

test('a partial sign-in keeps local notes active and explains the separate saved copy', async ({
  page,
}) => {
  await page.goto('/?fixture&authFixture');
  await expect(page.getByText('Local only', { exact: true })).toBeVisible();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      copyConflict: true,
      detachedCopy: true,
      state: 'local-only',
    }),
  );
  const button = page.getByRole('button', { name: 'Export both copies' });
  await expect(button).toBeVisible();
  await expect(
    page.getByText(/Another window saved local changes/),
  ).toHaveCount(0);
  await expect(page.getByText(/saved sync copy need review/)).toBeVisible();
  await button.press('Enter');
  await expect(
    page.getByText(/Archiving keeps your local notes active/),
  ).toBeVisible();
  await expect(page.getByText(/Changes from the other window/)).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: 'Download both copies' }),
  ).toBeFocused();
});
