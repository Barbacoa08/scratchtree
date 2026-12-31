import { chromium, webkit } from '@playwright/test';
import { build } from 'vite';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [size, mode, engine = 'chromium'] = process.argv.slice(2);
if (
  !['tiny', 'initial', 'long-term'].includes(size) ||
  !['operators', 'retention', 'requests', 'tree', 'tree-root'].includes(mode) ||
  !['chromium', 'webkit'].includes(engine)
)
  throw Error(
    'Usage: node tests/scale-app/shapes/run.mjs SIZE MODE [chromium|webkit]',
  );

const root = dirname(fileURLToPath(import.meta.url));
const output = await build({
  root,
  configFile: false,
  mode: 'public-web-catalog',
  logLevel: 'error',
  worker: { format: 'es' },
  build: { write: false, target: 'es2022' },
});
if (Array.isArray(output) || !('output' in output))
  throw Error('Expected one loopback-only bundle.');
const files = new Map(
  output.output.map((file) => [
    '/' + file.fileName,
    file.type === 'asset' ? file.source : file.code,
  ]),
);
const evidence = resolve('.projects/scale/shapes');
mkdirSync(evidence, { recursive: true });
const dir = mkdtempSync(resolve(evidence, 'browser-'));
const port = process.env.SCRATCHTREE_SHAPES_PORT ?? '4674';
if (!/^\d{1,5}$/.test(port) || Number(port) > 65535 || Number(port) === 0)
  throw Error('SCRATCHTREE_SHAPES_PORT must be a valid port.');
const origin = 'http://127.0.0.1:' + port;
const hash = createHash('sha256');
for (const [path, bytes] of files) hash.update(path).update('\0').update(bytes);
console.info(
  JSON.stringify({
    engine,
    size,
    mode,
    origin,
    storage: dir,
    bundle: hash.digest('hex'),
    head: execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim(),
  }),
);

const browser = engine === 'webkit' ? webkit : chromium;
/** @type {import('@playwright/test').BrowserContext | undefined} */
let context;
let peakKiB = 0;
let peakBrowserRSSKiB = 0;
let exceeded = false;
function sample() {
  // LevelDB compaction may remove a file between du's readdir and stat.
  const disk = spawnSync('du', ['-sk', dir], { encoding: 'utf8' });
  const diskKiB = parseInt(disk.stdout, 10);
  if (Number.isFinite(diskKiB)) peakKiB = Math.max(peakKiB, diskKiB);
  const ps = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,command='], {
    encoding: 'utf8',
  });
  const processes = ps
    .trim()
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
    .filter((match) => match !== null);
  const parents = new Set(
    processes
      .filter((process) => process[4].includes(dir))
      .map((process) => process[1]),
  );
  for (;;) {
    const count = parents.size;
    for (const process of processes)
      if (parents.has(process[2])) parents.add(process[1]);
    if (count === parents.size) break;
  }
  const rss = processes.reduce(
    (total, process) =>
      parents.has(process[1]) ? total + Number(process[3]) : total,
    0,
  );
  peakBrowserRSSKiB = Math.max(rss, peakBrowserRSSKiB);
  if (diskKiB > 950 * 1024 && !exceeded) {
    exceeded = true;
    console.error('Stopping before the 1 GiB storage budget.');
    void context?.close().catch(() => {});
  }
}

let monitor;
try {
  context = await browser.launchPersistentContext(dir, {
    headless: true,
    serviceWorkers: 'block',
    ...(engine === 'chromium' && { args: ['--disable-background-networking'] }),
  });
  monitor = setInterval(sample, 1000);
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const body = files.get(url.pathname);
    if (!body) return route.abort();
    return route.fulfill({
      body: typeof body === 'string' ? body : Buffer.from(body),
      contentType: url.pathname.endsWith('.js')
        ? 'text/javascript'
        : 'text/html',
    });
  });
  const page = context.pages()[0] ?? (await context.newPage());
  page.on('console', (message) => console.info(message.text()));
  page.on('pageerror', (error) => console.error(error));
  await page.goto(origin + '/index.html');
  await page.waitForFunction(() => typeof window.shapeAudit === 'function');
  const input = {
    size: /** @type {'tiny' | 'initial' | 'long-term'} */ (size),
    mode: /** @type {'operators' | 'retention' | 'requests' | 'tree' | 'tree-root'} */ (
      mode
    ),
  };
  const result = await page.evaluate(
    ({ size, mode }) => window.shapeAudit(size, mode),
    input,
  );
  sample();
  if (exceeded)
    throw Error('The disposable profile exceeded its disk threshold.');
  console.info(JSON.stringify({ ...result, peakKiB, peakBrowserRSSKiB }));
} finally {
  clearInterval(monitor);
  if (context) await context.close();
  rmSync(dir, { recursive: true, force: true });
  console.info(
    JSON.stringify({ peakKiB, peakBrowserRSSKiB, disposed: true, exceeded }),
  );
}
