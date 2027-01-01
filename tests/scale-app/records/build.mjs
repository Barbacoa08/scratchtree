// Build a separate Scale editor. Only the temporary source copy selects
// the trial transport. The ordinary editor and releases keep their worker.
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';

import { dirname, resolve, join } from 'node:path';
import { catalogSyncConfig } from '../../../scripts/staging-sync.mjs';
/** @param {string} dest @param {string} issuer */
export function buildRecords(dest, issuer) {
  const env = {
    PATH: process.env.PATH,
    SCRATCHTREE_CATALOG_SYNC: '1',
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
      'tests/scale-app/records',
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
  const file = join(dest, 'src/lib/catalog/cloud-account-confirmation.ts');
  let source = readFileSync(file, 'utf8');
  /** @param {string} match @param {string} value */
  function replace(match, value) {
    if (source.split(match).length !== 2)
      throw Error('Review the record transport integration before building.');
    source = source.replace(match, value);
  }
  replace(
    'checkSnapshot(scope, db, verified.head)',
    'checkRecordSnapshot({...scope,check(){ scope.check(); grant.current(); }},verified.head)',
  );
  replace('verified.head.chunks.length === 1', 'true');
  replace('await runCatalogPass(', 'await runRecords(() => grant.current(), ');
  writeFileSync(
    file,
    "import {runRecords,checkRecordSnapshot} from '../../../tests/scale-app/records/pass';\n" +
      source,
  );
  // Only the trial service worker can fetch one publication by exact UUID.
  const worker = join(dest, 'deploy/web/offline-worker.js');
  source = readFileSync(worker, 'utf8');
  replace(
    'if (url.origin !== syncNetwork.databaseOrigin || url.search) return false;',
    `if (url.origin !== syncNetwork.databaseOrigin) return false;
    if(!url.search && request.method==='GET' && /^[/]my[/]catalogParts[/]n2-[0-9a-f-]{36}-tip$/.test(url.pathname))return true;
    if(url.search) return request.method==='GET' && url.pathname==='/my/catalogParts' && /^[?]publication=[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(url.search);`,
  );
  writeFileSync(worker, source);
  /** @type {import('node:child_process').ExecFileSyncOptions} */
  const opts = { cwd: dest, env, stdio: 'inherit' };
  execFileSync(resolve('node_modules/.bin/svelte-kit'), ['sync'], opts);
  execFileSync(
    resolve('node_modules/.bin/vite'),
    ['build', '--mode', 'public-web-catalog'],
    opts,
  );
  execFileSync(
    process.execPath,
    ['scripts/build-public-web.mjs', '.projects/public-web-catalog-dist'],
    opts,
  );
}
