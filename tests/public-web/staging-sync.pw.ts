import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const liveBuild = process.env.SCRATCHTREE_TEST_SYNC_PROFILE;
const database = liveBuild
  ? 'https://z9hvfxrwq.dexie.cloud'
  : process.env.SCRATCHTREE_STAGING_DATABASE_URL;
test.skip(
  !liveBuild && !process.env.SCRATCHTREE_TEST_STAGING_SYNC,
  'Requires an isolated sync-enabled browser artifact.',
);

test('a worker-controlled local editor contacts Dexie only after opt-in', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'Chromium can intercept worker requests.',
  );
  if (process.env.SCRATCHTREE_WEB_TEST_UPGRADE_BUILD)
    await context.request.post('/__test_release/b');
  const { endpoint, requests } = await observeOtp(context);
  const response = await page.goto('/');
  const policy = await response?.headerValue('content-security-policy');
  expect(policy).toContain("connect-src 'self'");
  await expect(page.getByText('Ready to reopen offline')).toBeVisible();
  expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(
    true,
  );
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.fill('Keep this draft through a cancelled sign-in.');
  await expect(page.getByText('Draft saved', { exact: true })).toBeAttached();
  expect(requests).toEqual([]);
  await requestAndCancelOtp(page);
  expect(requests).toContain(endpoint);
  await context.setOffline(true);
  await page.reload();
  await expect(composer).toHaveText(
    'Keep this draft through a cancelled sign-in.',
  );
});

test('a previously installed local shell upgrades in place before requesting OTP', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'Chromium can intercept worker requests.',
  );
  test.skip(
    !process.env.SCRATCHTREE_WEB_TEST_UPGRADE_BUILD,
    'Requires the previous local shell.',
  );
  test.skip(
    !!process.env.SCRATCHTREE_TEST_STAGE_TO_STAGE,
    'Requires the previous local-only shell.',
  );
  const { endpoint, requests } = await observeOtp(context);
  await context.request.post('/__test_release/a');
  const response = await page.goto('/');
  const policy = await response?.headerValue('content-security-policy');
  expect(policy).toContain("connect-src 'self'");
  await expect(page.getByText('Ready to reopen offline')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Sign in / sign up' }),
  ).toHaveCount(0);
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.fill('Draft from before this profile could sign in.');
  expect(requests).toEqual([]);
  await context.request.post('/__test_release/b');
  await page.getByRole('button', { name: 'Check for updates' }).click();
  await page.getByRole('button', { name: 'Apply update' }).click();
  await expect(composer).toHaveText(
    'Draft from before this profile could sign in.',
  );
  await requestAndCancelOtp(page);
  expect(requests).toContain(endpoint);
  await context.setOffline(true);
  await page.reload();
  await expect(composer).toHaveText(
    'Draft from before this profile could sign in.',
  );
});

test('an online editor retains its old network policy until it adopts the staged release', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'Chromium can intercept worker requests.',
  );
  test.skip(
    !process.env.SCRATCHTREE_TEST_STAGE_TO_STAGE,
    'Requires two staged network policies.',
  );
  const { codesSent } = await observeOtp(context);
  await context.request.post('/__test_release/a');
  const response = await page.goto('/');
  const policy = await response?.headerValue('content-security-policy');
  expect(policy).toContain("connect-src 'self'");
  await expect(page.getByText('Ready to reopen offline')).toBeVisible();
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  const release = page.locator('meta[name="scratchtree-release"]');
  const before = await release.getAttribute('content');
  await composer.fill(
    'Draft belongs to the same browser through the policy change.',
  );
  await context.request.post('/__test_release/b');
  await expect
    .poll(async () =>
      page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration('/');
        await registration?.update();
        return !!(registration?.waiting || registration?.installing);
      }),
    )
    .toBe(true);
  await requestAndCancelOtp(page);
  expect(codesSent()).toBe(1);

  await page.getByRole('button', { name: 'Check for updates' }).click();
  await page.getByRole('button', { name: 'Apply update' }).click();
  await expect(release).not.toHaveAttribute('content', before!);
  await expect(composer).toHaveText(
    'Draft belongs to the same browser through the policy change.',
  );
  await requestAndCancelOtp(page);
  expect(codesSent()).toBe(2);
  await context.setOffline(true);
  await page.reload();
  await expect(composer).toHaveText(
    'Draft belongs to the same browser through the policy change.',
  );
});

async function observeOtp(context: BrowserContext) {
  if (!database) throw Error('Set the disposable Dexie URL.');
  // Fail closed before navigation. Only loopback and the two intercepted,
  // synthetic SDK responses below are allowed in production-profile tests.
  if (liveBuild) {
    await context.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1'
        ? route.continue()
        : route.abort(),
    );
    await context.routeWebSocket('**/*', (socket) => socket.close());
  }
  const endpoint = new URL('/token', database).href;
  const requests: string[] = [];
  let successfulChallenges = 0;
  context.on('request', (request) => {
    if (!request.url().startsWith('http://127.0.0.1:'))
      requests.push(request.url());
  });
  await context.route(endpoint, async (route) => {
    const request = route.request();
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    expect(request.serviceWorker()).not.toBeNull();
    successfulChallenges++;
    expect(request.postDataJSON()).toMatchObject({
      grant_type: 'otp',
      intent: liveBuild === 'login' ? 'login' : 'register',
      email: 'synthetic@example.test',
    });
    await route.fulfill({
      status: 200,
      headers,
      json: { type: 'otp-sent', otp_id: 'synthetic-otp' },
    });
  });
  // Dexie logout finishes with an anonymous pull, including a cancelled OTP.
  await context.route(new URL('/sync', database).href, async (route) => {
    const request = route.request();
    const origin = await request.headerValue('origin');
    const headers = {
      'Access-Control-Allow-Origin':
        origin ??
        `http://127.0.0.1:${process.env.SCRATCHTREE_WEB_TEST_PORT ?? '4612'}`,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    await route.fulfill({
      headers,
      json: {
        dbId: 'synthetic',
        serverRevision: '1',
        schema: request.postDataJSON().schema,
        realms: [],
        inviteRealms: [],
        changes: [],
      },
    });
  });
  return { endpoint, requests, codesSent: () => successfulChallenges };
}

async function requestAndCancelOtp(page: Page) {
  const action = page.getByRole('button', {
    name: liveBuild === 'login' ? 'Sign in' : 'Sign in / sign up',
    exact: true,
  });
  await expect(action).toBeVisible();
  await action.click();
  const dialog = page.getByRole('dialog');
  await dialog
    .getByRole('textbox', { name: 'Email address' })
    .fill('synthetic@example.test');
  await dialog.getByRole('button', { name: 'Send code' }).click();
  await expect(
    dialog.getByRole('textbox', { name: 'Email code' }),
  ).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(action).toBeFocused();
}
