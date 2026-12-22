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

test('the live home page explains both products without opening checkout', async ({
  page,
}) => {
  const requests = await intercept(page, { live: true, site: liveBase });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(new URL('/?_ptxn=' + txn, liveBase).href);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Software subscriptions',
  );
  for (const [product, host, coverage, plans] of [
    [
      'Scratchtree',
      'scratchtree',
      'one person',
      [
        ['Standard', '2', '18'],
        ['Generous', '3', '20'],
      ],
    ],
    [
      'Our List',
      'our-list',
      'up to four people',
      [
        ['Standard', '2', '18'],
        ['Generous', '3', '20'],
      ],
    ],
  ] as const) {
    const section = page.getByRole('region', { name: product, exact: true });
    await expect(section).toContainText(coverage);
    for (const [plan, monthly, yearly] of plans) {
      await expect(section).toContainText(
        plan + ' US$' + monthly + ' per month or US$' + yearly + ' per year',
      );
    }
    for (const route of ['pricing', 'privacy', 'terms', 'refunds']) {
      await expect(
        section.getByRole('link', { name: new RegExp(route, 'i') }),
      ).toHaveAttribute(
        'href',
        'https://' + host + '.barbajoe.tech/' + route + '/',
      );
    }
  }
  await expect(page.getByRole('region', { name: 'Scratchtree' })).toContainText(
    'not yet available',
  );
  await expect(page.getByRole('region', { name: 'Our List' })).toContainText(
    'shopping list',
  );
  await expect(
    page.getByRole('link', { name: 'support@barbajoe.tech' }),
  ).toHaveAttribute('href', 'mailto:support@barbajoe.tech');
  await expect(page.locator('script, iframe, form')).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);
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
  await expect(
    page.getByRole('link', { name: 'support@barbajoe.tech' }),
  ).toBeVisible();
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

test('bare live payment path identifies both digital subscriptions and their prices without starting payment', async ({
  page,
}) => {
  const requests = await intercept(page, { live: true, site: liveBase });
  const productMarkup = readFileSync(join(directory, 'pay/index.html'), 'utf8');
  expect(productMarkup).toContain('<div id="products">');
  expect(productMarkup).toContain('Our List Household');
  expect(productMarkup).toContain('Scratchtree Sync');
  await page.setViewportSize({ width: 320, height: 640 });
  for (const path of [liveBase, new URL('/', liveBase).href]) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'Software subscriptions',
    );
    await expect(page.locator('main')).toContainText('cloud sync software');
    for (const product of ['Our List', 'Scratchtree']) {
      const area = page.getByRole('region', { name: product, exact: true });
      await expect(area).toContainText(
        'Standard US$2 per month or US$18 per year',
      );
      await expect(area).toContainText(
        'Generous US$3 per month or US$20 per year',
      );
      await expect(
        area.getByRole('link', { name: 'View ' + product }),
      ).toHaveAttribute(
        'href',
        product === 'Our List'
          ? 'https://our-list.barbajoe.tech/'
          : 'https://scratchtree.barbajoe.tech/',
      );
    }
    await expect(page.locator('main')).not.toContainText(
      /invalid|Enable JavaScript/,
    );
    await expect(page.locator('form,iframe')).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(320);
  }
  await page.goto(liveBase + '?_ptxn=invalid');
  await expect(page.getByRole('status')).toContainText('invalid');
  await expect(page.locator('body')).not.toContainText(/Our List|Scratchtree/);
  expect(requests).toEqual([]);
});

test.describe('static subscription information', () => {
  test.use({ javaScriptEnabled: false });
  test('shows both apps and prices even if scripts do not run', async ({
    page,
  }) => {
    const requests = await intercept(page, { live: true, site: liveBase });
    await page.goto(liveBase);
    await expect(page.getByRole('region', { name: 'Our List' })).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'Scratchtree' }),
    ).toBeVisible();
    await expect(
      page.getByText('US$2 per month or US$18 per year', { exact: false }),
    ).toHaveCount(2);
    expect(requests).toEqual([]);
  });
});
