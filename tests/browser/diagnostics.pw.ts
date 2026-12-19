import { test, expect } from '@playwright/test';
test('diagnostics invitation, private history, support, and keyboard dismissal', async ({
  page,
}) => {
  const sent: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('sentry.io')) sent.push(r.url());
  });
  await page.goto('/?fixture');
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await button('Review').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(/errors[^.]*90 days/i);
  await expect(dialog.getByRole('switch')).toHaveCount(0);
  for (const name of ['Share all', 'No thanks', 'Customize'])
    await expect(
      dialog.getByRole('button', { name, exact: true }),
    ).toBeVisible();
  await expect(button('Share all')).toHaveAccessibleDescription(
    /errors[^.]*90 days/i,
  );
  await button('Customize').click();
  await expect(dialog.getByRole('switch')).toHaveCount(3);
  await expect(dialog).toContainText(/errors[^.]*90 days/i);
  const health = dialog.getByRole('switch', { name: 'Share app health' });
  await expect(health).not.toBeChecked();
  await expect(health).toHaveAccessibleDescription(/errors[^.]*90 days/i);
  await expect(health).toHaveAccessibleDescription(/takes effect immediately/);
  if (process.env.SCRATCHTREE_HEALTH_DSN) await expect(health).toBeFocused();
  await expect(health).not.toHaveAccessibleDescription(/country/);
  const location = dialog.getByRole('switch', {
    name: 'Share approximate location',
  });
  await expect(location).not.toBeChecked();
  await expect(location).toHaveAccessibleDescription(
    /country and state or province/,
  );
  if (process.env.SCRATCHTREE_SENTRY_LOCATION !== 'confirmed')
    await expect(location).toBeDisabled();
  await expect(
    dialog.getByRole('switch', { name: 'Share storage trends' }),
  ).not.toHaveAccessibleDescription(/country/);
  await page.keyboard.press('Escape');
  await expect(button('Review')).toBeFocused();
  await button('No thanks').click();
  await button('Privacy & diagnostics').click();
  await button('History').click();
  // WebKit does not necessarily focus buttons on a pointer click.
  await button('Start troubleshooting').focus();
  await page.keyboard.press('Enter');
  await expect(
    dialog.getByRole('button', { name: 'Stop', exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Stop', exact: true }),
  ).toBeFocused();
  await page.keyboard.press('Space');
  await expect(button('Start troubleshooting')).toBeFocused();
  await button('Clear history').click();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(button('Clear history')).toBeFocused();
  await button('Clear history').click();
  await button('Confirm clear').click();
  await expect(button('Start troubleshooting')).toBeFocused();
  await button('Support').click();
  await expect(button('Send message')).toHaveAccessibleDescription(
    /attachments[^.]*90 days/i,
  );
  await expect(dialog.getByRole('textbox')).toHaveCount(1);
  await dialog.getByRole('checkbox', { name: /email me/i }).check();
  await expect(dialog.getByRole('textbox')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(button('Privacy & diagnostics')).toBeVisible();
  await expect(button('Review')).toHaveCount(0);
  expect(sent).toEqual([]);
});
test('support sends just the reviewed attachment and optional editable reply address', async ({
  page,
}) => {
  test.skip(
    !process.env.SCRATCHTREE_HEALTH_DSN?.includes('@o0.ingest.us.sentry.io/'),
    'Requires synthetic endpoints',
  );
  const posts: { url: string; body: string }[] = [];
  await page.route('https://**/*', async (route) => {
    const req = route.request();
    if (req.method() === 'POST')
      posts.push({ url: req.url(), body: req.postData() ?? '' });
    return route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*' },
      body: '{}',
    });
  });
  await page.goto('/?fixture&authFixture');
  const b = (name: string) => page.getByRole('button', { name, exact: true });
  await b('Review').click();
  await b('Customize').click();
  await page.getByRole('switch', { name: 'Share app health' }).click();
  await expect(
    page.getByRole('switch', { name: 'Share storage trends' }),
  ).not.toBeChecked();
  await b('Done').click();
  await page.evaluate(() => {
    (window as any).authUiFixture.setAuth({
      authenticated: true,
      phase: 'signed-in',
      email: 'private@example.invalid',
    });
  });
  await b('Troubleshoot for 15 min').click();
  const editor = page.getByRole('textbox', { name: 'New note Markdown' });
  await editor.fill('PRIVATE_SYNTHETIC_NOTE');
  await b('Save note').click();
  await expect(
    page.getByText('PRIVATE_SYNTHETIC_NOTE', { exact: true }),
  ).toBeVisible();
  await b('Privacy & diagnostics').click();
  await b('Support').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('What happened?').fill('Synthetic report');
  const reply = dialog.getByRole('checkbox', { name: /email me/i });
  await reply.check();
  await expect(
    dialog.getByRole('textbox', { name: /Reply address/ }),
  ).toHaveValue('private@example.invalid');
  await dialog
    .getByRole('textbox', { name: /Reply address/ })
    .fill('reply@example.invalid');
  await dialog.getByLabel('Include a troubleshooting session').check();
  const reviewed = await dialog.locator('pre').innerText();
  expect(reviewed).toContain('New note saved');
  expect(posts).toHaveLength(0);
  await b('Send with 1 attachment').click();
  await expect(dialog.getByText(/Report sent/)).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].url).toContain('/api/2/');
  expect(posts[0].body).toContain(reviewed);
  expect(posts[0].body).toContain('reply@example.invalid');
  expect(posts[0].body).not.toMatch(
    /PRIVATE_|private@|user_id|breadcrumb|replay|stacktrace/,
  );
  await expect(reply).not.toBeChecked();
  await dialog.getByLabel('What happened?').fill('Another message');
  await reply.check();
  await reply.uncheck();
  await b('Send message').click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1].body).not.toMatch(/attachment|email|@/);
  await b('Sharing').click();
  await b('Customize').click();
  await page.getByRole('switch', { name: 'Share app health' }).click();
  expect(
    await page.evaluate(() =>
      localStorage.getItem('scratchtree.diagnostics.v1.health'),
    ),
  ).toBeNull();
});

test('Share all, individual changes, and Stop sharing persist across restarts', async ({
  page,
}) => {
  test.skip(
    process.env.SCRATCHTREE_SENTRY_LOCATION !== 'confirmed' ||
      !process.env.SCRATCHTREE_HEALTH_DSN?.includes('@o0.ingest.us.sentry.io/'),
    'Requires intercepted projects',
  );
  const posts: string[] = [];
  await page.route('https://**/*', async (route) => {
    if (route.request().method() === 'POST')
      posts.push(route.request().postData() ?? '');
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*' },
      body: '{}',
    });
  });
  await page.goto('/?fixture');
  const b = (name: string) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  await b('Review').click();
  await expect(dialog).toContainText('country and state or province');
  await expect(dialog).toContainText('30 days');
  expect(posts).toEqual([]);
  await b('Share all').click();
  await expect(b('Privacy & diagnostics')).toBeFocused();
  await page.reload();
  await b('Privacy & diagnostics').click();
  await expect(dialog.getByRole('switch')).toHaveCount(0);
  await b('Customize').click();
  await expect(dialog.getByRole('switch', { checked: true })).toHaveCount(3);
  await dialog
    .getByRole('switch', { name: 'Share approximate location' })
    .click();
  await b('Done').click();
  await page.reload();
  await b('Privacy & diagnostics').click();
  await b('Customize').click();
  await expect(dialog.getByRole('switch', { checked: true })).toHaveCount(2);
  await expect(
    dialog.getByRole('switch', { name: 'Share approximate location' }),
  ).not.toBeChecked();
  await b('Stop sharing').click();
  await page.reload();
  await b('Privacy & diagnostics').click();
  await b('Customize').click();
  await expect(dialog.getByRole('switch', { checked: true })).toHaveCount(0);
  expect(posts.every((body) => body.includes('scratchtree.location'))).toBe(
    true,
  );
});
test('declining inside Review dismisses the invitation without opting in', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const b = (name: string) => page.getByRole('button', { name, exact: true });
  await b('Review').click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'No thanks' })
    .click();
  await expect(b('Privacy & diagnostics')).toBeFocused();
  await page.reload();
  await b('Privacy & diagnostics').click();
  await expect(b('Review')).toHaveCount(0);
  await b('Customize').click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
});
