import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

const release = JSON.parse(readFileSync('website/release.json', 'utf8'));
const links = [
  ['Open web app', 'https://app.scratchtree.barbajoe.tech/'],
  ['Download for Apple Silicon Mac', release.downloadUrl],
  ['Download for Arch Linux x86_64 Preview', release.archDownloadUrl],
] as const;

let outputRoot: string;
test.beforeAll(() => {
  outputRoot = mkdtempSync('.projects/landing-browser-');
  execFileSync(
    process.execPath,
    ['website/build.mjs', '--output', join(outputRoot, 'dist')],
    { env: { ...process.env, SCRATCHTREE_LANDING_HEALTH_DSN: '' } },
  );
});

test.afterAll(() => {
  if (outputRoot) rmSync(outputRoot, { recursive: true, force: true });
});

for (const origin of [
  'https://scratchtree.barbajoe.tech',
  'https://scratchtree.netlify.app',
]) {
  test(`direct links on ${origin} send no background requests`, async ({
    context,
    page,
  }) => {
    const config = readFileSync(join(outputRoot, 'dist', '_headers'), 'utf8');
    const csp = /^\/\n  Content-Security-Policy: (.+)$/m.exec(config)?.[1];
    if (!csp) throw new Error('Landing page is missing its content policy.');
    const unexpected: string[] = [];
    const navigations: string[] = [];
    await context.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (
        req.method() === 'GET' &&
        url.origin === origin &&
        ['document', 'stylesheet', 'image'].includes(req.resourceType())
      ) {
        const name = url.pathname === '/' ? 'index.html' : url.pathname;
        return route.fulfill({
          path: join(outputRoot, 'dist', name),
          headers: {
            'Content-Security-Policy': csp,
            'Referrer-Policy': 'no-referrer',
          },
        });
      }
      if (
        req.isNavigationRequest() &&
        links.some(([, href]) => href === req.url())
      ) {
        navigations.push(req.url());
        return route.fulfill({ body: 'Destination' });
      }
      unexpected.push(req.url());
      await route.abort();
    });
    for (const [name, href] of links) {
      await page.goto(origin + '/?source=synthetic#main');
      const link = page.getByRole('link', { name, exact: true });
      if (name === 'Open web app') await link.press('Enter');
      else await link.click();
      await expect(page).toHaveURL(href);
    }
    expect(navigations).toEqual(links.map(([, href]) => href));
    expect(unexpected).toEqual([]);
  });
}
