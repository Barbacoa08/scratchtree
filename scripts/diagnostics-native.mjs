// Print a Tauri --config overlay for the same public DSNs used by Vite.
import { readFileSync } from 'node:fs';
import { connectPolicy, diagnosticsConfig } from './diagnostics.mjs';
const config = diagnosticsConfig(process.env);
const { app } = JSON.parse(
  readFileSync(
    new URL('../src-tauri/tauri.conf.json', import.meta.url),
    'utf8',
  ),
);
console.log(
  JSON.stringify({
    app: { security: { csp: connectPolicy(app.security.csp, config) } },
  }),
);
