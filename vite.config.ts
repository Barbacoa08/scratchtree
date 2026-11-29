import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { sveltekit } from '@sveltejs/kit/vite';
import adapter from '@sveltejs/adapter-static';

function moveTimingSource() {
  const git = (...args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8' });
  const paths = git(
    'ls-files',
    '-z',
    '--cached',
    '--',
    'src',
    'src-tauri',
    'static',
    'tests/fixtures',
    'tests/performance',
    'vite.config.ts',
    'package.json',
    'pnpm-lock.yaml',
  )
    .split('\0')
    .filter(Boolean);
  const hash = createHash('sha256');
  for (const path of paths) {
    const digest = existsSync(path)
      ? createHash('sha256').update(readFileSync(path)).digest('hex')
      : 'missing';
    hash.update(path).update('\0').update(digest).update('\0');
  }
  return {
    commit: git('rev-parse', 'HEAD').trim(),
    sha256: hash.digest('hex'),
  };
}

export default defineConfig(({ mode }) => {
  const publicWeb = mode === 'public-web';
  const moveTiming = mode === 'move-timing';
  return {
    ...(moveTiming && {
      define: { MOVE_TIMING_SOURCE: JSON.stringify(moveTimingSource()) },
    }),
    ...((publicWeb || moveTiming) && {
      resolve: {
        alias: {
          '#workspace-entry': fileURLToPath(
            new URL(
              moveTiming
                ? './tests/performance/MoveTimingWorkspace.svelte'
                : './src/lib/components/PublicWebWorkspace.svelte',
              import.meta.url,
            ),
          ),
          ...(publicWeb && {
            'dexie-cloud-addon': fileURLToPath(
              new URL(
                './src/lib/platform/browser-cloud-disabled.ts',
                import.meta.url,
              ),
            ),
          }),
        },
      },
    }),
    plugins: [
      sveltekit({
        ...(moveTiming && { outDir: '.projects/move-timing-kit' }),
        adapter: adapter({
          fallback: 'index.html',
          pages: moveTiming
            ? '.projects/move-timing-dist'
            : publicWeb
              ? 'public-web-dist'
              : 'build',
        }),
        prerender: { entries: [] },
        ...((publicWeb || moveTiming) && {
          serviceWorker: { register: false },
          version: { name: mode, pollInterval: 0 },
        }),
      }),
    ],
    server: { host: '127.0.0.1', port: 4511, strictPort: true },
  };
});
