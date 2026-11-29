import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

const origin = 'https://scratchtree.barbajoe.tech';
const netlifyOrigin = 'https://scratchtree.netlify.app';
const deployPermalink = 'https://abc123--scratchtree.netlify.app';
const collector = 'https://rum.cronitor.io/api/rum/events';
const clientKey = 'ck_test_landing';

let outputRoot: string;
let output: string;
test.beforeAll(() => {
  outputRoot = mkdtempSync('.projects/landing-browser-');
  output = join(outputRoot, 'dist');
  execFileSync(process.execPath, ['website/build.mjs', '--output', output], {
    env: {
      ...process.env,
      CONTEXT: 'production',
      SCRATCHTREE_LANDING_CRONITOR_CLIENT_KEY: clientKey,
    },
  });
});

test.afterAll(() => {
  if (outputRoot) rmSync(outputRoot, { recursive: true, force: true });
});

test.beforeEach(async ({ context }) => {
  const netlifyConfig = readFileSync('netlify.toml', 'utf8');
  const csp = /Content-Security-Policy = "([^"]+)"/.exec(netlifyConfig)?.[1];
  if (!csp) throw new Error('Landing page is missing its content policy.');

  const files = {
    '/': ['index.html', 'text/html'],
    '/analytics.js': ['analytics.js', 'text/javascript'],
    '/cronitor.js': ['cronitor.js', 'text/javascript'],
    '/site.css': ['site.css', 'text/css'],
    '/barbajoe.css': ['barbajoe.css', 'text/css'],
  };
  await context.route(
    (url) => [origin, netlifyOrigin, deployPermalink].includes(url.origin),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      const file = files[path as keyof typeof files];
      if (!file) return route.fulfill({ status: 404 });
      const [name, contentType] = file;
      await route.fulfill({
        path: join(output, name),
        contentType,
        headers: {
          'Content-Security-Policy': csp,
          'Referrer-Policy': 'no-referrer',
        },
      });
    },
  );
  await context.route('https://app.scratchtree.barbajoe.tech/**', (route) =>
    route.fulfill({ body: 'Web app destination' }),
  );
  await context.route('https://github.com/**', (route) =>
    route.fulfill({ body: 'GitHub installer destination' }),
  );
});

test('reports visits and the three buttons while allowing direct navigation', async ({
  context,
  page,
}) => {
  const events: string[] = [];
  await context.route(collector, async (route) => {
    const { event_name } = route.request().postDataJSON();
    events.push(event_name);
    if (event_name === 'DownloadArch') await route.abort();
    else
      await route.fulfill({
        status: 204,
        headers: { 'Access-Control-Allow-Origin': origin },
      });
  });

  for (const [label, event, keyboard] of [
    ['Open web app', 'OpenWebApp', true],
    ['Download for Apple Silicon Mac', 'DownloadMac', false],
    ['Download for Arch Linux x86_64 Preview', 'DownloadArch', false],
  ] as const) {
    const [visit] = await Promise.all([
      page.waitForRequest(collector),
      page.goto(origin + '/?private=omit#also-omit'),
    ]);
    expect(visit.postDataJSON()).toEqual({
      client_key: clientKey,
      event_name: 'Pageview',
      url: origin + '/',
    });
    expect(await visit.headerValue('origin')).toBe(origin);
    expect(await visit.headerValue('referer')).toBeNull();
    expect(await visit.headerValue('cookie')).toBeNull();
    expect(await visit.headerValue('authorization')).toBeNull();
    await expect(
      page.getByText('This landing page uses Cronitor', { exact: false }),
    ).toBeVisible();

    const link = page.getByRole('link', { name: label, exact: true });
    const target = await link.getAttribute('href');
    if (!target) throw new Error('Missing landing button destination.');
    const [activation] = await Promise.all([
      page.waitForRequest(collector),
      page.waitForURL(target),
      keyboard ? link.press('Enter') : link.click(),
    ]);
    expect(activation.postDataJSON()).toEqual({
      client_key: clientKey,
      event_name: event,
      url: origin + '/',
    });
  }
  expect(events).toEqual([
    'Pageview',
    'OpenWebApp',
    'Pageview',
    'DownloadMac',
    'Pageview',
    'DownloadArch',
  ]);
});

test('the Netlify public alias counts a middle-button activation once', async ({
  browserName,
  context,
  page,
}) => {
  const events: string[] = [];
  await context.route(collector, async (route) => {
    const { event_name, url } = route.request().postDataJSON();
    expect(url).toBe(netlifyOrigin + '/');
    events.push(event_name);
    await route.fulfill({
      status: 204,
      headers: { 'Access-Control-Allow-Origin': netlifyOrigin },
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await Promise.all([page.waitForRequest(collector), page.goto(netlifyOrigin)]);
  await expect(
    page.getByRole('link', { name: 'About Cronitor analytics' }),
  ).toBeVisible();
  // Headless WebKit does not expose the native middle-button tab opening.
  const [, destination] = await Promise.all([
    page.waitForRequest(collector),
    browserName === 'chromium' ? context.waitForEvent('page') : undefined,
    page
      .getByRole('link', { name: 'Open web app' })
      .click({ button: 'middle' }),
  ]);
  await destination?.waitForURL('https://app.scratchtree.barbajoe.tech/');
  expect(events).toEqual(['Pageview', 'OpenWebApp']);
});

test('the production artifact is silent on a Netlify deploy permalink', async ({
  context,
  page,
}) => {
  const requests: string[] = [];
  await context.route(collector, async (route) => {
    requests.push(route.request().url());
    await route.abort();
  });
  await page.goto(deployPermalink);
  await expect(
    page.getByText('This landing page uses Cronitor', { exact: false }),
  ).toBeHidden();
  await page.getByRole('link', { name: 'Open web app' }).click();
  await page.waitForURL('https://app.scratchtree.barbajoe.tech/');
  expect(requests).toEqual([]);
});

for (const [name, value] of [
  ['globalPrivacyControl', true],
  ['doNotTrack', '1'],
] as const) {
  test(`${name} suppresses visits and button events`, async ({
    context,
    page,
  }) => {
    const requests: string[] = [];
    await context.route(collector, async (route) => {
      requests.push(route.request().url());
      await route.abort();
    });
    await page.addInitScript(
      ([name, value]) => {
        Object.defineProperty(navigator, name, { value });
      },
      [name, value] as const,
    );
    await page.goto(origin);
    await expect(
      page.getByText('This landing page uses Cronitor', { exact: false }),
    ).toBeVisible();
    await page.getByRole('link', { name: 'Open web app' }).click();
    await page.waitForURL('https://app.scratchtree.barbajoe.tech/');
    expect(requests).toEqual([]);
  });
}
