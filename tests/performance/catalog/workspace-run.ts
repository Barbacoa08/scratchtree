// Node 24. Run from the repository root and redirect stdout to a JSONL file.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { chromium, webkit } from '@playwright/test';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { build } from 'vite';
import { measureWorkspace } from './workspace-actions.ts';

const [label, engine, size, repetitions, openings, mode = 'actions'] =
  process.argv.slice(2);
if (
  !label ||
  !/^[a-z0-9-]+$/.test(label) ||
  !['webkit', 'chromium'].includes(engine) ||
  !['100', '1024'].includes(size) ||
  !Number.isInteger(+repetitions) ||
  +repetitions < 1 ||
  +repetitions > 46 ||
  !Number.isInteger(+openings) ||
  +openings < 1 ||
  +openings > 20 ||
  !['actions', 'active'].includes(mode) ||
  process.argv.length > 8
)
  throw Error(
    'Expected run name, webkit|chromium, 100|1024, repetitions (1–46), openings (1–20), and optional active.',
  );

const root = resolve('tests/performance/catalog');
const outDir = resolve(
  '.projects/catalog-measurements',
  label + '-workspace-dist',
);
const log = (row: object) => console.log(JSON.stringify(row));
const server = createServer((req, res) => {
  const path = req.url!.split('?')[0];
  try {
    if (!/^\/(assets\/[\w.-]+)?$/.test(path)) throw Error();
    const body = readFileSync(
      outDir + (path === '/' ? '/workspace.html' : path),
    );
    res.writeHead(200, {
      'Content-Type':
        { '.js': 'application/javascript', '.css': 'text/css' }[
          extname(path)
        ] ?? 'text/html',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
async function run() {
  await build({
    configFile: false,
    resolve: {
      alias: {
        '../platform/web-workspace': resolve(root, 'workspace-opener.ts'),
      },
    },
    root,
    plugins: [svelte({ configFile: false })],
    logLevel: 'error',
    worker: { format: 'es' },
    build: {
      outDir,
      target: 'es2022',
      rollupOptions: { input: resolve(root, 'workspace.html') },
    },
  });
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', ready);
  });
  const { port } = server.address() as import('node:net').AddressInfo;
  const origin = 'http://127.0.0.1:' + port + '/';
  const browser = await (engine === 'webkit' ? webkit : chromium).launch();
  try {
    const page = await browser.newPage({
      serviceWorkers: 'block',
      viewport: { width: 1320, height: 860 },
    });
    await page
      .context()
      .route('**/*', (route) =>
        route.request().url().startsWith(origin)
          ? route.continue()
          : route.abort(),
      );
    const errors: string[] = [];
    page.on('pageerror', (error) => {
      errors.push(error.message);
      log({ pageError: error.message, stack: error.stack });
    });
    page.on('console', (message) => {
      if (message.type() === 'error')
        log({ consoleError: message.text().slice(0, 500) });
    });
    page.setDefaultTimeout(15000);
    try {
      await page.goto(origin + '?' + label);
      await page.waitForFunction(() => !!window.full);
      log({
        label,
        engine,
        scale: +size,
        repetitions: +repetitions,
        openings: +openings,
        mode,
        time: new Date(),
        version: browser.version(),
        quota: await page.evaluate(() => navigator.storage?.estimate()),
      });
      await measureWorkspace(
        page,
        +size,
        +repetitions,
        +openings,
        mode === 'active',
        log,
      );
      if (errors.length) throw Error(errors.join(' '));
    } catch (error) {
      log({
        diagnostic: await page
          .evaluate(() => {
            const selected =
              document.querySelector<HTMLElement>('article.primary');
            const stream = document.querySelector('.note-stream');
            return {
              text: document.body.innerText.slice(-500),
              active: document.activeElement?.outerHTML.slice(0, 200),
              selected: selected?.dataset.entryId,
              selectedRect: selected?.getBoundingClientRect().toJSON(),
              viewport: stream?.getBoundingClientRect().toJSON(),
              scrollTop: stream?.scrollTop,
              scrollHeight: stream?.scrollHeight,
              status: document.querySelector('.stream-header')?.textContent,
            };
          })
          .catch(() => null),
      });
      throw error;
    }
  } finally {
    await browser.close();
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
  if (server.listening) server.close();
}
