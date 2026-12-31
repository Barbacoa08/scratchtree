import { crashDuringSweep } from './interrupt.mjs';
import { deadline } from '../integrated/resources.ts';
import { chromium, webkit } from '@playwright/test';
import { build } from 'vite';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statfsSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [size, mode, engine = 'chromium'] = process.argv.slice(2);
const interrupt = mode === 'retention-crash';
if (
  (interrupt && engine !== 'chromium') ||
  !['tiny', 'initial', 'long-term'].includes(size) ||
  ![
    'operators',
    'retention',
    'retention-crash',
    'requests',
    'tree',
    'tree-root',
    'tree-root-full',
  ].includes(mode) ||
  (mode === 'tree-root-full' && size === 'tiny') ||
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
const full = mode === 'tree-root-full' || (interrupt && size !== 'tiny');
const budgetKiB = full ? 4200 * 1024 : 950 * 1024;
function freeBytes() {
  const { bavail, bsize } = statfsSync(evidence, { bigint: true });
  return bavail * bsize;
}
if (full && freeBytes() < 12_500_000_000n)
  throw Error('Full shape checks require at least 12.5 GB free.');
const port = process.env.SCRATCHTREE_SHAPES_PORT ?? '4674';
if (!/^\d{1,5}$/.test(port) || Number(port) > 65535 || Number(port) === 0)
  throw Error('SCRATCHTREE_SHAPES_PORT must be a valid port.');
const origin = 'http://127.0.0.1:' + port;
const hash = createHash('sha256');
for (const [path, bytes] of files) hash.update(path).update('\0').update(bytes);
const browser = engine === 'webkit' ? webkit : chromium;
/** @type {import('@playwright/test').BrowserContext | undefined} */
let context;
let peakKiB = 0;
let peakBrowserRSSKiB = 0;
let exceeded = false;
function sample() {
  // LevelDB compaction may remove a file between du's readdir and stat.
  const measure = () =>
    spawnSync('du', ['-sk', dir], { encoding: 'utf8', timeout: 5000 });
  let disk = measure();
  if (disk.status !== 0) disk = measure();
  if (disk.status !== 0)
    throw disk.error ?? Error('Could not measure browser profile.');
  const diskKiB = parseInt(disk.stdout, 10);
  if (!Number.isFinite(diskKiB)) throw Error('Invalid disk usage sample.');
  peakKiB = Math.max(peakKiB, diskKiB);
  if (diskKiB > budgetKiB || (full && freeBytes() < 8_250_000_000n)) {
    exceeded = true;
    throw Error('Stopping at the storage safety limit.');
  }
  const ps = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,command='], {
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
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
}

/** @param {import('@playwright/test').BrowserContext} context */
async function run(context) {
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
  async function openPage(page = context.pages()[0]) {
    page ??= await context.newPage();
    page.on('console', (message) => console.info(message.text()));
    page.on('pageerror', (error) => console.error(error));
    await page.goto(origin + '/index.html');
    await page.waitForFunction(() => typeof window.shapeAudit === 'function');
    return page;
  }
  let page = await openPage();
  const input = {
    size: /** @type {'tiny' | 'initial' | 'long-term'} */ (size),
    mode: /** @type {'operators' | 'retention' | 'retention-crash' | 'requests' | 'tree' | 'tree-root' | 'tree-root-full'} */ (
      mode
    ),
  };
  if (interrupt) {
    await crashDuringSweep(page, input.size);
    page = await openPage(await context.newPage());
  }
  return page.evaluate(
    ({ size, mode, resume }) => window.shapeAudit(size, mode, resume),
    { ...input, resume: interrupt },
  );
}

let monitor;
let timeout;
const head = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
  timeout: 5000,
}).trim();
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const interrupted = new AbortController();
/** @param {NodeJS.Signals} signal */
function stop(signal) {
  interrupted.abort(Error('Tree check interrupted by ' + signal + '.'));
}
const dir = mkdtempSync(resolve(evidence, 'browser-'));
try {
  for (const signal of signals) process.on(signal, stop);
  console.info(
    JSON.stringify({
      engine,
      size,
      mode,
      origin,
      storage: dir,
      bundle: hash.digest('hex'),
      head,
    }),
  );

  context = await browser.launchPersistentContext(dir, {
    headless: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    serviceWorkers: 'block',
    ...(engine === 'chromium' && {
      args: [
        '--disable-background-networking',
        '--disable-breakpad',
        '--disable-crash-reporter',
      ],
    }),
  });
  // Use one shutdown path for a test failure, resource limit, and timeout.
  interrupted.signal.throwIfAborted();
  const guard = new Promise((_, reject) => {
    interrupted.signal.addEventListener(
      'abort',
      () => reject(interrupted.signal.reason),
      { once: true },
    );
    timeout = setTimeout(
      () => reject(Error('Tree check exceeded 20 minutes.')),
      20 * 60_000,
    );
    monitor = setInterval(() => {
      try {
        sample();
      } catch (error) {
        reject(error);
      }
    }, 1000);
  });
  const result = await Promise.race([run(context), guard]);
  sample();
  console.info(JSON.stringify({ ...result, peakKiB, peakBrowserRSSKiB }));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  clearInterval(monitor);
  clearTimeout(timeout);
  let disposed = false;
  try {
    if (context)
      await deadline('Closing the disposable browser', 40_000, context.close());
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    disposed = true;
  } catch (error) {
    console.error('Could not clean up the disposable browser.', error);
  } finally {
    for (const signal of signals) process.off(signal, stop);
    if (interrupted.signal.aborted) process.exitCode = 1;
    console.info(
      JSON.stringify({ peakKiB, peakBrowserRSSKiB, disposed, exceeded }),
    );
  }
  if (!disposed) {
    // Preserve a profile if shutdown was uncertain. Playwright's process exit
    // hook can close a stalled browser. Flush the retained path before exit.
    writeSync(2, JSON.stringify({ disposed, disposablePath: dir }) + '\n');
    process.exit(1);
  }
}
