import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { stagingSyncConfig } from './staging-sync.mjs';

const staging = stagingSyncConfig(process.env);
if (!staging) throw new Error('Set the staging sync service URLs first.');

const native = JSON.parse(
  readFileSync(
    new URL('../src-tauri/tauri.conf.json', import.meta.url),
    'utf8',
  ),
);
const identifier =
  process.env.SCRATCHTREE_STAGING_BUNDLE_ID ??
  'tech.barbajoe.scratchtree.syncstaging';
if (!/^tech\.barbajoe\.scratchtree\.syncstaging[a-z0-9-]*$/.test(identifier))
  throw new Error(
    'Use a disposable Scratchtree sync staging bundle identifier.',
  );

const socket = staging.databaseUrl.replace('https:', 'wss:');
const csp = native.app.security.csp.replace(
  /connect-src [^;]+/,
  `connect-src ipc: http://ipc.localhost ${staging.databaseUrl} ${socket} ${staging.accountUrl}`,
);

execFileSync(
  'pnpm',
  [
    'exec',
    'tauri',
    'build',
    '--bundles',
    'app',
    '--target',
    'aarch64-apple-darwin',
    '--config',
    JSON.stringify({
      identifier,
      productName: 'Scratchtree Sync Staging',
      app: { security: { csp } },
      build: {
        beforeBuildCommand: 'pnpm exec vite build --mode native-sync-probe',
      },
    }),
  ],
  { stdio: 'inherit' },
);
