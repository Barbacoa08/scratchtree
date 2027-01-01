import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  catalogSyncConfig,
  liveSyncConfig,
} from '../../scripts/staging-sync.mjs';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import { liveAccount } from '../../src/lib/sync/production';

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function artifact(
  appearance: string,
  headers = readFileSync('deploy/web/_headers', 'utf8'),
  staging: NodeJS.ProcessEnv = {},
  worker = readFileSync('deploy/web/offline-worker.js', 'utf8'),
  mode = Object.keys(staging).length ? 'public-web-staging' : 'public-web',
) {
  const fixture = mkdtempSync(join(tmpdir(), 'scratchtree-public-build-'));
  directories.push(fixture);
  const dir = join(fixture, 'output');
  const script = join(fixture, 'scripts', 'build-public-web.mjs');
  mkdirSync(join(fixture, 'scripts'));
  mkdirSync(join(fixture, 'src/lib/sync'), { recursive: true });
  for (const file of [
    'src/lib/sync/configuration.ts',
    'src/lib/sync/production.ts',
  ]) {
    copyFileSync(file, join(fixture, file));
  }
  mkdirSync(join(fixture, 'deploy/web'), { recursive: true });
  copyFileSync('scripts/build-public-web.mjs', script);
  copyFileSync(
    'scripts/diagnostics.mjs',
    join(fixture, 'scripts/diagnostics.mjs'),
  );
  copyFileSync(
    'scripts/staging-sync.mjs',
    join(fixture, 'scripts/staging-sync.mjs'),
  );
  writeFileSync(join(fixture, 'deploy/web/offline-worker.js'), worker);
  writeFileSync(join(fixture, 'deploy/web/_headers'), headers);
  mkdirSync(join(dir, '_app/immutable'), { recursive: true });
  writeFileSync(
    join(dir, '_app/version.json'),
    JSON.stringify({ version: mode }),
  );
  writeFileSync(join(dir, '_app/immutable/entry.hash.js'), 'export default 1;');
  writeFileSync(join(dir, 'appearance.js'), appearance);
  writeFileSync(
    join(dir, 'index.html'),
    '<html><head><script src="/appearance.js"></script></head><body><script>import("/_app/immutable/entry.hash.js")</script></body></html>',
  );
  execFileSync(process.execPath, [script, dir], {
    env: {
      ...process.env,
      SCRATCHTREE_HEALTH_DSN: '',
      SCRATCHTREE_SUPPORT_DSN: '',
      SCRATCHTREE_STAGING_DATABASE_URL: '',
      SCRATCHTREE_STAGING_ACCOUNT_URL: '',
      SCRATCHTREE_STAGING_REGISTRATION: '',
      SCRATCHTREE_RECORD_SYNC: '',
      ...staging,
    },
  });
  return {
    dir,
    manifest: JSON.parse(readFileSync(join(dir, 'app-release.json'), 'utf8')),
  };
}

test('binds the shell to a content-derived release and inventories every executable asset', () => {
  const { dir, manifest } = artifact('self.appearance = 1');
  expect(artifact('self.appearance = 1').manifest).toEqual(manifest);
  expect(artifact('self.appearance = 2').manifest.release).not.toBe(
    manifest.release,
  );
  expect(manifest).toMatchObject({ storage: 8, protocol: 1 });
  const html = readFileSync(join(dir, 'index.html'), 'utf8');
  expect(html).toContain(
    `name="scratchtree-release" content="${manifest.release}"`,
  );
  expect(html).not.toContain('<script>');
  expect(html).not.toContain('src="/appearance.js"');
  for (const attr of html.matchAll(/src="([^"]+)"/g)) {
    expect(attr[1]).toMatch(/^\/_app\/immutable\/.+\.js$/);
    expect(manifest.files.map((f: { path: string }) => f.path)).toContain(
      attr[1],
    );
  }
  for (const entry of manifest.files) {
    expect(
      createHash('sha256')
        .update(readFileSync(join(dir, entry.path)))
        .digest('hex'),
    ).toBe(entry.sha256);
  }
  const headers = readFileSync(join(dir, '_headers'), 'utf8');
  expect(headers).toContain("script-src 'self'");
  expect(headers).toContain("connect-src 'self'");
  expect(headers).toContain('/_app/immutable/*');
  expect(manifest.files.map((f: { path: string }) => f.path)).toEqual(
    expect.arrayContaining([
      '/index.html',
      '/_app/immutable/entry.hash.js',
      '/_app/version.json',
    ]),
  );
  expect(readFileSync(join(dir, 'offline-worker.js'), 'utf8')).toBe(
    readFileSync('deploy/web/offline-worker.js', 'utf8'),
  );
});

test('a header policy change produces a distinct release with identical scripts', () => {
  const headers = readFileSync('deploy/web/_headers', 'utf8');
  const source = 'self.appearance = 1';
  const before = artifact(source, headers);
  const after = artifact(
    source,
    headers.replace("img-src 'self' data:", "img-src 'self'"),
  );
  expect(after.manifest.release).not.toEqual(before.manifest.release);
});

test('adds staged Dexie and account origins to the served policy', () => {
  const source = 'self.appearance = 1';
  const { dir, manifest } = artifact(source, undefined, {
    SCRATCHTREE_STAGING_DATABASE_URL: 'https://disposable.dexie.cloud',
    SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://account.example.test',
  });
  expect(manifest.release).not.toBe(artifact(source).manifest.release);
  expect(readFileSync(join(dir, '_headers'), 'utf8')).toContain(
    "connect-src 'self' https://disposable.dexie.cloud wss://disposable.dexie.cloud https://account.example.test;",
  );
  expect(readFileSync(join(dir, 'offline-worker.js'), 'utf8')).toContain(
    '"databaseOrigin":"https://disposable.dexie.cloud","accountOrigin":"https://account.example.test"',
  );
  expect(manifest.files.map((f: { path: string }) => f.path)).not.toContain(
    '/offline-worker.js',
  );
});

test('a normal editor build ignores ambient staging configuration', () => {
  const { dir } = artifact(
    'self.appearance = 1',
    undefined,
    {
      SCRATCHTREE_STAGING_DATABASE_URL: 'https://disposable.dexie.cloud',
      SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://account.example.test',
      SCRATCHTREE_RECORD_SYNC: '1',
    },
    undefined,
    'public-web',
  );
  expect(readFileSync(join(dir, '_headers'), 'utf8')).not.toContain(
    'disposable.dexie.cloud',
  );
  expect(readFileSync(join(dir, 'offline-worker.js'), 'utf8')).toBe(
    readFileSync('deploy/web/offline-worker.js', 'utf8'),
  );
});

test('a compatible offline worker implementation preserves the cached editor’s network policy', () => {
  const staging = {
    SCRATCHTREE_STAGING_DATABASE_URL: 'https://disposable.dexie.cloud',
    SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://account.example.test',
  };
  const originalWorker = readFileSync('deploy/web/offline-worker.js', 'utf8');
  const readPolicy = (worker?: string, env: NodeJS.ProcessEnv = staging) => {
    const { dir } = artifact('self.appearance = 1', undefined, env, worker);
    const bytes = readFileSync(join(dir, 'offline-worker.js'), 'utf8');
    return JSON.parse(/^const syncNetwork = (.+);$/m.exec(bytes)![1]);
  };
  const previous = readPolicy();
  const replacement = readPolicy(
    originalWorker + '\n// Compatible implementation change.\n',
  );
  expect(replacement.id).toBe(previous.id);
  expect(
    readPolicy(undefined, {
      ...staging,
      SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://different.example.test',
    }).id,
  ).not.toBe(previous.id);
});

test('production sync profiles always offer registration and reject staging settings', () => {
  expect(liveSyncConfig({}).register).toBe(true);
  expect(() =>
    liveSyncConfig({ SCRATCHTREE_STAGING_REGISTRATION: 'on' }),
  ).toThrow();
});

test('the opt-in production editor pins the account API, preserves reporting, and permits the cancellation contract', () => {
  const { dir } = artifact(
    'self.appearance = 1',
    undefined,
    {
      SCRATCHTREE_SENTRY_RETENTION: 'developer-30',
      SCRATCHTREE_HEALTH_DSN:
        'https://' + 'a'.repeat(32) + '@o0.ingest.us.sentry.io/1',
      SCRATCHTREE_SUPPORT_DSN:
        'https://' + 'b'.repeat(32) + '@o0.ingest.us.sentry.io/2',
    },
    undefined,
    'public-web-sync.' + liveSyncConfig({}).policy.id,
  );
  const headers = readFileSync(join(dir, '_headers'), 'utf8');
  const worker = readFileSync(join(dir, 'offline-worker.js'), 'utf8');
  expect(headers).toContain(
    "connect-src 'self' https://z9hvfxrwq.dexie.cloud wss://z9hvfxrwq.dexie.cloud https://scratchtree-sync-account.netlify.app https://o0.ingest.us.sentry.io/api/1/envelope/",
  );
  expect(headers).not.toContain('paddle.com');
  const policy = JSON.parse(/^const syncNetwork = (.+);$/m.exec(worker)![1]);
  expect(policy).toMatchObject({
    protocol: 7,
    catalog: true,
    billing: true,
    setup: true,
    databaseOrigin: cloudConfiguration.databaseUrl,
    accountOrigin: liveAccount,
  });
  expect(worker).toContain('https://o0.ingest.us.sentry.io/api/2/envelope/');
  expect(worker).toContain('const shellStorage = "catalog-v1";');
  expect(
    JSON.parse(readFileSync(join(dir, 'app-release.json'), 'utf8')).storage,
  ).toBe('catalog-v1');
});
test('build profiles reject mismatched live and disposable services', () => {
  const input = {
    SCRATCHTREE_STAGING_DATABASE_URL: 'https://temporary.dexie.cloud',
    SCRATCHTREE_STAGING_ACCOUNT_URL:
      'https://scratchtree-sync-account.netlify.app',
  };
  for (const suffix of ['', '.', ':444']) {
    expect(() =>
      artifact('self.appearance = 1', undefined, {
        ...input,
        SCRATCHTREE_STAGING_ACCOUNT_URL:
          input.SCRATCHTREE_STAGING_ACCOUNT_URL + suffix,
      }),
    ).toThrow();
  }
  expect(() =>
    artifact(
      'self.appearance = 1',
      undefined,
      input,
      undefined,
      'public-web-sync',
    ),
  ).toThrow();
});

test.each([
  ['public-web-sync', 'catalog-v1', 'offline-worker.js', liveSyncConfig, {}],
  [
    'public-web-catalog',
    'synthetic-catalog-v1',
    'catalog-worker.js',
    catalogSyncConfig,
    {
      SCRATCHTREE_CATALOG_SYNC: '1',
      SCRATCHTREE_STAGING_DATABASE_URL: 'https://disposable.dexie.cloud',
      SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://account.example.test',
      SCRATCHTREE_STAGING_REGISTRATION: 'off',
    },
  ],
] as const)(
  'the %s record worker keeps the shell storage and uses its own policy ID',
  (mode, storage, workerName, configure, settings) => {
    const block = configure(settings)!;
    const recordSettings = { ...settings, SCRATCHTREE_RECORD_SYNC: '1' };
    const record = configure(recordSettings)!;
    const build = (env: NodeJS.ProcessEnv, id: string) =>
      artifact(
        'self.appearance = 1',
        undefined,
        env,
        undefined,
        mode + '.' + id,
      );
    const previous = build(settings, block.policy.id);
    const next = build(recordSettings, record.policy.id);
    expect(next.manifest.storage).toBe(storage);
    expect(next.manifest.storage).toBe(previous.manifest.storage);
    expect(next.manifest.release).not.toBe(previous.manifest.release);
    const worker = readFileSync(join(next.dir, workerName), 'utf8');
    expect(JSON.parse(/^const syncNetwork = (.+);$/m.exec(worker)![1])).toEqual(
      record.policy,
    );
    expect(() => build(recordSettings, block.policy.id)).toThrow();
    expect(() => build(settings, record.policy.id)).toThrow();
  },
);

test('the live Mac override retains the Mac shell and limits connections to the existing database and new account service', () => {
  const base = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
  const cfg = JSON.parse(
    execFileSync(
      process.execPath,
      ['scripts/diagnostics-native.mjs', '--sync'],
      { encoding: 'utf8', env: {} },
    ),
  );
  const regular = JSON.parse(
    execFileSync(process.execPath, ['scripts/diagnostics-native.mjs'], {
      encoding: 'utf8',
      env: {},
    }),
  );
  expect(regular.app.security.csp).toBe(base.app.security.csp);
  expect(Object.keys(cfg).sort()).toEqual(['app', 'build']);
  expect(cfg.build.beforeBuildCommand).toBe(
    'pnpm exec vite build --mode mac-sync',
  );
  expect(cfg.app.security.csp).toBe(
    base.app.security.csp.replace(
      'https://scratchtree.netlify.app/api/account-exists',
      'https://scratchtree-sync-account.netlify.app',
    ),
  );
});
