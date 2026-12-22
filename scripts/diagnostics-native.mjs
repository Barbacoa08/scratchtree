// Print a Tauri --config overlay for the same public DSNs used by Vite.
import { readFileSync } from 'node:fs';
import { cloudConfiguration } from '../src/lib/sync/configuration.ts';
import { liveSyncConfig } from './staging-sync.mjs';
import { connectPolicy, diagnosticsConfig } from './diagnostics.mjs';
const config = diagnosticsConfig(process.env);
const { app } = JSON.parse(
  readFileSync(
    new URL('../src-tauri/tauri.conf.json', import.meta.url),
    'utf8',
  ),
);
const sync = process.argv[2] === '--sync';
if (process.argv.length > (sync ? 3 : 2))
  throw Error('Expected only the optional --sync flag.');
let csp = app.security.csp;
if (sync) {
  const { accountUrl, databaseUrl } = liveSyncConfig(process.env);
  const preflight = cloudConfiguration.accountCheckUrl;
  if (!csp.includes(databaseUrl) || !csp.includes(preflight))
    throw Error('Unexpected base Mac sync policy.');
  csp = csp.replace(preflight, accountUrl);
}
console.log(
  JSON.stringify({
    ...(sync && {
      build: { beforeBuildCommand: 'pnpm exec vite build --mode mac-sync' },
    }),
    app: { security: { csp: connectPolicy(csp, config) } },
  }),
);
