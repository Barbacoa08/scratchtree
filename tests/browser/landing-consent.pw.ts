import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const origin = 'https://scratchtree.barbajoe.tech';
const alias = 'https://scratchtree.netlify.app';
const key = '0'.repeat(32);
const host = 'o4512625337434112.ingest.us.sentry.io';
const project = '4512625356111872';
const endpoint = `https://${host}/api/${project}/envelope/?sentry_key=${key}&sentry_version=7`;
const configured = {
  ...process.env,
  CONTEXT: 'production',
  SCRATCHTREE_LANDING_HEALTH_DSN: `https://${key}@${host}/${project}`,
};
let folder: string;
let messages: string[];
let unexpected: string[];

test.beforeAll(() => {
  folder = mkdtempSync('.projects/landing-consent-');
  execFileSync(
    process.execPath,
    ['website/build.mjs', '--output', join(folder, 'dist')],
    { env: configured },
  );
});
test.afterAll(() => {
  if (folder) rmSync(folder, { recursive: true, force: true });
});

test.beforeEach(async ({ context }) => {
  messages = [];
  unexpected = [];
  const policy = /^\/\n  Content-Security-Policy: (.+)$/m.exec(
    readFileSync(join(folder, 'dist', '_headers'), 'utf8'),
  )![1];
  await context.route('**/*', async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (req.url() === endpoint && req.method() === 'POST') {
      const headers = await req.allHeaders();
      if (headers.cookie || headers.referer || headers.authorization)
        unexpected.push('identifying header');
      messages.push(req.postData() ?? '');
      return route.fulfill({
        body: '{}',
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    }
    if (
      [origin, alias, 'https://abc123--scratchtree.netlify.app'].includes(
        url.origin,
      ) &&
      req.method() === 'GET'
    ) {
      return route.fulfill({
        path: join(
          folder,
          'dist',
          url.pathname === '/' ? 'index.html' : url.pathname,
        ),
        headers: {
          'Content-Security-Policy': policy,
          'Referrer-Policy': 'no-referrer',
        },
      });
    }
    unexpected.push(req.url());
    await route.abort();
  });
});
test.afterEach(() => {
  expect(unexpected).toEqual([]);
  for (const body of messages) {
    expect(body).not.toMatch(
      /canary|https?:|@|stacktrace|breadcrumb|cookie|referrer|user_id|trace_metric|feedback|replay|screenshot/i,
    );
  }
});
function records() {
  return messages.map((body) => {
    const [header, item, payload] = body
      .split('\n')
      .map((line) => JSON.parse(line));
    const trace = expect.stringMatching(/^[a-f0-9]{32}$/);
    const browser = expect.stringMatching(
      /^(Chromium|Edge|Firefox|Safari|Other)$/,
    );
    const os = expect.stringMatching(
      /^(Android|iOS|macOS|Windows|Linux|Other)$/,
    );
    if (item.type === 'event') {
      expect(header).toEqual({ event_id: trace });
      expect(item).toEqual({ type: 'event' });
      expect(payload).toEqual({
        event_id: header.event_id,
        timestamp: expect.any(Number),
        platform: 'other',
        level: 'error',
        message: 'Landing page error',
        fingerprint: ['scratchtree', 'landing'],
        tags: { category: 'landing', browser, os },
      });
      return payload.message;
    }
    expect(header).toEqual({ trace: { trace_id: trace, public_key: key } });
    expect(item).toEqual({
      type: 'span',
      item_count: 1,
      content_type: 'application/vnd.sentry.items.span.v2+json',
    });
    const [span] = payload.items;
    const timing = ['landing.load', 'landing.response'].includes(span.name);
    const location = span.name === 'landing.location';
    const operation =
      span.name === 'landing.load'
        ? 'pageload'
        : span.name === 'landing.view'
          ? 'navigation'
          : 'ui.interaction.click';
    const field = (value: unknown) => ({ type: 'string', value });
    const attributes = {
      'sentry.op': field(operation),
      ...(timing ? { browser: field(browser), os: field(os) } : {}),
    };
    expect(payload).toEqual({
      version: 2,
      ingest_settings: {
        infer_ip: location ? 'auto' : 'never',
        infer_user_agent: 'never',
      },
      items: [
        {
          name: expect.stringMatching(
            /^landing\.(load|response|view|web|mac|arch|location)$/,
          ),
          trace_id: header.trace.trace_id,
          span_id: expect.stringMatching(/^[a-f0-9]{16}$/),
          status: 'ok',
          start_timestamp: expect.any(Number),
          end_timestamp: expect.any(Number),
          ...(location ? {} : { attributes }),
        },
      ],
    });
    return span.name;
  });
}
const preferences = (page: Page) => page.locator('footer summary');
const stop = (page: Page) => page.getByRole('button', { name: 'Stop sharing' });
const keyName = 'scratchtree.website.privacy.v1';
async function open(page: Page, url = origin) {
  await page.goto(url + '/?source=CANARY#CANARY');
}
async function previous(
  page: Page,
  usage: boolean,
  location: boolean,
  performance = false,
  days = 0,
) {
  await page.addInitScript(
    ({ keyName, usage, location, performance, days }) => {
      if (localStorage.getItem(keyName) === null)
        localStorage.setItem(
          keyName,
          JSON.stringify({
            usage,
            location,
            performance,
            saved: Date.now() - days * 86400000,
          }),
        );
    },
    { keyName, usage, location, performance, days },
  );
}
async function choosePerformance(page: Page) {
  await previous(page, false, false);
  await open(page);
  await preferences(page).click();
  await page.getByRole('switch', { name: 'Website performance' }).click();
}

test('first visit has no prompt and reports usage, location, and performance separately', async ({
  page,
}) => {
  await open(page);
  await expect(page.getByText('Help improve Scratchtree')).toHaveCount(0);
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect(preferences(page)).toHaveText('Analytics preferences');
  await expect
    .poll(() => records().sort())
    .toEqual(['landing.load', 'landing.location', 'landing.view']);
  const ids = messages.map(
    (body) => JSON.parse(body.split('\n')[0]).trace.trace_id,
  );
  expect(new Set(ids).size).toBe(3);
  await preferences(page).click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(3);
  await expect(stop(page)).toBeInViewport();
  await stop(page).press('Enter');
  await expect(stop(page)).toBeFocused();
  await expect(stop(page)).toBeDisabled();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  const sent = messages.length;
  await page.reload();
  await preferences(page).click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  expect(records()).toHaveLength(sent);
});

test('performance can be turned off independently and stays off on return', async ({
  page,
}) => {
  await open(page);
  await expect.poll(records).toContain('landing.load');
  await preferences(page).click();
  const performance = page.getByRole('switch', { name: 'Website performance' });
  await performance.click();
  await page.addInitScript(() => {
    const now = Date.now();
    Date.now = () => now + 181 * 86400000;
  });
  await page.reload();
  await preferences(page).click();
  await expect(performance).not.toBeChecked();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(2);
  await page.evaluate(() =>
    window.dispatchEvent(new ErrorEvent('error', { message: 'CANARY' })),
  );
  await expect
    .poll(() => records().filter((name) => name === 'landing.view'))
    .toHaveLength(2);
  expect(records().filter((name) => name === 'landing.load')).toHaveLength(1);
  expect(records()).not.toContain('Landing page error');
});

test('old declines still apply after 180 days', async ({ page }) => {
  await previous(page, false, false, false, 181);
  await open(page);
  await preferences(page).click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  expect(records()).toEqual([]);
});

test('old declines still apply, even after the old performance opt-in expires', async ({
  page,
}) => {
  await previous(page, false, false, true, 181);
  await open(page);
  await preferences(page).click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  expect(records()).toEqual([]);
});

test('changing usage never renews a performance grant', async ({ page }) => {
  await previous(page, true, false, true, 179);
  await open(page);
  await expect.poll(records).toContain('landing.load');
  await preferences(page).click();
  await page.getByRole('switch', { name: 'Website usage' }).click();
  await page.addInitScript(() => {
    const now = Date.now();
    Date.now = () => now + 2 * 86400000;
  });
  await page.reload();
  await preferences(page).click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  expect(records().filter((name) => name === 'landing.load')).toHaveLength(1);
});

test('compact footer keeps links left, credit right, and preferences below', async ({
  page,
}) => {
  await open(page);
  for (const width of [1360, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await page.locator('footer').evaluate((footer) => {
      const links = Array.from(footer.querySelectorAll('nav a'), (a) =>
        a.getBoundingClientRect(),
      );
      const note = footer.querySelector('p')!;
      const credit = note.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(note);
      const lines = Array.from(text.getClientRects());
      const summary = footer.querySelector('summary')!.getBoundingClientRect();
      return {
        left: links[0].left,
        right: window.innerWidth - lines[lines.length - 1].right,
        lines: lines.length,
        top: links[0].top,
        bottom: links[links.length - 1].bottom,
        creditTop: credit.top,
        creditBottom: credit.bottom,
        summaryTop: summary.top,
        center: summary.left + summary.width / 2,
        height: footer.getBoundingClientRect().height,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    expect(layout.overflow).toBeLessThanOrEqual(0);
    expect(layout.left).toBeLessThanOrEqual(48);
    expect(layout.right).toBeLessThanOrEqual(48);
    expect(layout.summaryTop).toBeGreaterThanOrEqual(layout.creditBottom - 1);
    expect(layout.center).toBeCloseTo(width / 2, 0);
    if (width === 1360) {
      expect(layout.lines).toBe(1);
      expect(layout.creditTop).toBeLessThan(layout.bottom);
      expect(layout.creditBottom).toBeGreaterThan(layout.top);
      expect(layout.height).toBeLessThan(110);
    }
    if (width <= 390) {
      expect(layout.creditTop).toBeGreaterThanOrEqual(layout.bottom - 1);
      expect(layout.height).toBeLessThan(150);
    }
  }
});

test('location alone, no association, no repeat after withdrawal or in another tab', async ({
  page,
  context,
}) => {
  await previous(page, false, true);
  await open(page);
  await expect.poll(records).toEqual(['landing.location']);
  await preferences(page).click();
  await stop(page).click();
  await page.getByRole('switch', { name: 'Approximate location' }).click();
  const next = await context.newPage();
  await open(next);
  await next.reload();
  expect(records()).toEqual(['landing.location']);
});
test('usage counts only one view and the three named links, including middle click', async ({
  page,
}) => {
  await previous(page, true, false);
  await open(page, alias);
  await expect.poll(records).toEqual(['landing.view']);
  await page.evaluate(() => {
    document.addEventListener('click', (event) => {
      if (event.target instanceof Element && event.target.closest('a'))
        event.preventDefault();
    });
    document.addEventListener('auxclick', (event) => event.preventDefault());
    document.querySelector('h1')!.textContent = 'CANARY';
    document.querySelector('h1')!.click();
    document.querySelector<HTMLAnchorElement>('header a')!.click();
    const links = document.querySelectorAll<HTMLAnchorElement>('.download');
    links[0].click();
    links[1].dispatchEvent(
      new MouseEvent('auxclick', {
        button: 1,
        bubbles: true,
        cancelable: true,
      }),
    );
    links[2]
      .querySelector('svg')!
      .dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
  });
  await expect
    .poll(() => records().sort())
    .toEqual(['landing.arch', 'landing.mac', 'landing.view', 'landing.web']);
  await preferences(page).click();
  await stop(page).click();
  await page.evaluate(() =>
    document.querySelector<HTMLAnchorElement>('.download')!.click(),
  );
  await page.reload();
  expect(messages).toHaveLength(4);
});
test('performance sends only classified errors and timing, never console or exception text', async ({
  page,
}) => {
  await choosePerformance(page);
  await expect.poll(records).toContain('landing.load');
  await page.evaluate(() => {
    console.error('CANARY');
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'CANARY',
        error: new Error('CANARY'),
      }),
    );
  });
  await expect.poll(records).toContain('Landing page error');
  expect(
    records().every((k) =>
      ['landing.load', 'landing.response', 'Landing page error'].includes(k),
    ),
  ).toBe(true);
});
test('a change in another tab stops reports and updates the controls immediately', async ({
  page,
  context,
}) => {
  await previous(page, true, true);
  await open(page);
  await preferences(page).click();
  const next = await context.newPage();
  await open(next);
  await preferences(next).click();
  await expect
    .poll(() => records().sort())
    .toEqual(['landing.location', 'landing.view', 'landing.view']);
  await stop(next).click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  await page.evaluate(() => {
    const link = document.getElementById('open-mac')!;
    link.addEventListener('click', (e) => e.preventDefault());
    link.click();
  });
  await page.reload();
  expect(records()).toHaveLength(3);
});

test('a stale switch change cannot undo Stop sharing in another tab', async ({
  page,
  context,
}) => {
  await previous(page, true, true);
  await open(page);
  const other = await context.newPage();
  // Hold back storage notifications to model a click already in progress.
  await other.addInitScript(() =>
    window.addEventListener('storage', (event) =>
      event.stopImmediatePropagation(),
    ),
  );
  await open(other);
  await preferences(page).click();
  await preferences(other).click();
  await expect.poll(() => records().length).toBe(3);
  await stop(page).click();
  await expect(other.getByRole('switch', { checked: true })).toHaveCount(2);
  await other.getByRole('switch', { name: 'Website performance' }).click();
  await expect(other.getByRole('switch', { checked: true })).toHaveCount(0);
  await other.reload();
  await preferences(other).click();
  await expect(other.getByRole('switch', { checked: true })).toHaveCount(0);
  expect(records()).toHaveLength(3);
});

test('two withdrawals in the same clock tick each clear intervening choices', async ({
  page,
  context,
}) => {
  const other = await context.newPage();
  const stale = await context.newPage();
  for (const tab of [page, other, stale]) {
    await tab.addInitScript(() => {
      Date.now = () => 1800000000000;
    });
  }
  for (const tab of [other, stale])
    await tab.addInitScript(() =>
      window.addEventListener('storage', (event) =>
        event.stopImmediatePropagation(),
      ),
    );
  await open(stale);
  await preferences(stale).click();
  await open(page);
  await open(other);
  await preferences(page).click();
  await preferences(other).click();
  await stop(page).click();
  const usage = page.getByRole('switch', { name: 'Website usage' });
  await usage.click();
  await expect(usage).toBeChecked();
  // A stale switch cannot overwrite the choice saved since the first Stop.
  await other.getByRole('switch', { name: 'Website usage' }).click();
  await expect(
    other.getByRole('switch', { name: 'Website usage' }),
  ).toBeChecked();
  await expect(usage).toBeChecked();
  await stop(stale).click();
  await expect(usage).not.toBeChecked();
  await page.reload();
  await preferences(page).click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
});

for (const [flag, value] of [
  ['globalPrivacyControl', true],
  ['doNotTrack', '1'],
] as const) {
  test(
    flag + ' suppresses reporting even with saved preferences',
    async ({ page }) => {
      await previous(page, true, true, true);
      await page.addInitScript(
        ([name, value]) => Object.defineProperty(navigator, name, { value }),
        [flag, value] as const,
      );
      await open(page);
      await preferences(page).click();
      await expect(page.getByRole('switch').first()).toBeDisabled();
      await expect(page.getByRole('status')).toContainText('browser');
      expect(records()).toEqual([]);
    },
  );
}
test('deploy preview origin is silent even with configured bytes', async ({
  page,
}) => {
  await open(page, 'https://abc123--scratchtree.netlify.app');
  await expect(preferences(page)).toBeHidden();
  expect(messages).toEqual([]);
});

test('without cross-tab locks the site skips location', async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'locks', { value: undefined }),
  );
  await open(page);
  await preferences(page).click();
  await expect
    .poll(() => records().sort())
    .toEqual(['landing.load', 'landing.view']);
});

test('blocked storage never grants permission or prevents using the links', async ({
  page,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new Error('Unavailable');
      },
    }),
  );
  await open(page);
  await preferences(page).click();
  await expect(page.getByRole('status')).toContainText('storage');
  await expect(page.locator('.download')).toHaveCount(3);
  expect(messages).toEqual([]);
});

test('an unsuccessful withdrawal stops this page and explains the storage failure', async ({
  page,
}) => {
  await previous(page, true, true);
  await open(page);
  await expect.poll(() => records().length).toBe(2);
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      Storage.prototype.setItem = original;
      throw Error('quota');
    };
  });
  await preferences(page).click();
  await stop(page).click();
  await expect(page.getByRole('status')).toContainText('couldn’t save');
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  await page.evaluate(() => {
    const link = document.getElementById('open-web')!;
    link.addEventListener('click', (e) => e.preventDefault());
    link.click();
  });
  expect(records()).toHaveLength(2);
  await stop(page).click();
  await expect(page.getByRole('status')).toHaveText('Sharing is off.');
  await page.reload();
  await preferences(page).click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  expect(records()).toHaveLength(2);
});

test('malformed saved choices do not enable analytics', async ({ page }) => {
  await page.addInitScript((key) => localStorage.setItem(key, '{}'), keyName);
  await open(page);
  await preferences(page).click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  expect(records()).toEqual([]);
});

test('location can be sampled again after 30 days', async ({ page }) => {
  await previous(page, false, true);
  await open(page);
  await expect.poll(records).toEqual(['landing.location']);
  await page.addInitScript(() => {
    const now = Date.now();
    Date.now = () => now + 31 * 86400000;
  });
  await page.reload();
  await expect.poll(records).toEqual(['landing.location', 'landing.location']);
});

test('keyboard preferences fit a narrow screen and work without a dialog', async ({
  page,
  browserName,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await open(page);
  await preferences(page).press('Enter');
  await page.keyboard.press(
    browserName === 'webkit' && process.platform === 'darwin'
      ? 'Alt+Tab'
      : 'Tab',
  );
  const usage = page.getByRole('switch', { name: 'Website usage' });
  await expect(usage).toBeFocused();
  await page.keyboard.press('Space');
  await expect(usage).not.toBeChecked();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.reload();
  await preferences(page).press('Enter');
  await expect(usage).not.toBeChecked();
  await expect(
    page.getByRole('switch', { name: 'Approximate location' }),
  ).toBeChecked();
});

test('slow response measures only the first eligible duration and excludes interaction details', async ({
  page,
}) => {
  await page.addInitScript(() => {
    class Observer {
      static supportedEntryTypes = ['event'];
      constructor(public receive: (list: unknown) => void) {}
      observe() {
        const time = performance.now() + 1;
        const entry = {
          name: 'click',
          startTime: time,
          duration: 136,
          target: 'CANARY',
        };
        this.receive({
          getEntries: () => [
            { ...entry, startTime: -1 },
            { ...entry, name: 'keydown' },
            { ...entry, duration: 16 },
          ],
        });
        this.receive({
          getEntries: () => [entry, { ...entry, duration: 192 }],
        });
      }
      disconnect() {}
    }
    Object.defineProperty(window, 'PerformanceObserver', { value: Observer });
  });
  await choosePerformance(page);
  await expect
    .poll(() => records().sort())
    .toEqual(['landing.load', 'landing.response']);
  const [span] = JSON.parse(
    messages.find((body) => body.includes('landing.response'))!.split('\n')[2],
  ).items;
  expect(span.end_timestamp - span.start_timestamp).toBeCloseTo(0.136, 3);
});

for (const javaScriptEnabled of [true, false]) {
  test.describe(`support address with JavaScript ${javaScriptEnabled ? 'on' : 'off'}`, () => {
    test.use({ javaScriptEnabled });
    test('keeps support reachable without reporting', async ({ page }) => {
      for (const path of ['support', 'privacy', 'refunds']) {
        await page.goto(`${origin}/${path}/index.html`);
        if (javaScriptEnabled) {
          const address = 'support@barbajoe.tech';
          const link = page.getByRole('link', { name: address, exact: true });
          await expect(link).toBeVisible();
          await expect(link).toHaveText(address);
          await expect(link).toHaveAttribute('href', 'mailto:' + address);
          await link.focus();
          await expect(link).toBeFocused();
        } else {
          await expect(page.locator('main')).toContainText(
            'support [at] barbajoe [dot] tech',
          );
          await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
        }
      }
      expect(messages).toEqual([]);
    });
  });
}
