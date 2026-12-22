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
let directory: string;

function build(value: string) {
  execFileSync(
    process.execPath,
    ['scripts/build-payment-links.mjs', directory],
    {
      env: { PADDLE_SANDBOX_CLIENT_TOKEN: value },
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

async function intercept(page: Page, blocked = false) {
  build(token);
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
      url.origin === new URL(base).origin &&
      ['/pay/', '/pay/link.js', '/pay/link.css'].includes(url.pathname)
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
  await intercept(page, true);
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
