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
  await expect(dialog).not.toContainText(/Sentry|trial/i);
  await expect(dialog.getByRole('switch')).toHaveCount(3);
  await expect(button('Share all')).toHaveAccessibleDescription(/30 days/);
  const health = dialog.getByRole('switch', { name: 'Share app health' });
  const extended =
    process.env.SCRATCHTREE_SENTRY_RETENTION === 'trial-90' &&
    !!process.env.SCRATCHTREE_HEALTH_DSN;
  if (extended) {
    await expect(health).toBeEnabled();
    await expect(health).toHaveAccessibleDescription(/up to 90 days/i);
  } else await expect(health).not.toHaveAccessibleDescription(/90 days/);
  await expect(health).not.toBeChecked();
  await expect(health).toHaveAccessibleDescription(/30 days/i);
  await expect(health).toHaveAccessibleDescription(/take effect immediately/);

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
  await button('Show Help & support').click();
  await button('Start troubleshooting').press('Enter');
  await expect(button('Stop')).toBeFocused();
  await button('Stop').press('Space');
  await expect(dialog).toContainText('Session results');
  await button('Done').click();
  await expect(button('Start troubleshooting')).toBeFocused();
  await button('History').click();
  await button('Clear history').click();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(button('Clear history')).toBeFocused();
  await button('Clear history').click();
  await button('Confirm clear').click();
  await expect(
    dialog.getByRole('heading', { name: 'Troubleshooting sessions' }),
  ).toBeFocused();
  await button('Done').click();
  await button('Contact support').click();
  await expect(dialog.getByText('0 selected')).toBeVisible();
  await expect(dialog.getByText('No completed sessions yet.')).toBeVisible();
  // Both the selection count and the empty delivery status must be exposed.
  await expect(dialog.getByRole('status')).toHaveCount(2);
  await expect(button('Send message')).toHaveAccessibleDescription(
    extended ? /up to 90 days/i : /30 days/i,
  );
  await expect(dialog.getByRole('textbox')).toHaveCount(1);
  await dialog.getByRole('checkbox', { name: /like a reply/i }).check();
  await expect(dialog.getByRole('textbox')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(button('Contact support')).toBeVisible();
  await expect(button('Review')).toHaveCount(0);
  expect(sent).toEqual([]);
});
test('support sends only the checked sessions with an optional editable reply address', async ({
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
      status: req.method() === 'POST' && posts.length === 1 ? 503 : 200,
      headers: { 'access-control-allow-origin': '*' },
      body: '{}',
    });
  });
  await page.addInitScript(() => {
    const now = Date.now();
    localStorage.setItem(
      'scratchtree.diagnostics.v1.sessions',
      JSON.stringify(
        ['palette', 'groups', 'sidebar', 'dialog', 'help', 'trash', 'root']
          .map((action, i) => {
            const start = now - (i + 1) * 60000;
            return {
              start,
              end: start + 1000,
              total: 1,
              events: [{ at: start, action, input: 'keyboard' }],
            };
          })
          .reverse(),
      ),
    );
  });
  await page.goto('/?fixture&authFixture');
  const b = (name: string) => page.getByRole('button', { name, exact: true });
  await b('Review').click();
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
  await b('Show Help & support').click();
  await b('Start troubleshooting').click();
  const editor = page.getByRole('textbox', { name: 'New note Markdown' });
  await editor.fill('PRIVATE_SYNTHETIC_NOTE');
  await b('Save note').click();
  await expect(
    page.getByText('PRIVATE_SYNTHETIC_NOTE', { exact: true }),
  ).toBeVisible();
  await b('Stop').click();
  await b('Done').click();
  await b('Contact support').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('What happened?').fill('Synthetic report');
  const reply = dialog.getByRole('checkbox', { name: /like a reply/i });
  await reply.check();
  await expect(
    dialog.getByRole('textbox', { name: /Reply address/ }),
  ).toHaveValue('private@example.invalid');
  await dialog
    .getByRole('textbox', { name: /Reply address/ })
    .fill('reply@example.invalid');
  const choices = dialog.getByRole('group', {
    name: 'Include a troubleshooting session',
  });
  const rows = choices.getByRole('checkbox');
  await expect(rows).toHaveCount(8);
  await expect(dialog.getByText('0 selected')).toBeVisible();
  await rows.first().check();
  await rows.last().press('Space');
  await expect(rows.first()).toBeChecked();
  await expect(rows.last()).toBeChecked();
  await expect(dialog.getByText('2 selected')).toBeVisible();
  expect(posts).toHaveLength(0);
  await b('Send with sessions').click();
  await expect(b('Retry')).toBeVisible();
  await expect(choices.getByRole('checkbox', { checked: true })).toHaveCount(2);
  await b('Retry').click();
  await expect(dialog.getByText(/Report sent/)).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect(posts[0].url).toContain('/api/2/');
  expect(posts[0].body).toContain('New note saved');
  expect(posts[0].body).toContain('Opened Root');
  expect(posts[0].body).not.toContain('Opened Trash');
  expect(posts[0].body.match(/"type":"attachment"/g)).toHaveLength(2);
  expect(posts[0].body).toContain('troubleshooting-1.json');
  expect(posts[0].body).toContain('troubleshooting-2.json');
  await expect(dialog.getByText('0 selected')).toBeVisible();
  await expect(choices.getByRole('checkbox', { checked: true })).toHaveCount(0);
  expect(posts[0].body).toContain('reply@example.invalid');
  expect(posts[0].body).not.toMatch(
    /PRIVATE_|private@|user_id|breadcrumb|replay|stacktrace/,
  );
  await expect(reply).not.toBeChecked();
  await dialog.getByLabel('What happened?').fill('Another message');
  await reply.check();
  await reply.uncheck();
  await b('Send message').click();
  await expect.poll(() => posts.length).toBe(3);
  expect(posts[2].body).not.toMatch(/attachment|email|@/);
  await b('Done').click();
  await b('Sharing preferences').click();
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
  await b('Done').click();
  await expect(b('Show Help & support')).toBeFocused();
  await b('Show Help & support').click();
  await page.reload();
  await expect(dialog).toBeHidden();
  await b('Sharing preferences').click();
  await expect(dialog.getByRole('switch', { checked: true })).toHaveCount(3);
  await dialog
    .getByRole('switch', { name: 'Share approximate location' })
    .click();
  await b('Done').click();
  await page.reload();
  await b('Sharing preferences').click();
  await expect(dialog.getByRole('switch', { checked: true })).toHaveCount(2);
  await expect(
    dialog.getByRole('switch', { name: 'Share approximate location' }),
  ).not.toBeChecked();
  await b('Stop sharing').click();
  await page.reload();
  await b('Sharing preferences').click();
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
  await expect(b('Show Help & support')).toBeFocused();
  await b('Show Help & support').click();
  await page.reload();
  await expect(b('Review')).toHaveCount(0);
  await b('Sharing preferences').click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
});

test('Help is independent and remembers visibility alongside Details and groups', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.goto('/?fixture');
  const b = (name: string) => page.getByRole('button', { name, exact: true });
  const help = page.getByRole('complementary', { name: 'Help & support' });
  await expect(b('Show Help & support')).toBeVisible();
  await expect(help).toBeHidden();
  await expect(b('History')).toBeHidden();
  await b('Show open tabs').click();
  await b('Show Help & support').click();
  await page.reload();
  await expect(help).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Details and shortcuts' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Favorites and groups' }),
  ).toBeVisible();
  await expect(help.getByText('Move selected notes')).toHaveCount(0);
  await expect(
    page.getByText('Move selected notes', { exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 800, height: 600 });
  await expect(help).toBeHidden();
  await expect(b('Hide open tabs')).toBeVisible();
  await b('Show Help & support').click();
  await expect(b('Show open tabs')).toBeVisible();
  await b('Storage history').click();
  await expect(
    page.getByRole('heading', { name: 'Storage history' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(b('Storage history')).toBeFocused();
  await b('Hide Help & support').click();
  await expect(help).toBeHidden();
  await expect(b('Show open tabs')).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 800 });
  await expect(b('Show Details')).toBeVisible();
});

test('selected support rows fill the list and send labels stay centered', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const start = Date.now() - 60000;
    localStorage.setItem(
      'scratchtree.diagnostics.v1.sessions',
      JSON.stringify([
        {
          start,
          end: start + 1000,
          total: 1,
          events: [{ at: start, action: 'help', input: 'keyboard' }],
        },
      ]),
    );
  });
  await page.goto('/?fixture');
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await button('Show Help & support').click();
  await button('Contact support').click();
  const list = page.getByRole('group', {
    name: 'Include a troubleshooting session',
  });
  await list.getByRole('checkbox').check();
  const gap = await list.evaluate((el) => {
    const row = el.querySelector('label')!;
    return (
      el.getBoundingClientRect().right -
      el.clientLeft -
      row.getBoundingClientRect().right
    );
  });
  expect.soft(gap).toBeLessThanOrEqual(1);
  const offset = await button('Send with session').evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    const text = r.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return Math.abs(text.left + text.width / 2 - box.left - box.width / 2);
  });
  expect(offset).toBeLessThanOrEqual(1);
});

test('a session keeps running with Help closed and shows results without attaching them', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const b = (name: string) => page.getByRole('button', { name, exact: true });
  const help = page.getByRole('complementary', { name: 'Help & support' });
  await expect(b('Show Help & support')).toBeVisible();
  await b('Show Help & support').click();
  await b('Start troubleshooting').click();
  await b('Hide Help & support').click();
  await expect(b('Show Help & support')).toHaveAccessibleDescription(
    /in progress/,
  );
  await page
    .getByRole('textbox', { name: 'New note Markdown' })
    .fill('Synthetic timing example');
  await b('Save note').click();
  await expect(page.getByRole('article', { name: 'Saved note' })).toBeVisible();
  await b('Show Help & support').click();
  await expect(help).toContainText(/events? recorded/);
  await b('Stop').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('New note saved');
  await expect(dialog).not.toContainText('Synthetic timing example');
  await b('Start another session').click();
  await b('Stop').click();
  await expect(dialog).toContainText('No events were recorded');
  await b('Done').click();
  await expect(help).not.toContainText('complete');
  await b('Contact support').click();
  const group = dialog.getByRole('group', {
    name: 'Include a troubleshooting session',
  });
  const rows = group.getByRole('checkbox');
  await expect(
    dialog.getByRole('checkbox', { name: 'Include a troubleshooting session' }),
  ).toHaveCount(0);
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toBeEnabled();
  await expect(dialog.getByText('0 selected')).toBeVisible();
  const pos = await group.boundingBox();
  const reply = dialog.getByRole('checkbox', { name: /like a reply/i });
  const replyPos = await reply.boundingBox();
  await rows.first().check();
  await expect(dialog.getByText('1 selected')).toBeVisible();
  await expect(b('Send with session')).toBeVisible();
  await rows.last().check();
  await expect(rows.first()).toBeChecked();
  await expect(dialog.getByText('2 selected')).toBeVisible();
  expect(await group.boundingBox()).toEqual(pos);
  expect(await reply.boundingBox()).toEqual(replyPos);
  await rows.first().uncheck();
  await rows.last().uncheck();
  await expect(dialog.getByText('0 selected')).toBeVisible();
  await expect(b('Send message')).toBeVisible();
  await expect(dialog.locator('pre')).toHaveCount(0);
  await b('Done').click();
  await b('Start troubleshooting').click();
  await b('History').click();
  await dialog.getByRole('button', { name: /0 events$/ }).click();
  await expect(dialog).toContainText('A session is already running.');
  await expect(b('Start another session')).toHaveCount(0);
  await b('Done').click();
  await expect(b('Stop')).toBeVisible();
});

test('timeout while Help is closed offers review without stealing editor focus', async ({
  page,
}) => {
  await page.clock.install();
  await page.goto('/?fixture');
  const b = (name: string) => page.getByRole('button', { name, exact: true });
  await expect(b('Show Help & support')).toBeVisible();
  await b('Show Help & support').click();
  await b('Start troubleshooting').click();
  await b('Hide Help & support').click();
  const capture = page.getByRole('textbox', { name: 'New note Markdown' });
  await capture.focus();
  await page.clock.fastForward(901000);
  await expect(capture).toBeFocused();
  await b('Review results').click();
  await expect(page.getByRole('dialog')).toContainText('Session results');
  await b('Done').click();
  await b('Show Help & support').click();
  await expect(b('Start troubleshooting')).toBeVisible();
  await b('Start troubleshooting').click();
  await capture.focus();
  await page.clock.fastForward(901000);
  await expect(capture).toBeFocused();
  await expect(b('Review results')).toBeVisible();
  await page.clock.fastForward(8100);
  await expect(b('Review results')).toHaveCount(0);
});

test('Help stays still and records actual workspace changes without private text or keys', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1320, height: 720 });
  await page.goto('/?fixture');
  const b = (name: string) => page.getByRole('button', { name, exact: true });
  await b('Show Help & support').click();
  const help = page.locator('#workspace-help');
  await expect(help.locator('details')).toHaveCount(0);
  await expect(help).toContainText(/Scratchtree \d+\.\d+\.\d+/);
  const layout = () =>
    help
      .locator('button')
      .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()));
  const initial = await layout();
  await b('Start troubleshooting').click();
  expect(await layout()).toEqual(initial);
  for (const text of ['PRIVATE_TEST_1', 'PRIVATE_TEST_2']) {
    await page.getByRole('textbox', { name: 'New note Markdown' }).fill(text);
    await b('Save note').click();
    await expect(page.getByText(text, { exact: true })).toBeVisible();
  }
  await page.getByText('PRIVATE_TEST_1', { exact: true }).click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('l');
  await page
    .getByRole('dialog', { name: 'Assign color' })
    .getByRole('button', { name: 'Blue', exact: true })
    .click();
  await expect(page.locator('.color-palette')).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(
    page.getByRole('textbox', { name: 'New note Markdown' }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByText('PRIVATE_TEST_1', { exact: true })).toBeVisible();
  expect(await layout()).toEqual(initial);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem('scratchtree.diagnostics.v1.readings') ?? '[]',
          ).at(-1)?.notes,
      ),
    )
    .toBe(2);
  await b('Stop').click();
  const dlg = page.getByRole('dialog');
  for (const name of [
    'Keyboard · Selected a note',
    'Pointer · Note color changed',
    'Keyboard · Entered selected note, turning it into a tree',
    'Left empty tree',
    'Focus moved to composer',
  ])
    await expect(dlg).toContainText(name);
  await expect(dlg).not.toContainText(
    /PRIVATE_TEST|ArrowDown|ArrowRight|ArrowLeft/,
  );
  expect((await dlg.boundingBox())!.height).toBeLessThanOrEqual(576);
  await b('Done').click();
  expect(await layout()).toEqual(initial);
  await b('Storage history').click();
  await expect(dlg).toContainText('Total notes');
  await expect(dlg).not.toContainText('Characters');
  await b('7 days ago').click();
  await expect(dlg).toContainText('No totals');
  await b('Done').click();
  await page.addStyleTag({ content: 'html {font-size: 150% !important}' });
  const enlarged = await layout();
  await b('Start troubleshooting').click();
  expect(await layout()).toEqual(enlarged);
  await b('Stop').click();
  await b('Done').click();
  expect(await layout()).toEqual(enlarged);
});

test('History jumps between retained problems without scrolling the results controls', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.addInitScript(() => {
    const start = Date.now() - 820000;
    const events = Array.from({ length: 500 }, (_, i) => ({
      at: start + (i + 38) * 1500,
      ...(i === 402
        ? { code: 'saveFailed' }
        : i === 403
          ? { code: 'recovered' }
          : i === 5
            ? { code: 'edit', duration: 3 }
            : i % 2
              ? { action: 'note', input: 'keyboard' }
              : { action: 'composer', input: 'pointer' }),
    }));
    localStorage.setItem(
      'scratchtree.diagnostics.v1.sessions',
      JSON.stringify([{ start, events, total: 537, end: start + 810000 }]),
    );
  });

  await page.goto('/?fixture');
  const b = (name: string | RegExp) =>
    page.getByRole('button', { name, exact: true });
  await b('No thanks').click();
  await b('Show Help & support').click();
  await b('History').click();
  await b(/537 events/).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('first 37');
  expect((await dialog.boundingBox())!.height).toBeLessThanOrEqual(480);
  const current = dialog.locator('li[aria-current=true]');
  await b(/1 error/).press('Enter');
  await expect(current).toContainText('Error');
  await expect(current).toBeInViewport();
  for (const edge of ['left', 'right', 'bottom']) {
    await expect(current).toHaveCSS(`border-${edge}-width`, '0px');
  }
  await expect(current).toHaveCSS('box-shadow', 'none');
  await expect(dialog.getByText('Local writes recovered')).toBeInViewport();
  await b(/1 warning/).click();
  await expect(current).toContainText('Slow save');
  await expect(current).toBeInViewport();
  await expect(b('Start another session')).toBeInViewport();
  await page.setViewportSize({ width: 800, height: 375 });
  expect((await dialog.boundingBox())!.height).toBeLessThanOrEqual(300);
  const restart = b('Start another session');
  const rect = await restart.boundingBox();
  await b(/1 error/).click();
  await expect(current).toContainText('Error');
  await expect(current).toBeInViewport();
  await b(/1 warning/).press('Enter');
  await expect(current).toContainText('Slow save');
  await expect(current).toBeInViewport();
  await expect(b('Done')).toBeInViewport();
  await expect(restart).toBeInViewport();
  expect(await restart.boundingBox()).toEqual(rect);
  expect((await dialog.boundingBox())!.y).toBe(32);
  await dialog.getByRole('button', { name: /History/ }).click();
  await expect(dialog).toHaveAccessibleName('History');
  await expect(
    dialog.getByRole('heading', { name: 'Troubleshooting sessions' }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(b('History')).toBeFocused();
  await expect(dialog).toBeHidden();
});

test('navigation remembers keyboard input through a delayed checkpoint and subsequent pointer use', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const b = (name: string) => page.getByRole('button', { name, exact: true });
  await b('Show Help & support').click();
  const capture = page.getByRole('textbox', { name: 'New note Markdown' });
  await capture.fill('A saved note');
  await b('Save note').click();
  await b('Start troubleshooting').click();
  await page.evaluate(() => (window as any).__test.delayCheckpoint());
  await capture.fill('A pending draft');
  await page.getByText('A saved note', { exact: true }).click();
  await page.keyboard.press('ArrowRight');
  await page.getByRole('searchbox').click();
  await page.evaluate(() => (window as any).__test.releaseCheckpoint());
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__test.controller.state.ownerId),
    )
    .toBeTruthy();
  await b('Stop').click();
  await expect(page.getByRole('dialog')).toContainText(
    'Keyboard · Entered selected note, turning it into a tree',
  );
});

test('Retry discards expired attachments and asks for review before sending the remaining session', async ({
  page,
}) => {
  test.skip(
    !process.env.SCRATCHTREE_HEALTH_DSN?.includes('@o0.ingest.us.sentry.io/'),
    'Requires synthetic endpoints',
  );
  const now = Date.now();
  await page.clock.setFixedTime(now);
  await page.addInitScript((now) => {
    const sessions = ['trash', 'root'].map((action, i) => {
      const start = now - (i === 0 ? 7 * 86400000 - 10000 : 10000);
      return {
        start,
        end: start + 1000,
        total: 1,
        events: [{ at: start, action, input: 'keyboard' }],
      };
    });
    localStorage.setItem(
      'scratchtree.diagnostics.v1.sessions',
      JSON.stringify(sessions),
    );
  }, now);
  const posts: string[] = [];
  await page.route('https://**/*', async (route) => {
    if (route.request().method() === 'POST')
      posts.push(route.request().postData() ?? '');
    await route.fulfill({
      status: posts.length === 1 ? 503 : 200,
      headers: { 'access-control-allow-origin': '*' },
      body: '{}',
    });
  });
  await page.goto('/?fixture');
  const b = (name: string) => page.getByRole('button', { name, exact: true });
  await b('No thanks').click();
  await b('Show Help & support').click();
  await b('Contact support').click();
  const message = page.getByLabel('What happened?');
  await message.fill('Synthetic problem');
  const rows = page
    .getByRole('group', { name: 'Include a troubleshooting session' })
    .getByRole('checkbox');
  await rows.first().check();
  await rows.last().check();
  await b('Send with sessions').click();
  await expect(b('Retry')).toBeVisible();
  await page.clock.setFixedTime(now + 20000);
  await b('Retry').click();
  await expect(
    page.getByText(/A selected session is no longer available/),
  ).toBeVisible();
  expect(posts).toHaveLength(1);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toBeChecked();
  await expect(message).toHaveValue('Synthetic problem');
  await b('Send with session').click();
  await expect(page.getByText(/Report sent/)).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toContain('Opened Root');
  expect(posts[1]).not.toContain('Opened Trash');
});

test('extended retention requires a new health opt-in before sending queued errors', async ({
  page,
}) => {
  test.skip(
    process.env.SCRATCHTREE_SENTRY_RETENTION !== 'trial-90' ||
      !process.env.SCRATCHTREE_HEALTH_DSN?.includes('@o0.ingest.us.sentry.io/'),
    'Requires synthetic extended-retention destinations',
  );
  const posts: string[] = [];
  await page.route('https://**/*', async (route) => {
    if (route.request().method() === 'POST') posts.push(route.request().url());
    await route.fulfill({ status: 200, body: '{}' });
  });
  await page.addInitScript(() => {
    const prefix = 'scratchtree.diagnostics.v1.';
    const grant = {
      enabled: true,
      generation: crypto.randomUUID(),
      due: Date.now() + 86_400_000,
    };
    localStorage.setItem(
      prefix + 'health',
      JSON.stringify({
        ...grant,
        notice: 'health-v3',
        pending: { open: Date.now() },
      }),
    );
    localStorage.setItem(prefix + 'storage', JSON.stringify(grant));
  });
  await page.goto('/?fixture');
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await expect(
    page.getByRole('switch', { name: 'Share app health' }),
  ).not.toBeChecked();
  await expect(
    page.getByRole('switch', { name: 'Share storage trends' }),
  ).toBeChecked();
  expect(
    await page.evaluate(() =>
      localStorage.getItem('scratchtree.diagnostics.v1.health'),
    ),
  ).toBeNull();
  expect(posts).toEqual([]);
});

for (const colorScheme of ['light', 'dark'] as const)
  test(
    'sync timeline contrast and keyboard jumps in ' + colorScheme,
    async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 800, height: 600 });
      await page.addInitScript(() => {
        const start = Date.now() - 60000;
        const events = [
          'syncStarted',
          'syncSlow',
          'syncTimeout',
          'connectionLost',
          'syncRecovered',
        ].map((code, i) => ({ at: start + 1000 * i, code }));
        localStorage.setItem(
          'scratchtree.diagnostics.v1.sessions',
          JSON.stringify([
            { start, end: start + 10000, total: events.length, events },
          ]),
        );
      });
      await page.goto('/?fixture');
      const b = (name: string | RegExp) =>
        page.getByRole('button', { name, exact: true });
      for (const name of [
        'No thanks',
        'Show Help & support',
        'History',
        /5 events/,
      ])
        await b(name).click();
      const dialog = page.getByRole('dialog');
      const rows = dialog
        .getByRole('list', { name: 'Session events' })
        .locator('li');
      const current = dialog.locator('li[aria-current="true"]');
      const checkContrast = async () => {
        const ratios = await dialog
          .locator(
            'li:has(strong),li:has(strong) time,li.recovery,li.recovery time, .line button',
          )
          .evaluateAll((nodes) => {
            const c = document.createElement('canvas').getContext('2d')!;
            const luminance = (color: string) => {
              c.fillStyle = color;
              c.fillRect(0, 0, 1, 1);
              const [r, g, b] = Array.from(
                c.getImageData(0, 0, 1, 1).data,
                (n) => {
                  const v = n / 255;
                  return v <= 0.04045
                    ? v / 12.92
                    : ((v + 0.055) / 1.055) ** 2.4;
                },
              );
              return 0.2126 * r + 0.7152 * g + 0.0722 * b;
            };
            return nodes.map((el) => {
              const fg = luminance(getComputedStyle(el).color);
              const bg = luminance(
                getComputedStyle(el.closest('li') ?? el).backgroundColor,
              );
              return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
            });
          });
        expect(ratios.length).toBeGreaterThanOrEqual(10);
        expect(
          Math.min(...ratios),
          JSON.stringify(ratios),
        ).toBeGreaterThanOrEqual(7);
      };
      await expect(rows).toHaveCount(5);
      await expect(rows.nth(1)).toContainText('Warning · Slow sync', {
        timeout: 1000,
      });
      await expect(rows.nth(2)).toContainText('Error · Sync confirmation', {
        timeout: 1000,
      });
      await expect(b(/2 warnings/)).toBeVisible({ timeout: 2500 });
      await expect(b(/1 error/)).toBeVisible();
      await checkContrast();
      for (const [control, label] of [
        [/2 warnings/, 'Slow sync'],
        [/2 warnings/, 'Connection lost'],
        [/1 error/, 'timed out'],
        [/2 warnings/, 'Connection lost'],
      ] as const) {
        await b(control).press('Enter');
        await expect(current).toContainText(label);
        await expect(current).toHaveCSS('box-shadow', 'none');
        await expect(current).toBeInViewport();
        await expect(dialog.getByRole('status')).toContainText(label);
        await checkContrast();
      }
    },
  );

for (const expanded of [true, false])
  test(
    'Retry and the recorded outcome with Details ' +
      (expanded ? 'open' : 'closed'),
    async ({ page }) => {
      await page.setViewportSize({ width: 1400, height: 820 });
      await page.goto('/?fixture&authFixture');
      const b = (name: string | RegExp) =>
        page.getByRole('button', { name, exact: true });
      await b('No thanks').click();
      if (!expanded) await b('Hide Details').click();
      await b('Show Help & support').click();
      await b('Start troubleshooting').click();
      const update = (state: string, issue?: string, manual = false) =>
        page.evaluate((p) => (window as any).authUiFixture.setSync(p), {
          state,
          issue,
          attempt: { manual },
          pending: state === 'syncing',
          lastConfirmed: state === 'up-to-date' ? 103 : 100,
        });
      await update('syncing');
      await update('needs-sync', 'syncUnavailable');
      await b('Retry sync').press('Enter');
      await update('needs-sync', 'syncUnavailable', true);
      await update('syncing');
      await update('up-to-date');
      await b('Stop').click();
      const dialog = page.getByRole('dialog');
      await expect(b(/2 errors/)).toBeVisible();
      await expect(dialog.getByText(/Sync retry requested/)).toHaveCount(1);
      await expect(dialog.getByText(/Sync recovered/)).toHaveCount(1);
      await expect(dialog.getByText(/Sync service unavailable/)).toHaveCount(2);
    },
  );

test('Help opens four full-width destinations directly and restores each trigger', async ({
  page,
}) => {
  await page.goto('/?fixture');
  await page.getByRole('button', { name: 'Show Help & support' }).click();
  const help = page.locator('#workspace-help');
  const names = [
    'Sharing preferences',
    'History',
    'Storage history',
    'Contact support',
  ];
  await expect(
    help.getByRole('heading', { name: 'Privacy & diagnostics' }),
  ).toBeVisible();
  const start = await help
    .getByRole('button', { name: 'Start troubleshooting' })
    .boundingBox();
  const buttons = help.getByRole('button');
  await expect(buttons).toHaveCount(5);
  for (const [index, name] of names.entries()) {
    const button = buttons.nth(index + 1);
    await expect(button).toHaveAccessibleName(name);
    const bounds = (await button.boundingBox())!;
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    expect(bounds.width).toBe(start!.width);
    await button.click({ position: { x: 4, y: 4 } });
    const dialog = page.getByRole('dialog', { name, exact: true });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole('heading', { name, exact: true }),
    ).toHaveCount(1);
    await expect(dialog.getByRole('button', { name: 'Overview' })).toHaveCount(
      0,
    );
    await expect(dialog.getByRole('button', { name: 'Done' })).toBeFocused();
    const box = (await dialog.boundingBox())!;
    expect(box.y).toBe(32);
    expect(box.height).toBeLessThanOrEqual(
      page.viewportSize()!.height * 0.8 + 1,
    );
    if (index % 2) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(button).toBeFocused();
  }
});

test('Sharing stays anchored when resizing, with reachable controls in a short window', async ({
  page,
}) => {
  await page.goto('/?fixture');
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  const dialog = page.getByRole('dialog');
  for (const height of [920, 500, 375]) {
    await page.setViewportSize({ width: 800, height });
    const box = (await dialog.boundingBox())!;
    expect(box.y).toBe(32);
    expect(box.height).toBeLessThanOrEqual(height * 0.8 + 1);
    expect(Math.abs(box.x + box.width / 2 - 400)).toBeLessThan(1);
    await expect(dialog.getByRole('button', { name: 'Done' })).toBeInViewport();
    await expect(
      dialog.getByRole('button', { name: 'Share all' }),
    ).toBeInViewport();
    const last = dialog.getByRole('switch').last();
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    await expect(dialog.getByRole('button', { name: 'Done' })).toBeInViewport();
  }
});
