// From the worktree root with Node 24. stdout is JSONL, stderr is build output.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, webkit } from '@playwright/test';
import { buildKit } from './kit-build.ts';

const [label, engine, size, rounds, starts, mode = 'actions'] =
  process.argv.slice(2);
if (
  !label ||
  !/^[a-z0-9-]+$/.test(label) ||
  !['webkit', 'chromium'].includes(engine) ||
  !['tiny', '100', '1024'].includes(size) ||
  !Number.isInteger(+rounds) ||
  +rounds < 1 ||
  +rounds > 46 ||
  !Number.isInteger(+starts) ||
  +starts < 1 ||
  +starts > 20 ||
  !['actions', 'active'].includes(mode) ||
  process.argv.length > 8
)
  throw Error(
    'Expected label, webkit|chromium, tiny|100|1024, rounds (1–46), starts (1–20), and optional active.',
  );

const log = (row: object) => console.log(JSON.stringify(row));
const root = mkdtempSync(
  join(
    process.platform === 'darwin' ? '/private/tmp' : tmpdir(),
    'scratchtree-kit-',
  ),
);
async function run() {
  const source = buildKit(root, size === 'tiny');
  const { measureWorkspace }: typeof import('./workspace-actions.ts') =
    await import(
      pathToFileURL(
        join(root, 'tests/performance/catalog/workspace-actions.ts'),
      ).href
    );
  const dir = join(root, 'public-web-dist');
  const { release, files }: { release: string; files: { path: string }[] } =
    JSON.parse(readFileSync(join(dir, 'app-release.json'), 'utf8'));
  const policy = /^\s*Content-Security-Policy:\s*(.+)$/m.exec(
    readFileSync(join(dir, '_headers'), 'utf8'),
  )?.[1];
  if (!policy?.includes("connect-src 'self';"))
    throw Error('Expected a local-only build.');
  const allowed = new Set([
    ...files.map(({ path }) => path),
    '/app-release.json',
    '/offline-worker.js',
  ]);
  const server = createServer((request, response) => {
    const path = request.url?.split('?')[0] || '/';
    const file = path === '/' ? '/index.html' : path;
    if (request.method !== 'GET' || !allowed.has(file)) {
      response.writeHead(404).end();
      return;
    }
    response
      .writeHead(200, {
        'Content-Type':
          {
            '.js': 'application/javascript',
            '.css': 'text/css',
            '.json': 'application/json',
          }[extname(file)] ?? 'text/html',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': policy,
      })
      .end(readFileSync(join(dir, file)));
  });

  const context = await (
    engine === 'webkit' ? webkit : chromium
  ).launchPersistentContext(join(root, 'profile'), {
    serviceWorkers: 'allow',
    viewport: { width: 1320, height: 860 },
  });
  const page = context.pages()[0];
  const errors: string[] = [];
  try {
    await new Promise<void>((ready, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', ready);
    });
    const { port } = server.address() as import('node:net').AddressInfo;
    const origin = 'http://127.0.0.1:' + port + '/';
    await context.route('**/*', (route) => {
      if (route.request().url().startsWith(origin)) return route.continue();
      errors.push('Blocked external request.');
      return route.abort();
    });
    page.on('pageerror', (error) => {
      errors.push(error.message);
      log({ pageError: error.message, stack: error.stack });
    });
    page.on('console', (message) => {
      if (message.type() === 'error')
        log({ consoleError: message.text().slice(0, 500) });
    });
    page.setDefaultTimeout(15000);
    await page.goto(origin + '?' + label);
    await page.waitForFunction(() => !!window.full);
    log({
      label,
      engine,
      scale: size === 'tiny' ? 'tiny' : +size,
      repetitions: +rounds,
      openings: +starts,
      mode,
      source,
      release,
      assets: files.length,
      time: new Date(),
      version: context.browser()?.version(),
      quota: await page.evaluate(() => navigator.storage?.estimate()),
    });
    const scale = size === 'tiny' ? 100 : +size;
    const preload = await page.evaluate((n) => window.full.seed(n), scale);
    const offline = page.getByText('Ready to reopen offline', { exact: true });
    await offline.waitFor({ timeout: 70000 });
    if (
      (await page
        .locator('meta[name="scratchtree-release"]')
        .getAttribute('content')) !== release
    )
      throw Error('Unexpected public-web release.');
    await context.setOffline(true);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    log({ preloaded: preload.notes, serverClosed: true });
    await measureWorkspace(
      page,
      scale,
      +rounds,
      +starts,
      mode === 'active',
      log,
    );
    await page.evaluate(() => window.full.open());
    await offline.waitFor();
    const verified = await page.evaluate(() => ({
      release: document.querySelector<HTMLMetaElement>(
        'meta[name="scratchtree-release"]',
      )?.content,
      controlled: !!navigator.serviceWorker.controller,
      online: navigator.onLine,
      workspaces: document.querySelectorAll('.note-stream').length,
      loaded: window.full.state().loaded,
    }));
    if (errors.length) throw Error(errors.join(' '));
    if (
      !verified.controlled ||
      verified.online ||
      verified.release !== release ||
      verified.workspaces !== 1 ||
      !verified.loaded
    )
      throw Error('Offline workspace verification failed.');
    log({ offline: verified });
  } catch (error) {
    log({
      diagnostic: await page
        .evaluate(() => ({
          text: document.body.innerText.slice(-500),
          active: document.activeElement?.outerHTML.slice(0, 150),
          controlled: !!navigator.serviceWorker?.controller,
          online: navigator.onLine,
        }))
        .catch(() => null),
    });
    throw error;
  } finally {
    if (server.listening) server.close();
    await context.close();
  }
}

try {
  await run();
} catch (error) {
  log({
    failure: String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
