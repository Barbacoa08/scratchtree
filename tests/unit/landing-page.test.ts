import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let outputRoot: string;
let output: string;
beforeEach(() => {
  outputRoot = mkdtempSync('.projects/landing-build-');
  output = join(outputRoot, 'dist');
});
afterEach(() => rmSync(outputRoot, { recursive: true, force: true }));

function build(context?: string, clientKey?: string) {
  execFileSync(process.execPath, ['website/build.mjs', '--output', output], {
    env: {
      ...process.env,
      CONTEXT: context,
      SCRATCHTREE_LANDING_CRONITOR_CLIENT_KEY: clientKey,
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

it.each([
  ['production', 'ck_test_landing', true],
  ['production', '', false],
  ['production', 'private-looking-key', false],
  ['deploy-preview', 'ck_test_landing', false],
  [undefined, 'ck_test_landing', false],
])(
  'only publishes tracking for configured production builds (%s, %s)',
  (context, clientKey, enabled) => {
    const html = build(context, clientKey);
    expect(html.includes('src="/analytics.js"')).toBe(enabled);
    expect(html.includes('data-client-key="ck_test_landing"')).toBe(enabled);
    expect(existsSync(join(output, 'analytics.js'))).toBe(enabled);
    expect(existsSync(join(output, 'cronitor.js'))).toBe(enabled);
    expect(html).toContain('href="https://app.scratchtree.barbajoe.tech/"');
    if (enabled) {
      expect(html).toContain('data-analytics-event="OpenWebApp"');
      expect(html).toContain('data-analytics-event="DownloadMac"');
      expect(html).toContain('data-analytics-event="DownloadArch"');
    }
  },
);
