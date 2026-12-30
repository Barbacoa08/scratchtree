// Copy only the build inputs, including uncommitted application and catalog
// work. The normal Vite config, .svelte-kit, and public-web-dist stay intact.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  cpSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

export function buildKit(root: string, tiny: boolean) {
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
      'tests/performance/catalog',
      'deploy/web',
      'scripts/build-public-web.mjs',
      'scripts/staging-sync.mjs',
      'scripts/diagnostics.mjs',
      'vite.config.ts',
      'tsconfig.json',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
    ],
    { encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean)
    .sort();
  const hash = createHash('sha256');
  for (const path of files) {
    const source = readFileSync(path);
    hash
      .update(path)
      .update('\0')
      .update(createHash('sha256').update(source).digest());
    const output = resolve(root, path);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, source);
  }
  cpSync('node_modules', resolve(root, 'node_modules'), {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    verbatimSymlinks: true,
  });

  function replace(path: string, before: string, after: string) {
    const output = resolve(root, path);
    const source = readFileSync(output, 'utf8');
    if (source.split(before).length !== 2)
      throw Error('Unexpected build input in ' + path + ' for ' + before);
    writeFileSync(output, source.replace(before, after));
  }
  replace(
    'vite.config.ts',
    'alias: {',
    `alias: {
      '../platform/web-workspace': fileURLToPath(
        new URL('./tests/performance/catalog/kit-opener.ts', import.meta.url),
      ),`,
  );
  if (tiny) {
    // Quick integration smoke test only. Populate all ten reference queries.
    const workload = 'tests/performance/catalog/workload.ts';
    replace(workload, '250000 : 100000', '250000 : 1280');
    replace(workload, 'B: scale *', 'B: 3 *');
    replace(workload, '25000 : 10000', '25000 : 400');
    replace(workload, '100000 : 50000', '100000 : 100');
    replace(workload, '20000 : 5000', '20000 : 5');
    replace(workload, 'i % 73 === 0', 'i % 7 === 0');
    replace(
      'tests/performance/catalog/reference.ts',
      '? 100000 : 250000',
      '? 1280 : 250000',
    );
  }

  // Keep the build local-only and exclude diagnostic, cloud, and Vite overrides.
  const run = (...args: string[]) =>
    execFileSync(process.execPath, args, {
      cwd: root,
      env: { PATH: process.env.PATH },
      stdio: ['ignore', 2, 2],
    });
  run('node_modules/vite/bin/vite.js', 'build', '--mode', 'public-web');
  run('scripts/build-public-web.mjs');
  return hash.digest('hex');
}
