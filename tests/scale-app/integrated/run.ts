import { deepStrictEqual } from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  arch,
  cpus,
  platform,
  release as osRelease,
  tmpdir,
  totalmem,
} from 'node:os';
import { extname, join } from 'node:path';
import {
  chromium,
  expect,
  webkit,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import { installInputClock } from './input-clock.ts';
import { deadline, resources } from './resources.ts';
import { accountOrigin, buildEditor, issuer } from './build.ts';
import {
  actionTable,
  composer,
  editableReload,
  exercise,
  indexReady,
} from './actions.ts';
import { button, mockAccount, signIn } from './mock-account.ts';

const [size, engine, account, ready, active, reloads] = process.argv.slice(2);
const valid = (value: string | undefined, max: number) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= max;
};
if (
  !['tiny', 'initial', 'long-term', 'quota'].includes(size) ||
  !['webkit', 'chromium'].includes(engine) ||
  !['local', 'mock'].includes(account) ||
  (ready !== undefined && !valid(ready, 46)) ||
  (active !== undefined && !valid(active, 24)) ||
  (reloads !== undefined && !valid(reloads, 20)) ||
  process.argv.length > 8
)
  throw Error(
    'Usage: run.ts tiny|initial|long-term|quota webkit|chromium local|mock [ready rounds] [indexing rounds] [reloads]',
  );
const rounds = Number(ready ?? (size === 'tiny' ? 3 : 46));
const concurrent = Number(
  active ?? (size === 'tiny' ? 2 : size === 'initial' ? 22 : 24),
);
const openings = Number(reloads ?? (size === 'tiny' ? 2 : 20));
const sizeMiB = size === 'long-term' ? 1024 : 100;
const synced = account === 'mock';
const log = (row: object) => console.log(JSON.stringify(row));
const full = size === 'initial' || size === 'long-term';
const originalTemporaryDirectory = process.env.TMPDIR;
const root = mkdtempSync(join(tmpdir(), 'scratchtree-integrated-'));
let guard!: ReturnType<typeof resources>;
let opening: Promise<BrowserContext> | undefined;
let context: BrowserContext | undefined;
let building: ReturnType<typeof buildEditor> | undefined;
let listening: ReturnType<typeof createServer> | undefined;

function stage<T>(label: string, ms: number, work: Promise<T>) {
  return deadline(label, ms, work).catch((error: Error) => {
    guard.stop(error);
    throw error;
  });
}

function contentType(path: string) {
  return (
    {
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.json': 'application/json',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.woff2': 'font/woff2',
    }[extname(path)] ?? 'text/html'
  );
}

async function run() {
  building = buildEditor(root, size === 'tiny', synced, guard.signal, log);
  const { directory, fixture, storageId, source } = await building;
  guard.signal.throwIfAborted();
  const release: {
    release: string;
    storage: string;
    files: { path: string }[];
  } = JSON.parse(readFileSync(join(directory, 'app-release.json'), 'utf8'));
  const csp = /^\s*Content-Security-Policy:\s*(.+)$/m.exec(
    readFileSync(join(directory, '_headers'), 'utf8'),
  )?.[1];
  const connect = synced ? `'self' ${issuer} ${accountOrigin};` : "'self';";
  if (!csp?.includes('connect-src ' + connect))
    throw Error('Unexpected catalog network policy.');
  const allowed = new Set([
    ...release.files.map(({ path }) => path),
    '/app-release.json',
    '/catalog-worker.js',
  ]);
  let proxyRefusals = 0;
  const server = (listening = createServer((request, response) => {
    const path = request.url?.split('?')[0] ?? '/';
    try {
      if (request.url && /^https?:/.test(request.url)) {
        proxyRefusals++;
        guard.stop(
          Error('The loopback proxy refused an external HTTP request.'),
        );
        return response.writeHead(403).end();
      }
      if (request.method !== 'GET') return response.writeHead(404).end();
      if (path === '/__scale_seed')
        return response
          .writeHead(200, {
            'Content-Type': 'text/html',
            'Cache-Control': 'no-store',
          })
          .end(
            '<!doctype html><meta charset="utf-8"><script src="/__scale_fixture.js"></script>',
          );
      if (path === '/__scale_fixture.js')
        return response
          .writeHead(200, { 'Content-Type': 'application/javascript' })
          .end(fixture);
      const file = path === '/' ? '/index.html' : path;
      if (!allowed.has(file)) return response.writeHead(404).end();
      const bytes = readFileSync(join(directory, file));
      response
        .writeHead(200, {
          'Content-Type': contentType(file),
          'Cache-Control': 'no-store',
          'Content-Security-Policy': csp,
          ...(file === '/catalog-worker.js' && {
            'Service-Worker-Allowed': '/',
          }),
        })
        .end(bytes);
    } catch {
      guard.stop(
        Error(
          'Loopback asset response failed for ' + request.method + ' ' + path,
        ),
      );
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  }));
  // A request escaping Playwright interception can only reach this refusing
  // loopback proxy. Same-origin app traffic bypasses the proxy.
  server.on('error', (error) => guard.stop(error));
  server.on('connect', (_request, socket) => {
    proxyRefusals++;
    socket.on('error', () => socket.destroy());
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    guard.stop(
      Error(
        'The loopback proxy refused an external CONNECT. The browser bypassed mock interception.',
      ),
    );
  });
  try {
    await new Promise<void>((done, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', done);
    });
    guard.signal.throwIfAborted();
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    opening = (engine === 'webkit' ? webkit : chromium).launchPersistentContext(
      join(root, 'profile'),
      {
        serviceWorkers: 'allow',
        timeout: 30_000,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        viewport: { width: 1320, height: 860 },
        proxy: { server: origin, bypass: '127.0.0.1' },
        ...(engine === 'chromium' && {
          args: ['--disable-background-networking'],
        }),
      },
    );
    context = await opening;
    guard.signal.throwIfAborted();
    const mock = mockAccount(origin, synced);
    const routeErrors: string[] = [];
    await context.route('**/*', async (route) => {
      try {
        await mock.route(route);
      } catch {
        const request = route.request();
        const path = new URL(request.url()).pathname.replace(
          /^(\/my\/[^/]+)\/.+$/,
          '$1/[key]',
        );
        const reason = 'Mock route failed for ' + request.method() + ' ' + path;
        routeErrors.push(reason);
        guard.stop(Error(reason));
        await deadline('Aborting failed route', 2000, route.abort()).catch(
          () => {},
        );
      }
    });
    await context.addInitScript(installInputClock);
    const probe = context.pages()[0];
    await probe.goto(origin + '/__scale_seed');
    await probe.waitForFunction(() => !!window.scaleFixture);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.setDefaultTimeout(30_000);
    page.setDefaultNavigationTimeout(60_000);
    log({
      size,
      engine,
      browser: context.browser()?.version(),
      account,
      source,
      release: release.release,
      origin,
      time: new Date(),
      environment: {
        node: process.version,
        platform: platform(),
        osRelease: osRelease(),
        arch: arch(),
        cpu: cpus()[0]?.model,
        memoryBytes: totalmem(),
        viewport: { width: 1320, height: 860 },
      },
      limits: {
        diskBytes: guard.budget,
        freeBeforeRunBytes: guard.floor,
        trialMs: guard.lifetimeMs,
      },
      ...(size !== 'quota' && { rounds, concurrent, openings }),
    });
    let completed = false;
    try {
      if (size === 'quota')
        await quotaTrial(page, probe, origin, storageId, mock);
      else {
        const seeded = await stage(
          'Scale seed',
          full ? 10 * 60_000 : 60_000,
          probe.evaluate(
            ({ mib, storageId }) => window.scaleFixture.seed(mib, storageId),
            { mib: sizeMiB, storageId },
          ),
        );
        log({ seeded });
        await openEditor(page, origin, release.release);
        if (synced) {
          await signIn(page);
          if (seeded.bytes > 36_000_000) await pauseVisible(page);
          else
            await expect
              .poll(() => mock.head()?.bytes, { timeout: 45_000 })
              .toBe(seeded.bytes);
        } else await context.setOffline(true);
        const table = actionTable(log);
        for (let i = 0; i < openings; i++) {
          const sample = await editableReload(page);
          log({ action: 'reload', ...sample });
          table.add('Reload to editable composer', 'reload', sample.ms);
          // Aborting a prior startup build by reloading is expected. The final
          // reload is also the start of the concurrent action trial.
        }
        const ids: string[] = [];
        await exercise(
          page,
          concurrent,
          true,
          seeded.widest,
          ids,
          seeded,
          table,
          log,
        );
        log({
          startupIndexMs: await stage(
            'Startup indexing',
            full ? 8 * 60_000 : 45_000,
            indexReady(page),
          ),
        });
        const samples = await exercise(
          page,
          rounds,
          false,
          seeded.widest,
          ids,
          seeded,
          table,
          log,
        );
        await verifySearchScopes(page, ids);
        await editableReload(page);
        if (synced) await button(page, 'Sign out').waitFor();
        const verification = await stage(
          'Reload verification',
          90_000,
          probe.evaluate(
            ({ mib, storageId, epoch, ids }) =>
              window.scaleFixture.verify(mib, storageId, epoch, ids),
            { mib: sizeMiB, storageId, epoch: seeded.epoch, ids },
          ),
        );
        log({ verification });
        const reference = await stage(
          'Search reference',
          full ? 8 * 60_000 : 45_000,
          probe.evaluate((mib) => window.scaleFixture.expected(mib), sizeMiB),
        );
        for (const [query, sample] of samples)
          deepStrictEqual(sample, reference[query], query);
        log({ verifiedQueries: samples.size });
        if (synced && seeded.bytes > 36_000_000 && mock.head())
          throw Error('The above-cap workload unexpectedly published.');
        if (!synced) {
          const controlled = await page.evaluate(
            () => !!navigator.serviceWorker.controller && !navigator.onLine,
          );
          if (!controlled) throw Error('Expected the offline catalog worker.');
        }
        table.report();
      }
      if (errors.length || mock.blocked.length || proxyRefusals)
        throw Error(
          JSON.stringify({ errors, blocked: mock.blocked, proxyRefusals }),
        );
      completed = true;
    } finally {
      log({
        requests: mock.counts,
        blocked: mock.blocked,
        proxyRefusals,
        errors,
        routeErrors,
      });
      if (!completed && !page.isClosed())
        log({
          lastView: await deadline(
            'Failure view text',
            2000,
            page.evaluate(
              () =>
                document
                  .querySelector<HTMLDialogElement>('dialog[open]')
                  ?.innerText.slice(0, 400) ??
                document
                  .querySelector<HTMLElement>('.stream-header')
                  ?.innerText.slice(0, 400),
            ),
          ).catch(() => null),
        });
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function openEditor(page: Page, origin: string, release: string) {
  await page.goto(origin + '/');
  await composer(page).waitFor();
  await page
    .getByText('Ready to reopen offline', { exact: true })
    .waitFor({ timeout: 60_000 });
  const stamp = await page
    .locator('meta[name="scratchtree-release"]')
    .getAttribute('content');
  if (stamp !== release || (await page.locator('.note-stream').count()) !== 1)
    throw Error('Expected one workspace on the tested release.');
}

async function pauseVisible(page: Page) {
  await page
    .getByText(/Sync is paused above 36 MB/)
    .first()
    .waitFor({ timeout: 45_000 });
}

async function verifySearchScopes(page: Page, ids: string[]) {
  const search = page.locator('#search');
  const find = async (value: string, total: number) => {
    await search.fill(value);
    await page.waitForFunction(
      ({ value, total }) => {
        const state = window.full.state();
        return (
          state.query === value &&
          !state.searchPending &&
          state.searchResults?.total === total &&
          document.querySelectorAll('.note-stream [data-entry-id]').length ===
            Math.min(total, 50)
        );
      },
      { value, total },
    );
  };
  await search.fill('review');
  await search.fill('review cedar');
  await find('zqxmissingnotebookphrase', 0);
  await find('Scale check', 0);
  await search.fill('');
  await button(page, 'Trash').click();
  await find('Scale check', ids.length);
  const visible = await page
    .locator('.note-stream [data-entry-id]')
    .evaluateAll((cards) =>
      cards.map((card) => card.getAttribute('data-entry-id')),
    );
  deepStrictEqual(visible, ids.toReversed().slice(0, 50));
  await search.fill('');
  log({ indexedChanges: { live: 0, trash: ids.length } });
}

async function quotaTrial(
  page: Page,
  probe: Page,
  origin: string,
  storageId: string,
  mock: ReturnType<typeof mockAccount>,
) {
  await stage(
    'Quota seed',
    60_000,
    probe.evaluate(
      (storageId) => window.scaleFixture.seedStorageLimit(false, storageId),
      storageId,
    ),
  );
  const release = await page.request
    .get(origin + '/app-release.json')
    .then((r) => r.json());
  await openEditor(page, origin, release.release);
  const dialog = page.getByRole('dialog', { name: 'View Storage' });
  const viewStorage = page
    .locator('#workspace-help .library')
    .getByRole('button', { name: 'View Storage' });
  await button(page, 'Show Help & support').click();
  await viewStorage.click();
  await expect(dialog).toContainText('36 MB including 1 MB in Trash');
  await expect(dialog).not.toContainText('Free up');
  await button(page, 'Close').click();
  await button(page, 'Hide Help & support').click();
  if (synced) {
    await signIn(page);
    await expect
      .poll(() => mock.head()?.bytes, { timeout: 90_000 })
      .toBe(36_000_000);
    const details = button(page, 'Show Details');
    if (await details.isVisible()) await details.click();
    await page
      .locator('.sync-status-summary:visible')
      .filter({ hasText: 'Up to date' })
      .first()
      .waitFor({ timeout: 15_000 });
  }
  const source = '雪🌲';
  await composer(page).fill(source);
  await button(page, 'Save note').click();
  const card = page
    .locator('article[data-entry-id]')
    .filter({ hasText: source });
  await card.waitFor();
  const id = await card.getAttribute('data-entry-id');
  if (!id) throw Error('No acknowledged overage capture.');
  await button(page, 'Show Help & support').click();
  await viewStorage.click();
  await expect(dialog).toContainText('Free up at least 7 bytes');
  await button(page, 'Close').click();
  await button(page, 'Hide Help & support').click();
  if (synced) {
    await pauseVisible(page);
    if (mock.head()?.bytes !== 36_000_000)
      throw Error('The above-cap capture changed the published head.');
  }
  await editableReload(page);
  if (synced) await button(page, 'Sign out').waitFor();
  await expect(card).toHaveAttribute('data-entry-id', id);
  const localBytes = await probe.evaluate(
    ({ storageId, id, source }) =>
      window.scaleFixture.verifyCapacity(storageId, id, source),
    { storageId, id, source },
  );
  log({
    quota: {
      before: 36_000_000,
      localBytes,
      confirmedBytes: mock.head()?.bytes,
      savedId: id,
    },
  });
}

const interrupts = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const onInterrupt = (signal: NodeJS.Signals) =>
  guard?.stop(Error('Trial interrupted by ' + signal + '.'));
let work: Promise<void> | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
try {
  guard = resources(root, full);
  process.env.TMPDIR = root;
  for (const signal of interrupts) process.on(signal, onInterrupt);
  await guard.start();
  timer = setTimeout(
    () => guard.stop(Error('Integrated trial deadline exceeded.')),
    guard.lifetimeMs,
  );
  const failure = new Promise<never>((_resolve, reject) => {
    if (guard.signal.aborted) reject(guard.signal.reason);
    else
      guard.signal.addEventListener(
        'abort',
        () => reject(guard.signal.reason),
        { once: true },
      );
  });
  work = run();
  await Promise.race([work, failure]);
} catch (error) {
  log({
    failure: String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  function cleanupFailure(error: unknown) {
    log({ cleanupFailure: String(error) });
    process.exitCode = 1;
  }
  listening?.close();
  listening?.closeAllConnections();
  try {
    // The build signal kills each command group. Await that shutdown before
    // removing its files, even if the trial race has already returned.
    await building?.catch(() => {});
    const opened = context ?? (await opening?.catch(() => undefined));
    if (opened)
      await deadline('Closing the disposable browser', 40_000, opened.close());
    await deadline(
      'Finishing trial diagnostics',
      5000,
      work?.catch(() => {}) ?? Promise.resolve(),
    );
    await guard?.finish().catch(cleanupFailure);
    if (guard?.signal.aborted && !process.exitCode)
      cleanupFailure(guard.signal.reason);
    rmSync(root, { recursive: true, force: true });
    disposed = true;
  } catch (error) {
    cleanupFailure(error);
  } finally {
    for (const signal of interrupts) process.off(signal, onInterrupt);
    if (originalTemporaryDirectory === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTemporaryDirectory;
    log({
      highestKiB: guard?.highestKiB ?? 0,
      storageBudgetExceeded: guard?.storageBudgetExceeded ?? false,
      disposed,
      ...(!disposed && { disposablePath: root }),
    });
  }
  // Playwright's process exit hook kills its browser process group if the
  // normal close path stalls. Preserve that directory for inspection.
  if (!disposed) {
    // A forced exit can truncate buffered JSONL when output is piped.
    writeSync(2, JSON.stringify({ disposed, disposablePath: root }) + '\n');
    process.exit(1);
  }
}
