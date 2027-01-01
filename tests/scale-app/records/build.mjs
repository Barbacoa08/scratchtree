// Compile the same opt-in profile used by the editor, with disposable endpoints.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, symlinkSync } from 'node:fs';

import { dirname, resolve, join } from 'node:path';
import { catalogSyncConfig } from '../../../scripts/staging-sync.mjs';
/** @param {string} dest @param {string} issuer */
export function buildRecords(dest, issuer, records = true, native = false) {
  const env = {
    PATH: process.env.PATH,
    SCRATCHTREE_CATALOG_SYNC: '1',
    ...(native && { SCRATCHTREE_NATIVE_CATALOG_SYNC: '1' }),
    ...(records && { SCRATCHTREE_RECORD_SYNC: '1' }),
    SCRATCHTREE_STAGING_DATABASE_URL: issuer,
    SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://catalog.invalid',
    SCRATCHTREE_STAGING_REGISTRATION: 'off',
  };
  if (!catalogSyncConfig(env)) throw Error('Use a disposable test issuer.');

  const files = execFileSync(
    'git',
    [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      'src',
      'static',
      'deploy/web',
      'scripts',
      'vite.config.ts',
      'tsconfig.json',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
    ],
    { encoding: 'utf8' },
  );
  for (const path of files.split('\0').filter(Boolean)) {
    const out = join(dest, path);
    mkdirSync(dirname(out), { recursive: true });
    copyFileSync(path, out);
  }
  symlinkSync(resolve('node_modules'), join(dest, 'node_modules'), 'dir');
  /** @type {import('node:child_process').ExecFileSyncOptions} */
  const opts = { cwd: dest, env, stdio: 'inherit' };
  execFileSync(resolve('node_modules/.bin/svelte-kit'), ['sync'], opts);
  execFileSync(
    resolve('node_modules/.bin/vite'),
    ['build', '--mode', native ? 'native-catalog' : 'public-web-catalog'],
    opts,
  );
  if (!native)
    execFileSync(
      process.execPath,
      ['scripts/build-public-web.mjs', '.projects/public-web-catalog-dist'],
      opts,
    );
}
