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
const button = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true });
async function open(page: Page, url = origin) {
  await page.goto(url + '/?source=CANARY#CANARY');
}
async function choose(page: Page, name: string) {
  await button(page, 'Customize').click();
  await page.getByRole('switch', { name }).click();
  await button(page, 'Save choices').click();
}

test('nothing before consent, cancelled choices, or decline, including on return', async ({
  page,
}) => {
  await open(page);
  await button(page, 'Customize').click();
  await expect(page.getByRole('switch')).toHaveCount(3);
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  await page.getByRole('switch').last().click();
  await page.keyboard.press('Escape');
  await expect(button(page, 'Customize')).toBeFocused();
  await button(page, 'Decline all').click();
  await page.reload();
  await expect(button(page, 'Allow all')).toBeHidden();
  await button(page, 'Website privacy').click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  expect(messages).toEqual([]);
});
test('location alone, no association, no repeat after withdrawal or in another tab', async ({
  page,
  context,
}) => {
  await open(page);
  await choose(page, 'Share approximate location');
  await expect.poll(records).toEqual(['landing.location']);
  await button(page, 'Website privacy').click();
  await button(page, 'Stop sharing').click();
  await button(page, 'Website privacy').click();
  await page.getByRole('switch').last().click();
  await button(page, 'Save choices').click();
  const next = await context.newPage();
  await open(next);
  await expect(button(next, 'Website privacy')).toBeVisible();
  await next.reload();
  expect(records()).toEqual(['landing.location']);
});
test('usage counts only one view and the three named links, including middle click', async ({
  page,
}) => {
  await open(page, alias);
  await choose(page, 'Website usage');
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
  await button(page, 'Website privacy').click();
  await button(page, 'Stop sharing').click();
  await page.evaluate(() =>
    document.querySelector<HTMLAnchorElement>('.download')!.click(),
  );
  await page.reload();
  expect(messages).toHaveLength(4);
});
test('performance sends only classified errors and timing, never console or exception text', async ({
  page,
}) => {
  await open(page);
  await choose(page, 'Website performance');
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
test('all is revocable across tabs and uses independent records', async ({
  page,
  context,
}) => {
  await open(page);
  await button(page, 'Allow all').click();
  await expect
    .poll(records)
    .toEqual(
      expect.arrayContaining([
        'landing.view',
        'landing.load',
        'landing.location',
      ]),
    );
  const ids = messages.map(
    (body) => JSON.parse(body.split('\n')[0]).trace.trace_id,
  );
  expect(new Set(ids).size).toBe(ids.length);
  const next = await context.newPage();
  await open(next);
  await button(page, 'Website privacy').click();
  await button(next, 'Website privacy').click();
  await button(next, 'Stop sharing').click();
  await expect(page.getByRole('switch', { checked: true })).toHaveCount(0);
  await page.reload();
  await expect(button(page, 'Allow all')).toBeHidden();
});
for (const [flag, value] of [
  ['globalPrivacyControl', true],
  ['doNotTrack', '1'],
] as const) {
  test(
    flag + ' suppresses reporting even with saved preferences',
    async ({ page }) => {
      await open(page);
      await choose(page, 'Website usage');
      await expect.poll(records).toEqual(['landing.view']);
      await page.addInitScript(
        ([name, value]) => Object.defineProperty(navigator, name, { value }),
        [flag, value] as const,
      );
      await page.reload();
      await expect(button(page, 'Allow all')).toBeHidden();
      expect(records()).toEqual(['landing.view']);
    },
  );
}
test('deploy preview origin is silent even with configured bytes', async ({
  page,
}) => {
  await open(page, 'https://abc123--scratchtree.netlify.app');
  await expect(button(page, 'Allow all')).toBeHidden();
  await expect(button(page, 'Website privacy')).toBeHidden();
  expect(messages).toEqual([]);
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
  await button(page, 'Allow all').click();
  await expect(page.getByRole('status')).toContainText('couldn’t save');
  await button(page, 'Cancel').click();
  await expect(page.locator('.download')).toHaveCount(3);
  expect(messages).toEqual([]);
});

test('location can be sampled again after 30 days and consent expires after 180', async ({
  page,
}) => {
  await open(page);
  await choose(page, 'Share approximate location');
  await expect.poll(records).toEqual(['landing.location']);
  await page.addInitScript(() => {
    const now = Date.now();
    Date.now = () => now + 31 * 86400000;
  });
  await page.reload();
  await expect.poll(records).toEqual(['landing.location', 'landing.location']);
  await page.evaluate(() => {
    const key = 'scratchtree.website.privacy.v1';
    const prefs = JSON.parse(localStorage.getItem(key)!);
    localStorage.setItem(
      key,
      JSON.stringify({
        ...prefs,
        usage: true,
        saved: Date.now() - 181 * 86400000,
      }),
    );
  });
  await page.reload();
  await expect(button(page, 'Allow all')).toBeVisible();
  expect(records()).toEqual(['landing.location', 'landing.location']);
});

test('keyboard choices and expanded details fit a narrow screen', async ({
  page,
  browserName,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await open(page);
  await button(page, 'Customize').press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading')).toBeFocused();
  // macOS WebKit uses Option-Tab to include all controls.
  await page.keyboard.press(
    browserName === 'webkit' && process.platform === 'darwin'
      ? 'Alt+Tab'
      : 'Tab',
  );
  await expect(page.getByRole('switch').first()).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.getByRole('switch').first()).toBeChecked();
  await dialog.locator('summary').press('Enter');
  expect(
    await dialog.evaluate(
      (node) =>
        node.scrollWidth <= node.clientWidth &&
        document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await button(page, 'Cancel').press('Enter');
  await expect(button(page, 'Customize')).toBeFocused();
  expect(messages).toEqual([]);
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
  await open(page);
  await choose(page, 'Website performance');
  await expect
    .poll(() => records().sort())
    .toEqual(['landing.load', 'landing.response']);
  const [span] = JSON.parse(
    messages.find((body) => body.includes('landing.response'))!.split('\n')[2],
  ).items;
  expect(span.end_timestamp - span.start_timestamp).toBeCloseTo(0.136, 3);
});
