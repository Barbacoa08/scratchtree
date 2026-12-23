import { expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = 'https://pay.example.invalid/pay/';
const script = 'https://cdn.paddle.com/paddle/v2/paddle.js';
const txn = 'txn_' + '1'.repeat(26);
const token = 'test_' + 'a'.repeat(27);
const liveToken = 'live_' + 'b'.repeat(27);
const liveBase = 'https://pay.barbajoe.tech/pay/';
let directory: string;

function build(value: string, live = false) {
  execFileSync(
    process.execPath,
    ['scripts/build-payment-links.mjs', directory, ...(live ? ['--live'] : [])],
    {
      env: live
        ? { PADDLE_LIVE_CLIENT_TOKEN: value }
        : { PADDLE_SANDBOX_CLIENT_TOKEN: value },
      stdio: 'pipe',
    },
  );
}
test.beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'payment-link-'));
});
test.afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
});

test('payment link build excludes live credentials and server keys', () => {
  for (const value of [
    '',
    'live_' + 'a'.repeat(27),
    'pdl_sdbx_apikey_fake',
    'test_"><script>',
  ])
    expect(() => build(value)).toThrow();
  build(token);
  expect(existsSync(join(directory, 'index.html'))).toBe(false);
  const policy = readFileSync(join(directory, '_headers'), 'utf8');
  for (const rule of [
    'Referrer-Policy: no-referrer',
    'Cache-Control: no-store',
    "frame-ancestors 'none'",
    "base-uri 'none'",
    'https://sandbox-buy.paddle.com',
  ])
    expect(policy).toContain(rule);
});

test('a preview build never mixes a payment page with an installed app', () => {
  const worker = join(directory, 'offline-worker.js');
  writeFileSync(worker, 'existing');
  expect(() => build(token)).toThrow();
  expect(readFileSync(worker, 'utf8')).toBe('existing');
  expect(existsSync(join(directory, 'pay'))).toBe(false);
});

async function intercept(
  page: Page,
  { blocked = false, live = false, site = base } = {},
) {
  build(live ? liveToken : token, live);
  const headers = Object.fromEntries(
    readFileSync(join(directory, '_headers'), 'utf8')
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => {
        const colon = line.indexOf(':');
        return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
      }),
  );
  const requests: string[] = [];
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (
      url.origin === new URL(site).origin &&
      ['/', '/pay/', '/pay/link.js', '/pay/link.css'].includes(url.pathname)
    )
      return route.fulfill({
        headers,
        path: join(
          directory,
          url.pathname,
          url.pathname.endsWith('/') ? 'index.html' : '',
        ),
      });
    requests.push(route.request().url());
    if (url.href !== script || blocked) return route.abort();
    return route.fulfill({
      contentType: 'application/javascript',
      body: `
 window.Paddle = {
   Environment:{set(value){window.mode=value}},
   Initialize({token,checkout,eventCallback}){
     window.notify=eventCallback;
     document.title=JSON.stringify([location.href,window.mode,token,checkout.settings]);
     eventCallback({name:'checkout.loaded',data:{transaction_id:'${txn}'}});
   }
 };`,
    });
  });
  return requests;
}

async function expectProducts(page: Page) {
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Software subscriptions & payments',
  );
  const bounds = await page.locator('main').evaluate((main) => {
    const { left, right, width } = main.getBoundingClientRect();
    return { left, right: document.documentElement.clientWidth - right, width };
  });
  expect(Math.min(bounds.left, bounds.right)).toBeGreaterThanOrEqual(12);
  expect(bounds.width).toBeLessThanOrEqual(960);
  await expect(page.locator('header')).toContainText(
    'shared billing page for Our List Household and Scratchtree Sync',
  );
  for (const [name, host, description, app, support] of [
    [
      'Our List Household',
      'our-list',
      'up to four people',
      'https://our-list.barbajoe.tech/',
      'settings',
    ],
    [
      'Scratchtree Sync',
      'scratchtree',
      'Scratchtree is a note-taking application. A subscription provides cloud storage and automatic synchronization of notes.',
      'https://app.scratchtree.barbajoe.tech/',
      'support',
    ],
  ]) {
    const section = page.getByRole('article', { name });
    await expect(section).toContainText(description);
    const icon = section.locator('img');
    await expect(icon).toHaveAttribute('src', /^data:image\//);
    await icon.evaluate((image: HTMLImageElement) => image.decode());
    await expect(section.getByRole('link', { name: /^Open / })).toHaveAttribute(
      'href',
      app,
    );
    for (const route of ['pricing', 'terms', 'privacy', 'refunds']) {
      await expect(
        section.getByRole('link', { name: new RegExp(route, 'i') }),
      ).toHaveAttribute(
        'href',
        'https://' + host + '.barbajoe.tech/' + route + '/',
      );
    }
    await expect(
      page.locator(
        'footer a[href="https://' + host + '.barbajoe.tech/' + support + '/"]',
      ),
    ).toBeVisible();
  }
  await expect(page.getByRole('link', { name: 'Download' })).toHaveAttribute(
    'href',
    'https://scratchtree.barbajoe.tech/',
  );
  const table = page.getByRole('table', { name: 'Subscription pricing' });
  await expect(
    table.getByRole('row', { name: /Standard/ }).getByRole('cell'),
  ).toHaveText(['US$2', 'US$18']);
  await expect(
    table.getByRole('row', { name: /Generous/ }).getByRole('cell'),
  ).toHaveText(['US$3', 'US$20']);
  await expect(
    page.locator('a[href^="mailto:"], form, iframe, button, [contenteditable]'),
  ).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(
    /coming soon|not yet available|support@|invalid|enable JavaScript/i,
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
}

test('the live home page explains both products without opening checkout', async ({
  page,
}) => {
  const requests = await intercept(page, { live: true, site: liveBase });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(new URL('/?_ptxn=' + txn, liveBase).href);
  await expectProducts(page);
  await expect(page.locator('script')).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('invalid or ambiguous links never load Paddle or an app session', async ({
  page,
}) => {
  const requests = await intercept(page);
  for (const query of [
    '',
    '?_ptxn=wrong',
    '?_ptxn=' + txn + '&_ptxn=' + txn,
    '?_ptxn=' + txn + '&_paction=unknown',
    '?_ptxn=' + txn + '&_paction=recovery&_paction=recovery',
  ]) {
    await page.goto(base + query);
    await expect(page.getByRole('status')).toContainText('invalid');
    expect(page.url()).toBe(base);
  }
  expect(requests).toEqual([]);
});

for (const recovery of [false, true])
  test(
    'one existing transaction opens without app data, recovery=' + recovery,
    async ({ page }) => {
      const requests = await intercept(page);
      const action = recovery ? '&_paction=recovery' : '';
      await page.goto(
        base +
          '?app=untrusted&_ptxn=%74' +
          txn.substring(1) +
          action +
          '&redirect=https://example.invalid/#private',
      );
      const status = page.getByRole('status');
      await expect(status).toContainText('opened');
      expect(JSON.parse(await page.title())).toEqual([
        base + '?_ptxn=' + txn + action,
        'sandbox',
        token,
        expect.objectContaining({
          variant: 'one-page',
          allowLogout: false,
          showAddDiscounts: false,
          displayMode: 'overlay',
        }),
      ]);
      expect(requests).toEqual([script]);
      await expect(page.locator('body')).not.toContainText(
        /Scratchtree|Our List|untrusted|private/,
      );
      await expect(
        page.getByText('Paddle Sandbox · No real charges'),
      ).toBeVisible();
      const event = async (name: string, id = txn) =>
        page.evaluate(
          ({ name, id }) =>
            (window as any).notify({ name, data: { transaction_id: id } }),
          { name, id },
        );
      await event('checkout.completed', 'txn_' + '2'.repeat(26));
      await expect(status).toContainText('opened');
      await event('checkout.completed');
      await event('checkout.closed');
      await expect(status).toContainText('submitted');
      await expect(status).not.toContainText(/paid|active/i);
    },
  );

test('blocked Paddle script leaves accessible recovery guidance', async ({
  page,
}) => {
  await intercept(page, { blocked: true });
  await page.goto(base + '?_ptxn=' + txn);
  await expect(page.getByRole('status')).toContainText('could not load');
  await expect(page.getByRole('link', { name: 'Get help' })).toBeVisible();
});

for (const [width, height] of [
  [1280, 720],
  [360, 640],
]) {
  test(`Paddle overlay fills the viewport for card verification at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await intercept(page);
    await page.goto(base + '?_ptxn=' + txn);
    await expect(page.getByRole('status')).toContainText('opened');
    await page.evaluate(() => {
      // Paddle's injected stylesheet can be blocked by the site's style policy.
      const overlay = document.createElement('iframe');
      overlay.className = 'paddle-frame paddle-frame-overlay';
      overlay.name = 'paddle_frame';
      document.body.append(overlay);
    });
    const overlay = page.locator('iframe[name=paddle_frame]');
    await expect(overlay).toHaveCSS('position', 'fixed');
    expect(await overlay.boundingBox()).toEqual({ x: 0, y: 0, width, height });
    const canReachStatus = () =>
      page.getByRole('status').evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return document.elementFromPoint(x + width / 2, y + height / 2) === el;
      });
    expect(await canReachStatus()).toBe(false);
    await overlay.evaluate((el) => el.remove());
    expect(await canReachStatus()).toBe(true);
  });
}

test('live payment build requires explicit mode, isolated output, and a public live token', () => {
  for (const value of [
    '',
    token,
    'pdl_live_apikey_fake',
    'live_short',
    liveToken + 'x',
    liveToken + '"',
  ]) {
    expect(() => build(value, true)).toThrow();
  }
  const run = (args: string[], extraEnv = {}) =>
    execFileSync(
      process.execPath,
      ['scripts/build-payment-links.mjs', ...args],
      {
        env: { PADDLE_LIVE_CLIENT_TOKEN: liveToken, ...extraEnv },
        stdio: 'pipe',
      },
    );
  expect(() => run([directory])).toThrow();
  expect(() => run(['--live'])).toThrow();
  expect(() =>
    run([directory, '--live'], { PADDLE_SANDBOX_CLIENT_TOKEN: token }),
  ).toThrow();
  build(liveToken, true);
  const policy = readFileSync(join(directory, '_headers'), 'utf8');
  expect(policy).toContain('frame-src https://buy.paddle.com;');
  expect(policy).toContain('https://api.paddle.com');
  expect(policy).not.toContain('sandbox-');
  expect(policy).not.toContain('unsafe-inline');
  expect(() => build(liveToken, true)).toThrow();
});

for (const recovery of [false, true]) {
  test(`production page uses only the existing live transaction, recovery=${recovery}`, async ({
    page,
  }) => {
    const requests = await intercept(page, { live: true, site: liveBase });
    const url =
      liveBase + '?_ptxn=' + txn + (recovery ? '&_paction=recovery' : '');
    await page.goto(url + '&paddle_env=sandbox&_penv=sandbox#discard');
    await expect(page.getByRole('status')).toContainText('opened');
    expect(JSON.parse(await page.title())).toEqual([
      url,
      null,
      liveToken,
      expect.objectContaining({ variant: 'one-page', displayMode: 'overlay' }),
    ]);
    expect(requests).toEqual([script]);
    await expect(page.locator('body')).not.toContainText(
      /sandbox|no real charges|Scratchtree|Our List/i,
    );
  });
}
for (const live of [true, false]) {
  test(`misrouted payment build never loads Paddle, live=${live}`, async ({
    page,
  }) => {
    const site = live ? base : liveBase;
    const requests = await intercept(page, { live, site });
    await page.goto(site + '?_ptxn=' + txn);
    await expect(page.getByRole('status')).toContainText('could not load');
    expect(requests).toEqual([]);
  });
}

for (const suffix of [
  '',
  '?source=review',
  '#help',
  '?utm_source=example#help',
]) {
  test(
    'informational live visit keeps the plans and avoids Paddle ' + suffix,
    async ({ page }) => {
      const requests = await intercept(page, { live: true, site: liveBase });
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto(liveBase + suffix);
      await expectProducts(page);
      await expect(page.locator('#payment-link')).toHaveCount(0);
      expect(requests).toEqual([]);
    },
  );
}

test('invalid live transactions and incomplete recovery requests cannot open checkout', async ({
  page,
}) => {
  const requests = await intercept(page, { live: true, site: liveBase });
  for (const suffix of [
    '?_ptxn=invalid',
    '?_ptxn=',
    '?_paction=recovery',
    '?_ptxn=' + txn + '&_ptxn=' + txn,
    '?_ptxn=' + txn + '&_paction=unknown',
  ]) {
    await page.goto(liveBase + suffix);
    await expect(page.getByRole('status')).toContainText('invalid');
    await expect(page.getByRole('link', { name: 'Get help' })).toHaveAttribute(
      'href',
      'https://pay.barbajoe.tech/#help',
    );
    await expect(page.locator('#products')).toHaveCount(0);
    expect(page.url()).toBe(liveBase);
  }
  expect(requests).toEqual([]);
});

test.describe('static subscription information', () => {
  test.use({ javaScriptEnabled: false });
  test('shows both apps and prices even if scripts do not run', async ({
    page,
  }) => {
    const requests = await intercept(page, { live: true, site: liveBase });
    await page.goto(liveBase);
    await expect(page.getByRole('article')).toHaveCount(2);
    await expect(
      page.getByRole('table', { name: 'Subscription pricing' }),
    ).toBeVisible();
    await expect(page.getByText(/enable JavaScript/)).toBeVisible();
    expect(requests).toEqual([]);
  });
});
