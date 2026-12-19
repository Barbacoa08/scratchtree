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

it('packages policy drafts and payment links in the isolated account staging site', () => {
  const root = mkdtempSync(join(tmpdir(), 'scratchtree-account-site-'));
  const output = join(root, 'dist');
  try {
    execFileSync(
      process.execPath,
      ['scripts/build-account-site.mjs', '--output', output],
      {
        env: {
          ...process.env,
          CONTEXT: 'production',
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
