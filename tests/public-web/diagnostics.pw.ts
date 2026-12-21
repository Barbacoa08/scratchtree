import { test, expect } from '@playwright/test';
test('offline editor offers local totals without analytics and keeps diagnostics outside backups', async ({
  page,
  context,
}) => {
  const outside: string[] = [];
  context.on('request', (r) => {
    if (new URL(r.url()).hostname !== '127.0.0.1') outside.push(r.url());
  });
  await page.goto('/');
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await expect(page.getByText('Ready to reopen offline')).toBeVisible();
  await context.setOffline(true);
  await page
    .getByRole('textbox', { name: 'New note Markdown' })
    .fill('Synthetic🌳');
  await button('Save note').click();
  await expect(page.getByText('Synthetic🌳', { exact: true })).toBeVisible();
  await button('Show Help & support').click();
  await button('Privacy & diagnostics').click();
  await button('Sharing preferences').click();
  await expect(page.getByRole('switch').first()).not.toBeChecked();
  await button('Overview').click();
  await button('Storage').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('13 B', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Estimated backup size')).toBeVisible();
  await button('Done').click();
  await page.reload();
  await expect(button('Privacy & diagnostics')).toBeVisible();
  expect(outside).toEqual([]);
  expect(
    await page.evaluate(() =>
      JSON.stringify(
        Object.entries(localStorage).filter(([k]) =>
          k.startsWith('scratchtree.diagnostics'),
        ),
      ),
    ),
  ).not.toContain('Synthetic');
});

test('installed editor sends classified failures and explicit feedback through separate routes', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium' ||
      process.env.SCRATCHTREE_HEALTH_DSN !==
        'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@o0.ingest.us.sentry.io/1' ||
      process.env.SCRATCHTREE_SUPPORT_DSN !==
        'https://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb@o0.ingest.us.sentry.io/2',
    'Requires intercepted synthetic projects and Chromium worker routing',
  );
  const posts: {
    path: string;
    body: string;
    headers: Record<string, string>;
  }[] = [];
  await context.route('https://**/*', async (route) => {
    const req = route.request();
    if (req.method() === 'POST')
      posts.push({
        path: new URL(req.url()).pathname,
        body: req.postData() ?? '',
        headers: await req.allHeaders(),
      });
    return route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*' },
      body: '{}',
    });
  });
  await page.goto('/');
  await expect(page.getByText('Ready to reopen offline')).toBeVisible();
  await page.reload();
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await button('Review').click();

  expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(
    true,
  );
  const fault = () =>
    page.evaluate(() => {
      console.warn('PRIVATE_CONSOLE');
      window.dispatchEvent(
        new ErrorEvent('error', {
          message: 'PRIVATE_EXCEPTION',
          error: new Error('PRIVATE_STACK'),
        }),
      );
    });
  await fault();
  expect(posts).toEqual([]);
  await page.getByRole('switch', { name: 'Share app health' }).click();
  await fault();
  await expect.poll(() => posts.length).toBe(1);
  await fault();
  await page.getByRole('switch', { name: 'Share app health' }).click();
  await button('Overview').click();
  await button('Contact support').click();
  await page.getByLabel('What happened?').fill('Synthetic support message');
  await button('Send message').click();
  await expect(page.getByText(/Report sent/)).toBeVisible();
  expect(posts.map((p) => p.path)).toEqual([
    '/api/1/envelope/',
    '/api/2/envelope/',
  ]);
  expect(posts[0].body).toContain('View failed');
  expect(posts[1].body).toContain('Synthetic support message');
  for (const post of posts) {
    expect(post.body).not.toMatch(/PRIVATE_|stacktrace|user_id|@|attachment/);
    expect(post.headers.cookie).toBeUndefined();
    expect(post.headers.referer).toBeUndefined();
  }
});

test('location alone uses the health project without linking device or report details', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium' ||
      process.env.SCRATCHTREE_SENTRY_LOCATION !== 'confirmed' ||
      process.env.SCRATCHTREE_HEALTH_DSN !==
        'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@o0.ingest.us.sentry.io/1',
    'Requires synthetic location project and Chromium worker routing',
  );
  const posts: {
    path: string;
    body: string;
    headers: Record<string, string>;
  }[] = [];
  await context.route('https://**/*', async (route) => {
    const req = route.request();
    if (req.method() === 'POST')
      posts.push({
        path: new URL(req.url()).pathname,
        body: req.postData() ?? '',
        headers: await req.allHeaders(),
      });
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*' },
      body: '{}',
    });
  });
  await page.goto('/');
  await expect(page.getByText('Ready to reopen offline')).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Review', exact: true }).click();

  const location = page.getByRole('switch', {
    name: 'Share approximate location',
  });
  await expect(location).not.toBeChecked();
  expect(posts).toEqual([]);
  await location.click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(1);

  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0].path).toBe('/api/1/envelope/');
  expect(posts[0].body).toContain('scratchtree.location');
  expect(posts[0].body).not.toMatch(
    /tags|release|account|email|user_id|arch|web|health|storage|attachment|note/i,
  );
  expect(posts[0].headers.cookie).toBeUndefined();
  expect(posts[0].headers.referer).toBeUndefined();
  await location.click();
  await page.reload();
  await page.getByRole('button', { name: 'Show Help & support' }).click();
  await page.getByRole('button', { name: 'Privacy & diagnostics' }).click();
  await page.getByRole('button', { name: 'Sharing preferences' }).click();
  await expect(location).not.toBeChecked();
  expect(posts).toHaveLength(1);
});
