import { readFileSync } from 'node:fs';
import { stagingSyncConfig } from '../../scripts/staging-sync.mjs';

const staging = stagingSyncConfig(process.env);
if (!staging || staging.register)
  throw new Error(
    'Set isolated staging origins and disable new registrations.',
  );
const base = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
const originalCsp = base.app.security.csp;
const socket = staging.databaseUrl.replace('https:', 'wss:');
const csp = originalCsp.replace(
  /connect-src [^;]+/,
  `connect-src ipc: http://ipc.localhost ${staging.databaseUrl} ${socket} ${staging.accountUrl}`,
);
if (csp === originalCsp) throw new Error('The CSP directive was not replaced.');
console.log(
  JSON.stringify({
    identifier: 'tech.barbajoe.scratchtree.syncstagingarch',
    app: { security: { csp } },
    build: {
      beforeBuildCommand: 'pnpm exec vite build --mode native-sync-probe',
    },
  }),
);
