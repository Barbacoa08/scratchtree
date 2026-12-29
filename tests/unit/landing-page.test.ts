import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let outputRoot: string;
let output: string;
beforeEach(() => {
  outputRoot = mkdtempSync('.projects/landing-build-');
  output = join(outputRoot, 'dist');
});
afterEach(() => rmSync(outputRoot, { recursive: true, force: true }));

function build(dsn = '', context = 'production') {
  execFileSync(process.execPath, ['website/build.mjs', '--output', output], {
    stdio: 'pipe',
    env: {
      ...process.env,
      CONTEXT: context,
      SCRATCHTREE_LANDING_HEALTH_DSN: dsn,
    },
  });
  return readFileSync(join(output, 'index.html'), 'utf8');
}

describe('built landing page', () => {
  it('offers the web editor and both current installers as download actions', () => {
    const html = build();
    const actions = /<div class="download-actions">([\s\S]*?)<\/div>/.exec(
      html,
    )?.[1];
    const links = actions?.match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/g) ?? [];
    const release = JSON.parse(readFileSync('website/release.json', 'utf8'));

    expect(links).toHaveLength(3);
    const [web, mac, arch] = links;
    expect(web).toContain('href="https://app.scratchtree.barbajoe.tech/"');
    expect(web).toContain('Open web app');
    expect(mac).toContain(`href="${release.downloadUrl}"`);
    expect(mac).toContain('Download for Apple Silicon Mac');
    expect(arch).toContain(`href="${release.archDownloadUrl}"`);
    expect(arch).toContain('class="download"');
    expect(arch).toContain('aria-describedby="arch-preview-scope"');
    expect(arch).toContain('Download for Arch Linux x86_64 Preview');
  });
});

it('keeps unconfigured builds static and limits connections to the health project', () => {
  const html = build();
  expect(html).not.toMatch(
    /<script\b|data-analytics-event|data-client-key|landing-analytics/i,
  );
  expect(readdirSync(output).filter((file) => /\.m?js$/.test(file))).toEqual(
    [],
  );
  const config = readFileSync('netlify.toml', 'utf8');
  // A global CSP replaces the proxy response policy on Netlify.
  expect(config).not.toContain('Content-Security-Policy');
  const headers = readFileSync(join(output, '_headers'), 'utf8');
  const pages = ['pricing', 'privacy', 'terms', 'refunds', 'support'];
  const paths = [
    '/',
    '/index.html',
    ...pages.flatMap((name) => [
      '/' + name,
      '/' + name + '/',
      '/' + name + '/index.html',
    ]),
  ];
  const blocks = headers.trim().split('\n\n');
  expect(blocks.map((block) => block.split('\n')[0])).toEqual(paths);
  for (const block of blocks) {
    expect(block).toContain("Content-Security-Policy: default-src 'self';");
    expect(block).toContain("script-src 'self';");
    expect(block).toContain(
      'connect-src https://o4512625337434112.ingest.us.sentry.io/api/4512625356111872/envelope/;',
    );
    expect(block).not.toContain('paddle.com');
  }
});

const addressScript =
  '<script defer src="/assets/support-address.js"></script>';

it('builds signed-out information routes with a complete footer', () => {
  const landing = build();
  expect(landing).toContain('inspired by Stashpad Lists');
  expect(existsSync(join(output, 'payments'))).toBe(false);
  expect(existsSync(join(output, 'assets/support-address.js'))).toBe(true);
  const routes = ['pricing', 'privacy', 'terms', 'refunds', 'support'];
  for (const route of routes) {
    const page = readFileSync(join(output, route, 'index.html'), 'utf8');
    expect(landing).toContain(`href="/${route}/"`);
    expect(page).toContain('<h1>');
    expect(page).not.toContain('Stashpad Lists');
    expect(page).toContain('Scratchtree is provided by barbajoe.tech.');
    expect(page).not.toMatch(
      /mailto:|support@barbajoe\.tech|<form|data-analytics-event/i,
    );
    if (['privacy', 'refunds', 'support'].includes(route)) {
      expect(page).toContain('support [at] barbajoe [dot] tech');
      expect(page).toContain(addressScript);
      expect(page.replace(addressScript, '')).not.toMatch(/<script/i);
    } else expect(page).not.toMatch(/<script/i);
    for (const destination of routes)
      expect(page).toContain(`href="/${destination}/"`);
  }
  const pricing = readFileSync(join(output, 'pricing', 'index.html'), 'utf8');
  for (const price of ['US$2', 'US$18', 'US$3', 'US$20'])
    expect(pricing).toContain(price);
  expect(pricing).toContain('href="https://app.scratchtree.barbajoe.tech/"');
  const text = pricing.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
  expect(text).toContain('Try sync free for 14 days.');
  for (const route of ['pricing', 'terms']) {
    const policy = readFileSync(join(output, route, 'index.html'), 'utf8')
      .replace(/<[^>]*>/g, '')
      .replace(/\s+/g, ' ');
    expect(policy).toContain('336 hours after it starts');
    expect(policy).toContain('up to 10 minutes from the scheduled time');
    expect(policy).toContain('two-hour confirmation window');
    expect(policy).toContain('seven days of continued sync');
    expect(policy).toContain('180 days after sync access ends');
    expect(policy).not.toMatch(/free month|up to two hours/i);
  }
  for (const route of ['pricing', 'terms', 'privacy']) {
    expect(
      readFileSync(join(output, route, 'index.html'), 'utf8').replace(
        /\s+/g,
        ' ',
      ),
    ).toContain('the 180 days start at your original trial deadline');
  }
  expect(text).toContain('No card required.');
  expect(text).toContain('Arch Preview supports local notes only.');
  expect(text).toContain('If you subscribe early, you keep your full trial.');
  expect(text).toContain(
    '180 days after sync access ends to subscribe or renew',
  );
  expect(text).not.toMatch(/not available yet|planned personal sync/i);
});

const publicDsn =
  'https://' +
  '0'.repeat(32) +
  '@o4512625337434112.ingest.us.sentry.io/4512625356111872';
it.each(['deploy-preview', 'branch-deploy', 'dev'])(
  'does not publish reporting assets in %s',
  (context) => {
    expect(build(publicDsn, context)).not.toContain('analytics.js');
    expect(existsSync(join(output, 'destination.js'))).toBe(false);
  },
);
it('keeps the production landing choice independent of policy publication', () => {
  expect(build(publicDsn)).toContain('analytics.js');
  const policy = readFileSync(join(output, 'privacy/index.html'), 'utf8');
  expect(policy).toContain(addressScript);
  expect(policy.replace(addressScript, '')).not.toMatch(/<script/i);
  expect(
    readFileSync(join(output, 'assets/support-address.js'), 'utf8'),
  ).not.toMatch(/support@barbajoe\.tech/i);
});
it('rejects any other project even on the same ingest host', () => {
  expect(() =>
    build(publicDsn.replace('4512625356111872', '4512625356177408')),
  ).toThrow();
});
