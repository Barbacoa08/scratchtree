import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const payment = 'https://payment.example.invalid/payments/';
const session = {
  email: 'writer@example.invalid',
  checkoutId: 'first-tab',
  amount: 200,
  interval: 'month',
  transactionId: 'synthetic',
  clientToken: 'test_fixture',
  remainingMs: 60000,
};
for (const scenario of [
  'clear',
  'retry',
  'changed',
  'deadline',
  'clear-open',
  'deferred',
  'date-changed',
  'cutoff-changed',
  'billing location',
  'other tab',
  'prepare failed',
] as const)
  test('Paddle rechecks before launch — ' + scenario, async ({ page }) => {
    if (scenario === 'deadline') await page.clock.install();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const deleted = Promise.withResolvers<void>();
    const pending = [
      'billing location',
      'other tab',
      'prepare failed',
    ].includes(scenario);
    const early =
      pending ||
      ['deferred', 'date-changed', 'cutoff-changed'].includes(scenario);
    const terms = early
      ? {
          ...session,
          mode: 'deferred',
          checkoutId: 'first-tab',
          firstChargeAt: '2027-02-01T16:00:00Z',
          cancelBefore: '2027-02-01T15:30:00Z',
          dueTodayCents: 0,
        }
      : session;
    let gets = 0,
      submissions = 0,
      loads = 0;
    await page.route('**/*', async (r) => {
      const request = r.request();
      const url = request.url();
      if (url === payment || url === payment + 'payment.js')
        return r.fulfill({
          body: readFileSync(
            'deploy/account/public/payments/' +
              (url === payment ? 'index.html' : 'payment.js'),
          ),
          contentType: url === payment ? 'text/html' : 'application/javascript',
        });
      if (url === 'https://cdn.paddle.com/paddle/v2/paddle.js') {
        loads++;
        return r.fulfill({
          contentType: 'application/javascript',
          body: 'window.Paddle={Environment:{set(){}},Initialize(o){window.submitted=o.eventCallback},Checkout:{open(p){document.title=p.settings.variant||"opened"},close(){document.title="closed"}}}',
        });
      }
      if (url !== payment + 'session') return r.abort();
      if (request.method() === 'DELETE') {
        expect(request.headers()['x-checkout-id']).toBe('first-tab');
        await deleted.promise;
        return r.fulfill({ json: { cleared: true } });
      }
      if (request.method() === 'POST') {
        if (scenario === 'clear') {
          expect(request.postDataJSON()).toMatchObject({
            handoff: expect.any(String),
          });
          return r.fulfill({
            status: 409,
            json: { error: 'Link already used.' },
          });
        }
        submissions++;
        expect(request.postDataJSON()).toEqual({
          action: 'prepare',
          checkoutId: 'first-tab',
          country: 'US',
          postalCode: submissions === 2 ? '01001' : '60601',
        });
        if (scenario === 'billing location' && submissions === 1)
          return r.fulfill({
            status: 400,
            json: { error: 'Check both fields and try again.' },
          });
        if (scenario === 'other tab')
          return r.fulfill({ json: { ...terms, checkoutId: 'second-tab' } });
        if (scenario === 'prepare failed')
          return r.fulfill({ status: 503, json: { error: 'Unavailable' } });
        return r.fulfill({ json: terms });
      }
      if (pending && !gets) {
        gets++;
        return r.fulfill({ json: { ...terms, transactionId: undefined } });
      }
      if (++gets === 2) {
        started.resolve();
        await release.promise;
        if (scenario === 'retry')
          return r.fulfill({ status: 503, json: { error: 'Retry' } });
        if (scenario === 'date-changed')
          return r.fulfill({
            json: { ...terms, firstChargeAt: '2027-02-02T16:00:00Z' },
          });
        if (scenario === 'cutoff-changed')
          return r.fulfill({
            json: { ...terms, cancelBefore: '2027-02-01T14:30:00Z' },
          });
        if (scenario === 'changed')
          return r.fulfill({ json: { ...session, transactionId: 'other' } });
      }
      return r.fulfill({ json: terms });
    });
    await page.goto(payment);
    const checkout = page.getByRole('button', {
      name: early ? 'Add payment method in Paddle' : 'Continue to Paddle',
    });
    if (early) {
      await expect(page.getByText(/\$0.00 USD today/)).toBeVisible();
      await expect(page.getByText(/To avoid your first payment/)).toContainText(
        'Paddle locks changes 30 minutes before billing',
      );
    }
    const country = page.getByLabel(/Billing country/);
    if (pending) {
      await country.fill('us');
      await checkout.click();
      await expect(page.getByLabel(/Postal code/)).toBeFocused();
      expect(submissions).toBe(0);
      expect(loads).toBe(0);
      await page.getByLabel(/Postal code/).fill('60601');
      await page.keyboard.press('Enter');
      if (scenario === 'billing location') {
        await expect(country).toBeFocused();
        await expect(page.getByRole('status')).toContainText(
          'Check both fields',
        );
        expect(loads).toBe(0);
        await page.getByLabel(/Postal code/).fill('01001');
        await checkout.click();
      }
      await expect(country).toHaveCount(0);
      expect(submissions).toBe(scenario === 'billing location' ? 2 : 1);
      if (scenario !== 'billing location') {
        await expect(page.getByRole('status')).toContainText(
          'refresh your account',
        );
        expect(loads).toBe(0);
        await expect(checkout).toBeHidden();
        return;
      }
    } else {
      await expect(country).toBeHidden();
      await checkout.click();
    }
    await started.promise;
    if (scenario === 'clear')
      await page.getByRole('button', { name: 'Clear this checkout' }).click();
    release.resolve();
    if (scenario === 'deferred' || scenario === 'billing location') {
      await expect(page).toHaveTitle('one-page');
      await page.evaluate(() =>
        (window as any).submitted({ name: 'checkout.completed' }),
      );
      await expect(page.getByRole('status')).toContainText(
        'Payment method submitted',
      );
      await expect(checkout).toBeHidden();
    } else if (scenario === 'deadline') {
      await expect(page).toHaveTitle('opened');
      await page.clock.fastForward(61000);
      await expect(page).toHaveTitle('closed');
      await expect(checkout).toBeHidden();
    } else if (scenario === 'clear-open') {
      await expect(page).toHaveTitle('opened');
      await page.getByRole('button', { name: 'Clear this checkout' }).click();
      await expect(page).toHaveTitle('closed');
      deleted.resolve();
      await expect(page.getByRole('status')).toContainText('cleared');
    } else if (scenario === 'retry') {
      await expect(page.getByRole('status')).toContainText('Try again');
      await checkout.click();
      await expect(page).toHaveTitle('opened');
    } else {
      await expect(checkout).toBeHidden();
      deleted.resolve();
      if (scenario === 'clear') {
        await expect(page.getByRole('status')).toContainText('cleared');
        await page.goto(payment + '#' + 'a'.repeat(43) + '.' + 'b'.repeat(43));
        await expect(page.getByRole('status')).toContainText(
          'Link already used.',
        );
        await expect(
          page.getByRole('button', { name: 'Clear this checkout' }),
        ).toBeHidden();
        expect(page.url()).toBe(payment);
      }
      await expect(page).not.toHaveTitle('opened');
    }
  });

test('a Paddle link cannot resume a different Scratchtree checkout, even on reload', async ({
  page,
}) => {
  let sessions = 0;
  const external: string[] = [];
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(payment).origin) {
      if (url.pathname === '/payments/session') {
        sessions++;
        return route.fulfill({ json: session });
      }
      if (
        [
          '/payments/',
          '/payments/payment.js',
          '/payments/payment.css',
        ].includes(url.pathname)
      )
        return route.fulfill({
          path:
            'deploy/account/public' +
            url.pathname +
            (url.pathname.endsWith('/') ? 'index.html' : ''),
        });
    }
    external.push(url.origin);
    return route.abort();
  });
  const id = 'txn_' + '1'.repeat(26);
  for (const query of [
    '?_ptxn=' + id,
    '?_paction=recovery',
    '?_ptxn=' + id + '&_paction=recovery',
    '?%5Fptxn=' +
      id +
      '&_ptxn=duplicate#' +
      'a'.repeat(43) +
      '.' +
      'b'.repeat(43),
  ]) {
    await page.goto(payment + query);
    for (let load = 0; load < 2; load++) {
      if (load) await page.reload();
      await expect(page.getByRole('status')).toContainText(
        'Help & support → Account & plan',
      );
      await expect(page.getByRole('status')).toContainText('Sync account');
      await expect(page.getByText(session.email)).toHaveCount(0);
      await expect(page.locator('#checkout')).toBeHidden();
      expect(page.url()).not.toContain(id);
      expect(new URL(page.url()).hash).toBe('');
      expect(sessions).toBe(0);
      expect(external).toEqual([]);
    }
  }
  await page.goto(payment);
  await expect(page.getByText(session.email)).toBeVisible();
  expect(sessions).toBe(1);
});

for (const [width, height] of [
  [1280, 720],
  [360, 640],
]) {
  test(`Scratchtree checkout covers the viewport and releases it at ${width}px`, async ({
    page,
  }) => {
    const root = 'deploy/account/public/';
    const policy = readFileSync(root + '_headers', 'utf8')
      .split('\n')
      .find((line) => line.trim().startsWith('Content-Security-Policy:'));
    if (!policy) throw Error('Missing checkout content security policy.');
    await page.setViewportSize({ width, height });
    await page.route('**/*', async (route) => {
      const url = route.request().url();
      if (url === payment)
        return route.fulfill({
          path: root + 'payments/index.html',
          headers: {
            'Content-Security-Policy': policy
              .slice(policy.indexOf(':') + 1)
              .trim(),
          },
        });
      for (const file of ['payment.js', 'payment.css'])
        if (url === payment + file)
          return route.fulfill({ path: root + 'payments/' + file });
      if (url === payment + 'session') return route.fulfill({ json: session });
      if (url === 'https://cdn.paddle.com/paddle/v2/paddle.js')
        return route.fulfill({
          contentType: 'application/javascript',
          body: `
            window.Paddle = {
              Environment: { set() {} },
              Initialize() {},
              Checkout: {
                open() {
                  const frame = document.createElement('iframe');
                  frame.className = 'paddle-frame paddle-frame-overlay';
                  document.body.append(frame);
                },
                close() { document.querySelector('iframe').remove() }
              }
            }
          `,
        });
      return route.abort();
    });
    await page.clock.install();
    await page.goto(payment);
    const checkout = page.getByRole('button', { name: 'Continue to Paddle' });
    await checkout.click();
    const frame = page.locator('iframe.paddle-frame-overlay');
    await expect(frame).toBeVisible();
    expect(await frame.boundingBox()).toEqual({ x: 0, y: 0, width, height });
    const clear = page.getByRole('button', { name: 'Clear this checkout' });
    const reachable = () =>
      clear.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return document.elementFromPoint(x + width / 2, y + height / 2) === el;
      });
    expect(await reachable()).toBe(false);
    await page.clock.fastForward(session.remainingMs + 1000);
    await expect(frame).toHaveCount(0);
    await expect(page.getByRole('status')).toContainText('Checkout expired');
    expect(await reachable()).toBe(true);
  });
}
test.describe('production checkout', () => {
  let root: string;
  test.beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'scratchtree-checkout-'));
    execFileSync(
      process.execPath,
      [
        'scripts/build-account-site.mjs',
        '--live',
        '--output',
        join(root, 'site'),
      ],
      {
        env: {
          PATH: process.env.PATH,
          SCRATCHTREE_PADDLE_LIVE_CLIENT_TOKEN: 'live_' + 'b'.repeat(27),
        },
      },
    );
  });
  test.afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });
  for (const scenario of [
    'live',
    'wrong-host',
    'wrong-token',
    'sandbox-on-live',
  ] as const)
    test('isolation — ' + scenario, async ({ page }) => {
      const url =
        scenario === 'wrong-host'
          ? payment
          : 'https://scratchtree.barbajoe.tech/payments/';
      const clientToken =
        scenario === 'wrong-token' ? 'test_fixture' : 'live_' + 'a'.repeat(27);
      const calls: string[] = [];
      await page.route('**/*', async (r) => {
        const dest = r.request().url();
        if (dest === url) {
          const base =
            scenario === 'sandbox-on-live'
              ? 'deploy/account/public'
              : join(root, 'site');
          const csp = readFileSync(join(base, '_headers'), 'utf8').match(
            /Content-Security-Policy: (.+)/,
          )?.[1];
          if (!csp) throw Error('Missing checkout CSP');
          return r.fulfill({
            path: join(base, 'payments/index.html'),
            contentType: 'text/html',
            headers: { 'Content-Security-Policy': csp },
          });
        }
        if (dest === url + 'payment.js')
          return r.fulfill({ path: join(root, 'site/payments/payment.js') });
        if (dest === url + 'session') {
          calls.push('session');
          return r.fulfill({ json: { ...session, clientToken } });
        }
        if (dest === 'https://cdn.paddle.com/paddle/v2/paddle.js') {
          calls.push('Paddle');
          return r.fulfill({
            contentType: 'application/javascript',
            body: 'window.Paddle={Initialize(o){if(!o.token.startsWith("live_"))throw Error()},Checkout:{open(){document.title="opened"},close(){}}}',
          });
        }
        return r.abort();
      });
      await page.goto(url);
      if (scenario === 'live') {
        await page
          .getByRole('button', { name: 'Continue to Paddle' })
          .click({ timeout: 3000 });
        await expect(page).toHaveTitle('opened');
        expect(calls).toEqual(['session', 'Paddle', 'session']);
      } else {
        await expect(page.getByRole('status')).toContainText('unavailable');
        expect(calls).toEqual(scenario === 'wrong-token' ? ['session'] : []);
        await expect(page.locator('#purchase')).toBeHidden();
      }
    });
});
