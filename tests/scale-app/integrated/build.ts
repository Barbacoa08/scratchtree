import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { command } from './resources.ts';
import { catalogSyncConfig } from '../../../scripts/staging-sync.mjs';

export const accountOrigin = 'https://catalog.invalid';
// Deliberately too long to be a valid DNS label even if a browser bypasses
// the mock routes. The browser's proxy also rejects external connections.
export const issuer =
  'https://invalid-synthetic-scratchtree-database-with-a-label-longer-than-63-characters.dexie.cloud';

export async function buildEditor(
  root: string,
  tiny: boolean,
  synced: boolean,
  signal: AbortSignal,
  recordInputs: (manifest: object) => void,
) {
  const env = {
    PATH: process.env.PATH,
    TMPDIR: root,
    ...(synced && {
      SCRATCHTREE_CATALOG_SYNC: '1',
      SCRATCHTREE_STAGING_DATABASE_URL: issuer,
      SCRATCHTREE_STAGING_ACCOUNT_URL: accountOrigin,
      SCRATCHTREE_STAGING_REGISTRATION: 'off',
    }),
  };
  const config = catalogSyncConfig(env);
  const git = (...args: string[]) =>
    command(
      'git',
      args,
      {},
      AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    );
  const commit = (await git('rev-parse', 'HEAD')).trim();
  const files = (
    await git(
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      'src',
      'static',
      'tests/fixtures/catalog-local.ts',
      'tests/fixtures/catalog-snapshot.ts',
      'tests/performance/catalog',
      'tests/scale-app/integrated',
      'deploy/web',
      'scripts/build-public-web.mjs',
      'scripts/staging-sync.mjs',
      'scripts/diagnostics.mjs',
      'vite.config.ts',
      'tsconfig.json',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
    )
  )
    .split('\0')
    .filter(Boolean);
  const hash = createHash('sha256');
  const inputs = [];
  for (const path of [...new Set(files)].sort()) {
    signal.throwIfAborted();
    const source = readFileSync(path);
    const digest = createHash('sha256').update(source).digest();
    inputs.push({ path, sha256: digest.toString('hex') });
    hash.update(path).update('\0').update(digest);
    const output = join(root, path);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, source);
  }
  const source = hash.digest('hex');
  recordInputs({ inputManifest: { commit, source, files: inputs } });
  // Read the installed tools from the source checkout without duplicating
  // their storage. Vite's cache and generated SvelteKit paths stay here.
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');

  function replace(path: string, before: string | RegExp, after: string) {
    const output = join(root, path);
    const source = readFileSync(output, 'utf8');
    const matches =
      typeof before === 'string'
        ? source.split(before).length - 1
        : [...source.matchAll(before)].length;
    if (matches !== 1)
      throw Error('Unexpected observation point in ' + path + ': ' + before);
    writeFileSync(output, source.replace(before, after));
  }

  replace(
    'vite.config.ts',
    '  return {\n    define:',
    "  return {\n    cacheDir: '.vite-cache',\n    define:",
  );
  const local = 'src/lib/catalog/local-editor.ts';
  const observer = '../../../tests/scale-app/integrated/observation';
  replace(
    local,
    'import { CatalogDatabase }',
    `import { observeStartupIndex } from '${observer}';\nimport { CatalogDatabase }`,
  );
  replace(
    local,
    'void binding.index.build().catch(() => {});',
    'void observeStartupIndex(binding.index.build()).catch(() => {});',
  );
  const workspace = 'src/lib/catalog/workspace.ts';
  replace(
    workspace,
    'import { CatalogWorkspaceIndex }',
    `import { observeIndex } from '${observer}';\nimport { CatalogWorkspaceIndex }`,
  );
  replace(
    workspace,
    '  let binding = await bind();',
    '  let binding = await bind();\n  observeIndex(() => binding.index, timings);',
  );
  // The binding is only read by action observers after the editor attaches.
  const shell = 'src/lib/components/PublicWebWorkspace.svelte';
  replace(
    shell,
    '<script lang="ts">',
    `<script lang="ts">\n  import { observeController } from '${observer}';`,
  );
  replace(
    shell,
    '    controller = value;',
    '    controller = value;\n    observeController(value);',
  );
  if (tiny) {
    const workload = 'tests/performance/catalog/workload.ts';
    const shape = {
      N: 1280,
      B: 3 * 1048576,
      W: 400,
      F: 100,
      Q: 5,
      T: 64,
    } satisfies ReturnType<
      (typeof import('../../performance/catalog/workload'))['params']
    >;
    replace(
      workload,
      /return\s*\{\s*N: big[\s\S]*?T: 64,?\s*\};/g,
      'if (!big) return ' + JSON.stringify(shape) + ';\n  $&',
    );
    // Keep rare reference terms present in the original tiny workload.
    replace(workload, 'i % 73 === 0', 'i % 7 === 0');
    const reference = 'tests/performance/catalog/reference.ts';
    replace(reference, 'import { workload }', 'import { params, workload }');
    replace(reference, 'scale === 100 ? 100000 : 250000', 'params(scale).N');
  }

  const run = (...args: string[]) =>
    command(
      process.execPath,
      args,
      { cwd: root, env, stdio: ['ignore', 2, 2] },
      AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    );
  await run(
    'node_modules/vite/bin/vite.js',
    'build',
    '--mode',
    'public-web-catalog',
    '--configLoader',
    'runner',
  );
  const directory = join(root, '.projects/public-web-catalog-dist');
  await run('scripts/build-public-web.mjs', directory);
  await run('tests/scale-app/integrated/build-fixture.ts');
  return {
    directory,
    fixture: readFileSync(join(root, 'scale-fixture.js'), 'utf8'),
    // The network policy can rotate while the editor keeps the same catalog.
    // Seed and verify exactly the storage namespace opened by the app.
    storageId: config?.storageId ?? '',
    source,
  };
}
