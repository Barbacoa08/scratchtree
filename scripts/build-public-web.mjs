import { liveCatalogStorage } from '../src/lib/sync/production.ts';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { connectPolicy, diagnosticsConfig } from './diagnostics.mjs';
import {
  catalogSyncConfig,
  liveSyncConfig,
  stagingSyncConfig,
} from './staging-sync.mjs';

const output = resolve(process.argv[2] ?? 'public-web-dist');
const version = JSON.parse(
  readFileSync(join(output, '_app/version.json'), 'utf8'),
).version;
const mode =
  /^(public-web-(?:catalog|sync))\.[a-f0-9]{64}$/.exec(version)?.[1] ?? version;
const releaseCatalog = mode === 'public-web-sync';
if (
  ![
    'public-web',
    'public-web-staging',
    'public-web-sync',
    'public-web-catalog',
  ].includes(mode)
)
  throw new Error('Expected an editor build.');
const catalog = mode === 'public-web-catalog';
const storage = catalog
  ? 'synthetic-catalog-v1'
  : releaseCatalog
    ? liveCatalogStorage
    : 8;
const workerFile = catalog ? 'catalog-worker.js' : 'offline-worker.js';
const staging = catalog
  ? catalogSyncConfig(process.env)
  : mode === 'public-web-staging'
    ? stagingSyncConfig(process.env)
    : null;
if (mode === 'public-web-staging' && !staging)
  throw new Error('The staging editor requires staging service URLs.');
const account =
  mode === 'public-web-sync' ? liveSyncConfig(process.env) : staging;
if (
  (catalog || releaseCatalog) &&
  version !== (account ? mode + '.' + account.policy.id : mode)
)
  throw Error('Catalog policy changed after compilation. Rebuild the editor.');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const immutable = '_app/immutable';
const shell = join(output, 'index.html');
let html = readFileSync(shell, 'utf8');

// Both classic scripts must retain their original position and execution order.
function script(name, bytes) {
  const path = `/${immutable}/${name}.${digest(bytes)}.js`;
  writeFileSync(join(output, path), bytes);
  return `<script src="${path}"></script>`;
}
if (
  !html.includes('<script src="/appearance.js"></script>') ||
  !/<script>[\s\S]*?<\/script>/.test(html)
) {
  throw new Error(
    'Expected the public appearance and SvelteKit startup scripts.',
  );
}
html = html
  .replace(
    '<script src="/appearance.js"></script>',
    script('appearance', readFileSync(join(output, 'appearance.js'))),
  )
  .replace(/<script>([\s\S]*?)<\/script>/g, (_, contents) =>
    script('start', contents),
  );
unlinkSync(join(output, 'appearance.js'));

// The blank release field avoids a circular hash of the HTML containing its own ID.
let headers = readFileSync(
  new URL('../deploy/web/_headers', import.meta.url),
  'utf8',
);
if (account) {
  const socket = account.databaseUrl.replace('https:', 'wss:');
  headers = headers.replace(
    "connect-src 'self';",
    `connect-src 'self' ${account.databaseUrl}${catalog ? ' ' + account.accountUrl : ' ' + socket + ' ' + account.accountUrl};`,
  );
}
const reporting =
  staging || mode === 'public-web-catalog'
    ? null
    : diagnosticsConfig(process.env);
headers = connectPolicy(headers, reporting).replace(
  '/offline-worker.js',
  '/' + workerFile,
);
const policy =
  '<meta name="scratchtree-headers" content="' + digest(headers) + '">';
const marker = '<meta name="scratchtree-release" content="">';
html = html.replace('</head>', policy + marker + '</head>');
writeFileSync(shell, html);
const paths = readdirSync(output, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name).slice(output.length))
  .sort();
const files = paths.map((path) => {
  if (!(
    path === '/index.html' ||
    path === '/_app/version.json' ||
    /^\/_app\/immutable\/[A-Za-z0-9_./-]+\.(js|css)$/.test(path)
  )) {
    throw new Error(`Unexpected public file: ${path}`);
  }
  return { path, sha256: digest(readFileSync(join(output, path))) };
});
const release = digest(JSON.stringify(files));
html = html.replace(
  marker,
  `<meta name="scratchtree-release" content="${release}">`,
);
writeFileSync(shell, html);
files.find(({ path }) => path === '/index.html').sha256 = digest(html);
writeFileSync(
  join(output, 'app-release.json'),
  JSON.stringify({
    release,
    storage,
    protocol: 1,
    files,
  }),
);
writeFileSync(join(output, '_headers'), headers);
let worker = readFileSync(
  new URL('../deploy/web/offline-worker.js', import.meta.url),
  'utf8',
);
if (catalog || releaseCatalog) {
  const marker = '/* SHELL_STORAGE */ 8';
  if (!worker.includes(marker)) throw Error('Missing offline storage guard.');
  worker = worker.replace(marker, JSON.stringify(storage));
}
if (catalog) {
  // A browser can fetch a service worker update before any page code runs.
  // Keep the test worker off the editor's update URL and on loopback only.
  worker =
    `if (self.location.hostname !== '127.0.0.1' || self.location.pathname !== '/catalog-worker.js') throw Error('Disposable origin required.');\n` +
    worker.replaceAll('scratchtree-shell-', 'scratchtree-catalog-shell-');
}
if (reporting)
  worker = worker.replace(
    '/* DIAGNOSTIC_ENDPOINTS */ []',
    JSON.stringify(Object.values(reporting)),
  );
writeFileSync(
  join(output, workerFile),
  account
    ? worker.replace(
        '/* STAGING_NETWORK_POLICY */ null',
        JSON.stringify(account.policy),
      )
    : worker,
);
