import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { sveltekit } from '@sveltejs/kit/vite';
import adapter from '@sveltejs/adapter-static';
import { diagnosticsConfig } from './scripts/diagnostics.mjs';
import { stagingSyncConfig } from './scripts/staging-sync.mjs';

function timingSource() {
  const git = (...args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8' });
  const inputs = [
    'src',
    'src-tauri',
    'static',
    'tests/fixtures',
    'tests/performance',
    'vite.config.ts',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig.json',
  ];
  const paths = git('ls-files', '-z', '--cached', '--', ...inputs)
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
    clean: !git(
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      ...inputs,
    ),
    sha256: hash.digest('hex'),
  };
}

export default defineConfig(({ mode }) => {
  const stagingWeb = mode === 'public-web-staging';
  const publicWeb = mode === 'public-web' || stagingWeb;
  const nativeProbe = mode === 'native-sync-probe';
  const staging =
    stagingWeb || nativeProbe ? stagingSyncConfig(process.env) : null;
  if ((stagingWeb || nativeProbe) && !staging)
    throw new Error('The staging build requires staging service URLs.');
  const moveTiming = mode === 'move-timing';
  const sidebarTiming = mode === 'sidebar-timing';
  const timing = moveTiming || sidebarTiming;
  // SvelteKit's postbuild workers resolve this file again using MODE.
  // Keep their generated-file paths aligned with the initiating timing build.
  if (timing) process.env.MODE = mode;
  const reporting = !timing && !staging ? diagnosticsConfig(process.env) : null;
  return {
    define: {
      SCRATCHTREE_STAGING_SYNC: JSON.stringify(staging),
      SCRATCHTREE_LOCATION_ENABLED: JSON.stringify(
        process.env.SCRATCHTREE_SENTRY_LOCATION === 'confirmed',
      ),
      SCRATCHTREE_EXTENDED_RETENTION: JSON.stringify(
        !!reporting && process.env.SCRATCHTREE_SENTRY_RETENTION === 'trial-90',
      ),
      SCRATCHTREE_REPORTING: JSON.stringify(reporting),
      SCRATCHTREE_BROWSER_EDITOR: JSON.stringify(publicWeb),
      ...(timing && {
        [sidebarTiming ? 'SIDEBAR_TIMING_SOURCE' : 'MOVE_TIMING_SOURCE']:
          JSON.stringify(timingSource()),
      }),
    },
    ...((publicWeb || timing) && {
      resolve: {
        alias: {
          '#workspace-entry': fileURLToPath(
            new URL(
              moveTiming
                ? './tests/performance/MoveTimingWorkspace.svelte'
                : sidebarTiming
                  ? './tests/performance/SidebarTimingWorkspace.svelte'
                  : './src/lib/components/PublicWebWorkspace.svelte',
              import.meta.url,
            ),
          ),
          ...(publicWeb &&
            !staging && {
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
        ...(timing && { outDir: `.projects/${mode}-kit` }),
        adapter: adapter({
          fallback: 'index.html',
          pages:
            timing || stagingWeb
              ? `.projects/${mode}-dist`
              : publicWeb
                ? 'public-web-dist'
                : 'build',
        }),
        prerender: { entries: [] },
        ...((publicWeb || timing) && {
          serviceWorker: { register: false },
          version: { name: mode, pollInterval: 0 },
        }),
      }),
    ],
    server: { host: '127.0.0.1', port: 4511, strictPort: true },
  };
});
