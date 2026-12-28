import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('packages policy pages and payment links in the isolated account staging site', () => {
  const root = mkdtempSync(join(tmpdir(), 'scratchtree-account-site-'));
  const output = join(root, 'dist');
  try {
    execFileSync(
      process.execPath,
      ['scripts/build-account-site.mjs', '--output', output],
      {
        env: {
          PATH: process.env.PATH,
          CONTEXT: 'production',
          SCRATCHTREE_PADDLE_SANDBOX_CLIENT_TOKEN: 'test_' + 'a'.repeat(27),
          SCRATCHTREE_LANDING_HEALTH_DSN: 'unusable-on-staging',
        },
      },
    );
    const payment = readFileSync(
      join(output, 'payments', 'index.html'),
      'utf8',
    );
    for (const route of ['pricing', 'privacy', 'terms', 'refunds', 'support']) {
      const canonical = readFileSync(
        join('website', 'pages', `${route}.html`),
        'utf8',
      );
      expect(readFileSync(join(output, route, 'index.html'), 'utf8')).toBe(
        canonical,
      );
      expect(payment).toContain(`href="/${route}/"`);
    }
    for (const asset of [
      'site.css',
      'barbajoe.css',
      'assets/icon-32.png',
      'assets/support-address.js',
      'payments/payment.js',
      '_headers',
    ])
      expect(existsSync(join(output, asset))).toBe(true);
    expect(readdirSync(output).filter((file) => /\.m?js$/.test(file))).toEqual(
      [],
    );
    const landing = readFileSync(join(output, 'index.html'), 'utf8');
    expect(landing).toContain('Scratchtree');
    for (const route of ['pricing', 'privacy', 'terms', 'refunds', 'support'])
      expect(landing).toContain(`href="/${route}/"`);
    expect(landing).not.toMatch(/<script\b|data-analytics-event/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it('builds the production checkout separately with live-only headers, a Scratchtree notice, and a fixed proxy', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'scratchtree-live-account-'));
  const dist = join(tmp, 'dist');
  try {
    execFileSync(
      process.execPath,
      ['scripts/build-account-site.mjs', '--live', '--output', dist],
      {
        env: {
          PATH: process.env.PATH,
          SCRATCHTREE_PADDLE_LIVE_CLIENT_TOKEN: 'live_' + 'b'.repeat(27),
        },
        stdio: 'pipe',
      },
    );
    const html = readFileSync(join(dist, 'payments/index.html'), 'utf8');
    expect(html).not.toMatch(/sandbox|test payment/i);
    expect(html).toContain('data-billing="live"');
    const headers = readFileSync(join(dist, '_headers'), 'utf8');
    expect(headers).not.toContain('sandbox');
    expect(headers).toContain('frame-src https://buy.paddle.com;');
    expect(headers).toContain('https://api.paddle.com');
    expect(headers).toContain('https://create-checkout.paddle.com');
    expect(headers).toContain('no-store');
    const config = readFileSync('netlify.toml', 'utf8');
    expect(config).toContain('from = "/pay/*"');
    expect(config).toContain(
      'to = "https://scratchtree-sync-account.netlify.app/pay/:splat"',
    );
    const link = readFileSync(join(dist, 'pay/index.html'), 'utf8');
    expect(link).toContain('Scratchtree Sync');
    expect(link).not.toContain('sandbox');
    expect(config).toContain('from = "/payments/*"');
    expect(config).toContain(
      'to = "https://scratchtree-sync-account.netlify.app/payments/:splat"',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
