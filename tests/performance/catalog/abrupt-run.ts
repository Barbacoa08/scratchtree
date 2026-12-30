// Node 24. From the repository root, run with tiny, 100, or 1024.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, resolve } from 'node:path';
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { build } from 'vite';
import type { Receipt } from '../../../src/lib/catalog/database.ts';

const [scale] = process.argv.slice(2);
if (process.argv.length !== 3 || !['tiny', '100', '1024'].includes(scale))
  throw Error('Expected workload tiny, 100, or 1024.');
const owner = 'abcdef10-1000-4000-a000-000000000000';
const savedText = 'Acknowledged **capture** 雪🌳';
const heldText = 'Protected *submission* é🌲';
const log = (row: object) => console.log(JSON.stringify(row));
const root = resolve('tests/performance/catalog');
const runDirectory = await mkdtemp(resolve(tmpdir(), 'scratchtree-abrupt-'));
const outDir = resolve(runDirectory, 'workspace');
const userData = resolve(runDirectory, 'chromium');
const server = createServer(async (request, response) => {
  const path = request.url?.split('?')[0] ?? '';
  try {
    if (!/^\/(assets\/[\w.-]+)?$/.test(path)) throw Error('Unexpected path.');
    const body = await readFile(
      outDir + (path === '/' ? '/workspace.html' : path),
    );
    response.writeHead(200, {
      'Content-Type':
        { '.js': 'application/javascript', '.css': 'text/css' }[
          extname(path)
        ] ?? 'text/html',
      'Cache-Control': 'no-store',
    });
    response.end(body);
  } catch {
    response.writeHead(404).end();
  }
});

let context: BrowserContext | undefined;

async function open(origin: string) {
  context = await chromium.launchPersistentContext(userData, {
    acceptDownloads: true,
    downloadsPath: resolve(runDirectory, 'downloads'),
    serviceWorkers: 'block',
    viewport: { width: 1320, height: 860 },
    args: [
      '--disable-background-networking',
      '--disable-breakpad',
      '--disable-crash-reporter',
    ],
  });
  await context.route('**/*', (route) =>
    route.request().url().startsWith(origin) ? route.continue() : route.abort(),
  );
  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(20_000);
  await page.goto(origin + '?abrupt-' + scale);
  await page.waitForFunction(() => !!window.full);
  return page;
}

async function terminate() {
  assert(context);
  const browser = context.browser();
  assert(browser);
  const session = await browser.newBrowserCDPSession();
  await Promise.all([
    context.waitForEvent('close', { timeout: 15_000 }),
    session.send('Browser.crash').catch((error: Error) => {
      if (!/closed|disconnected/i.test(error.message)) throw error;
    }),
  ]);
  assert.equal(browser.isConnected(), false);
  context = undefined;
}

async function openOwner(page: Page) {
  await page
    .getByRole('button', {
      name: scale === 'tiny' ? 'Open tree Folder 0' : /^Open tree Notebook 00/,
    })
    .click();
  await page.waitForFunction(
    (owner) => window.full.state().snapshot.window?.location.itemId === owner,
    owner,
  );
}

async function submit(page: Page, text: string) {
  const input = page.getByRole('textbox', { name: 'New note Markdown' });
  await input.fill(text);
  await input.press('Enter');
}

async function run(origin: string) {
  let page = await open(origin);
  const seed = await page.evaluate(
    async (size) =>
      size === 'tiny'
        ? (await window.full.pressure()).seedCrashFixture()
        : window.full.seed(Number(size)),
    scale,
  );
  log({ scale, browser: context?.browser()?.version(), seed });
  const queue = () =>
    page.evaluate(
      async (count) => (await window.full.pressure()).crashQueue(count),
      seed.pending,
    );
  const originalQueue = await queue();
  assert.equal(originalQueue.original, seed.pending);
  await page.evaluate(() => window.full.open());
  await openOwner(page);
  await page.evaluate(async (text) => {
    (await window.full.pressure()).watchAcknowledgment(text);
  }, savedText);
  await submit(page, savedText);
  const acknowledged = await page.waitForFunction(() => {
    const id = window.abruptSaved;
    return (
      id &&
      document.querySelector(`article[data-entry-id="${id}"] .note-body`) &&
      id
    );
  });
  const value = await acknowledged.jsonValue();
  if (typeof value !== 'string')
    throw Error('Capture acknowledgment is missing its note ID.');
  const saved = value;
  await terminate();
  log({ interrupted: 'acknowledged and rendered capture', saved });

  let savedReceipt: Receipt | undefined;
  async function verifySaved(holds: number, recovery: number, absent?: string) {
    const result = await page.evaluate(
      async ({ saved, absent }) =>
        (await window.full.pressure()).inspectCrash(saved, absent),
      { saved, absent },
    );
    assert.deepEqual(await queue(), originalQueue);
    assert.equal(result.items, seed.notes + 1);
    assert.equal(result.pending, seed.pending + 1);
    assert.equal(result.sequence, seed.pending + 1);
    assert.equal(result.receipts, seed.pending + 1);
    assert.equal(result.width, seed.width + 1);
    assert.equal(result.last, saved);
    assert.equal(result.copies, 1);
    assert.equal(result.holds, holds);
    assert.equal(result.recovery, recovery);
    assert.equal(result.heldCopies, 0);
    assert.equal(result.heldWritten, false);
    const { item, receipt } = result;
    assert(receipt);
    const { command } = receipt;
    assert.equal(command.change.kind, 'capture');
    assert.equal(command.change.request.id, saved);
    assert.equal(command.change.request.markdown, savedText);
    assert.deepEqual(command.change.request.location, {
      scope: 'live',
      itemId: owner,
    });
    assert.equal(item.id, saved);
    assert.equal(item.kind, 'note');
    assert.equal(item.parentId, owner);
    assert.equal(item.markdown, savedText);
    assert.equal(item.deletedAt, null);
    assert.equal(item.createdAt, command.at);
    if (savedReceipt) assert.deepEqual(receipt, savedReceipt);
    else savedReceipt = receipt;
    return {
      items: result.items,
      receipts: result.receipts,
      width: result.width,
      ...originalQueue,
      holds,
      recovery,
    };
  }

  page = await open(origin);
  await page.evaluate(() => window.full.open());
  log({ firstRestart: await verifySaved(0, 0) });
  await openOwner(page);
  await page.evaluate(async (text) => {
    (await window.full.pressure()).pauseCaptureCommit(text);
  }, heldText);
  await submit(page, heldText);
  const gate = await page.waitForFunction(() => window.abruptPaused);
  const command = await gate.jsonValue();
  assert(command);
  assert.equal(command.change.kind, 'capture');
  const held = command.change.request.id;
  assert.equal(command.change.request.markdown, heldText);
  assert.deepEqual(command.change.request.location, {
    scope: 'live',
    itemId: owner,
  });
  const before = await page.evaluate(() => window.full.recovery());
  assert.deepEqual(before.holds, [
    { epoch: originalQueue.epoch, id: command.id, command },
  ]);
  assert.deepEqual(before.conflicts, []);
  assert.deepEqual(before.recovery, []);
  await terminate();
  log({ interrupted: 'protected before commit', held, operation: command.id });

  page = await open(origin);
  await assert.rejects(
    page.evaluate(() => window.full.open()),
    /interrupted/i,
  );
  await page.getByRole('heading', { name: /interrupted/i }).waitFor();
  const reviewed = await page.evaluate(() => window.full.recovery());
  assert.deepEqual(reviewed, before);
  log({ secondRestart: await verifySaved(1, 0, held) });
  await page.getByRole('button', { name: 'Prepare recovery file' }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download recovery file' }).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'scratchtree-interrupted.json');
  assert.deepEqual(
    JSON.parse(await readFile(await download.path(), 'utf8')),
    reviewed,
  );
  await page
    .getByRole('checkbox', { name: 'I saved and checked the recovery file.' })
    .check();
  await page.getByRole('button', { name: 'Archive and open notes' }).click();
  log({ downloadVerified: true });
  await page.getByRole('textbox', { name: 'New note Markdown' }).waitFor();
  await terminate();
  log({ interrupted: 'archived and workspace reopened', held });

  page = await open(origin);
  const archived = await page.evaluate(() => window.full.recovery());
  assert.deepEqual(archived.holds, []);
  assert.deepEqual(archived.conflicts, []);
  assert.deepEqual(archived.recovery, [
    {
      epoch: originalQueue.epoch,
      index: 0,
      id: command.id,
      record: {
        id: command.id,
        kind: 'source',
        reason: 'unknown',
        recordedAt: command.at,
        originEpoch: originalQueue.epoch,
        itemId: held,
        markdown: heldText,
      },
    },
  ]);
  await assert.rejects(
    page.evaluate((review) => window.full.archiveInterrupted(review), reviewed),
    /changed/i,
  );
  await page.evaluate(() => window.full.open());
  log({
    thirdRestart: await verifySaved(0, 1, held),
    archivedExactlyOnce: true,
  });

  // Stop after the real IDB transaction has resolved, but deliberately
  // withhold its promise from the controller. No acknowledgment can escape.
  await openOwner(page);
  const unanswered = 'Committed before acknowledgment 雪';
  await page.evaluate(async (text) => {
    const probe = await window.full.pressure();
    probe.watchAcknowledgment(text);
    probe.pauseCaptureCommit(text, true);
  }, unanswered);
  await submit(page, unanswered);
  const committed = await (
    await page.waitForFunction(() => window.abruptPaused)
  ).jsonValue();
  assert(committed && committed.change.kind === 'capture');
  const newest = committed.change.request.id;
  assert.equal(await page.evaluate(() => window.abruptSaved), undefined);
  await terminate();
  log({ interrupted: 'committed before controller acknowledgment', newest });
  page = await open(origin);
  await page.evaluate(() => window.full.open());
  const [latest, prior] = await page.evaluate(
    async ({ newest, saved, held, firstSequence }) => {
      const probe = await window.full.pressure();
      return [
        await probe.inspectCrash(newest, held),
        await probe.inspectCrash(saved, held, firstSequence),
      ];
    },
    { newest, saved, held, firstSequence: seed.pending + 1 },
  );
  assert.equal(latest.sequence, seed.pending + 2);
  assert.equal(latest.penultimate, saved);
  assert.equal(latest.last, newest);
  assert.equal(latest.width, seed.width + 2);
  assert.equal(latest.receipts, seed.pending + 2);
  assert.equal(latest.items, seed.notes + 2);
  assert.equal(latest.pending, seed.pending + 2);
  assert.equal(latest.holds, 0);
  assert.equal(latest.heldWritten, false);
  assert.equal(latest.heldCopies, 0);
  assert.deepEqual(latest.receipt?.command, committed);
  assert.equal(latest.item.id, newest);
  assert.equal(latest.item.kind, 'note');
  assert.equal(latest.item.deletedAt, null);
  assert.equal(latest.item.markdown, unanswered);
  assert.equal(latest.item.parentId, owner);
  assert.equal(latest.item.createdAt, committed.at);
  assert.equal(latest.copies, 1);
  assert.equal(prior.copies, 1);
  assert(savedReceipt);
  assert.deepEqual(prior.receipt, savedReceipt);
  assert.equal(prior.item.id, saved);
  assert.equal(prior.item.kind, 'note');
  assert.equal(prior.item.parentId, owner);
  assert.equal(prior.item.createdAt, savedReceipt.command.at);
  assert.equal(prior.item.deletedAt, null);
  assert.equal(prior.item.markdown, savedText);
  assert.deepEqual(await queue(), originalQueue);
  assert.deepEqual(
    (await page.evaluate(() => window.full.recovery())).recovery,
    archived.recovery,
  );
  log({
    fourthRestart: {
      ...originalQueue,
      items: latest.items,
      pending: latest.pending,
      copies: latest.copies,
      orderedCaptures: [latest.penultimate, latest.last],
      verifiedReceipts: latest.sequence,
      recovery: latest.recovery,
    },
  });
}

try {
  await build({
    configFile: false,
    root,
    resolve: {
      alias: {
        '../platform/web-workspace': resolve(root, 'workspace-opener.ts'),
      },
    },
    plugins: [svelte({ configFile: false })],
    logLevel: 'error',
    worker: { format: 'es' },
    build: {
      outDir,
      target: 'es2022',
      rollupOptions: { input: resolve(root, 'workspace.html') },
    },
  });
  const inputs = createHash('sha256');
  for (const f of (
    await readdir(outDir, { recursive: true, withFileTypes: true })
  )
    .filter((f) => f.isFile())
    .map((f) => resolve(f.parentPath, f.name).slice(outDir.length + 1))
    .sort()) {
    inputs
      .update(f)
      .update('\0')
      .update(
        createHash('sha256')
          .update(await readFile(resolve(outDir, f)))
          .digest(),
      );
  }
  log({
    artifact: inputs.digest('hex'),
    runner: createHash('sha256')
      .update(await readFile(new URL(import.meta.url)))
      .digest('hex'),
    time: new Date(),
    node: process.version,
  });
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', ready);
  });
  const { port } = server.address() as AddressInfo;
  await run(`http://127.0.0.1:${port}/`);
  log({ passed: true });
} finally {
  try {
    await context?.close();
  } finally {
    if (server.listening) server.close();
    await rm(runDirectory, { recursive: true, force: true });
  }
}
