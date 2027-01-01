import { installNativeAccount } from '../../../fixtures/catalog-native.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { webkit, chromium, expect, type Page } from '@playwright/test';
import { build } from 'vite';
import { issuer } from '../../integrated/build.ts';
import { mockAccount, button, signIn } from '../../integrated/mock-account.ts';
import { buildRecords } from '../build.mjs';
import { provider } from '../provider.ts';

declare global {
  interface Window {
    trial: typeof import('./fixture');
  }
}
const root = mkdtempSync(join(tmpdir(), 'scratchtree-handoff-'));
const fault = process.argv[4];
assert(!fault || fault === 'lost' || fault === 'rival');
const native = process.argv[2] === 'native';
const engine = process.argv[3] === 'webkit' ? webkit : chromium;
const port = native ? '4689' : '4688';
const origin = 'http://127.0.0.1:' + port;
const old = mockAccount(origin, true);
const next = provider(origin);
const confirmed = (p: Page) =>
  expect(p.locator('body')).toContainText('Up to date', { timeout: 18000 });
const editor = (p: Page) =>
  p.getByRole('textbox', { name: 'New note Markdown' });
async function save(p: Page, text: string, revisions: () => number) {
  const before = revisions();
  await editor(p).fill(text);
  await button(p, 'Save note').click();
  await expect(
    p.locator('.note-body').filter({ hasText: text }).first(),
  ).toBeVisible();
  // A visible card can precede the transition away from the last
  // confirmation. Require the provider to receive this save first.
  await expect.poll(revisions, { timeout: 18000 }).toBe(before + 1);
  await confirmed(p);
}
try {
  const blocks = join(root, 'old'),
    records = join(root, 'new');
  buildRecords(blocks, issuer, false, native);
  buildRecords(records, issuer, true, native);
  await build({
    configFile: false,
    logLevel: 'warn',
    build: {
      lib: {
        entry: resolve('tests/scale-app/records/coordinated/fixture.ts'),
        formats: ['iife'],
        name: 'trial',
        fileName: () => 'fixture.js',
      },
      outDir: join(root, 'operator'),
      target: 'esnext',
      minify: false,
    },
  });
  const files = native
    ? '.projects/native-catalog-dist'
    : '.projects/public-web-catalog-dist';
  // The loopback test server reads this web-only file for each request.
  if (native)
    for (const path of [blocks, records])
      writeFileSync(join(path, files, '_headers'), '', { flag: 'wx' });
  const server = spawn(
    process.execPath,
    ['tests/support/public-web-server.mjs'],
    {
      env: {
        PATH: process.env.PATH,
        SCRATCHTREE_WEB_TEST_PORT: port,
        SCRATCHTREE_WEB_TEST_BUILD: join(blocks, files),
        SCRATCHTREE_WEB_TEST_UPGRADE_BUILD: join(records, files),
      },
    },
  );
  try {
    await expect
      .poll(() =>
        fetch(origin)
          .then((r) => r.ok)
          .catch(() => false),
      )
      .toBe(true);
    assert.equal(server.exitCode, null);
    const browser = await engine.launch({
      proxy: { server: origin, bypass: '127.0.0.1' },
    });
    try {
      let switched = false;
      let drop = false;
      async function device() {
        const context = await browser.newContext();
        await context.route('**/*', async (r) => {
          if (switched) return next.route(r);
          const req = r.request();
          if (
            drop &&
            req.method() === 'POST' &&
            req.url() === issuer + '/sync' &&
            req.postDataJSON().changes?.length
          ) {
            drop = false;
            if (fault === 'lost')
              await old.route({
                request: () => req,
                continue: () => r.continue(),
                fulfill: async () => {},
              });
            return r.abort();
          }
          return old.route(r);
        });
        const p = await context.newPage();
        if (native) await installNativeAccount(p);
        await p.goto(origin);
        await signIn(p);
        await confirmed(p);
        return p;
      }
      const first = await device();
      await save(first, 'Before upgrade', () => old.snapshot().slots.length);
      const second = await device();
      await expect(
        second.getByText('Before upgrade', { exact: true }).first(),
      ).toBeVisible();
      const profiles = [first.context(), second.context()];
      for (const [i, page] of [first, second].entries()) {
        if (fault && !i) {
          drop = true;
          await editor(page).fill('Interrupted old save');
          await button(page, 'Save note').click();
          await button(page, 'Retry sync').waitFor({ timeout: 16000 });
          assert(!drop);
        }
        if (fault === 'rival' && i)
          await save(
            page,
            'Competing old save',
            () => old.snapshot().slots.length,
          );
        const draft = 'Private draft ' + i;
        await editor(page).fill(draft);
        await expect
          .poll(() =>
            page.evaluate(async (draft) => {
              const name = (await indexedDB.databases()).find((x) =>
                x.name?.startsWith('scratchtree-synthetic-catalog-editor-'),
              )?.name;
              if (!name) return false;
              return new Promise<boolean>((resolve, reject) => {
                const open = indexedDB.open(name);
                open.onerror = () => reject(open.error);
                open.onsuccess = () => {
                  const db = open.result;
                  const get = db
                    .transaction('drafts')
                    .objectStore('drafts')
                    .getAll();
                  get.onsuccess = () =>
                    resolve(get.result.some((x) => x.markdown === draft));
                  get.onerror = () => reject(get.error);
                  db.close();
                };
              });
            }, draft),
          )
          .toBe(true);
        await page.close();
      }
      const saved = old.snapshot();
      assert.equal(saved.slots.length, fault ? 3 : 2);
      console.log('Both block profiles closed', saved.slots.length);
      const operator = await browser.newContext();
      await operator.route('**/*', next.route);
      const page = await operator.newPage();
      await page.route(origin + '/fixture', (r) =>
        r.fulfill({
          contentType: 'text/html',
          body: '<title>Operator</title>',
        }),
      );
      await page.goto(origin + '/fixture');
      await page.addScriptTag({ path: join(root, 'operator/fixture.js') });
      const journal = await page.evaluate(
        ({ issuer, saved }) => window.trial.retained(issuer, saved),
        { issuer, saved },
      );
      next.beginUpgrade(journal, saved.slots.length);
      const revision = await page.evaluate(
        (issuer) =>
          window.trial.run(issuer).catch((error) => {
            throw Error(String(error) + ' ' + error?.stack);
          }),
        issuer,
      );
      assert.equal(revision, saved.slots.length + 1);
      await operator.close();
      console.log('Operator verified revision and retry', revision);
      assert(
        (await fetch(origin + '/__test_release/b', { method: 'POST' })).ok,
      );
      switched = true;
      const count = next.commits.length + Number(fault === 'rival');
      async function reopen(i: number) {
        const p = await profiles[i].newPage();
        await p.goto(origin);
        await expect(editor(p)).toHaveText('Private draft ' + i, {
          timeout: 15000,
        });
        await expect(
          p.getByText('Before upgrade', { exact: true }).first(),
        ).toBeVisible();
        if (!native) {
          const tag = p.locator('meta[name="scratchtree-release"]');
          const before = await tag.getAttribute('content');
          assert(before);
          const apply = button(p, 'Apply update');
          if (!(await apply.isVisible()))
            await button(p, 'Check for updates').click({ timeout: 6000 });
          await apply.click({ timeout: 15000 });
          await expect(tag).not.toHaveAttribute('content', before, {
            timeout: 15000,
          });
          await expect(editor(p)).toHaveText('Private draft ' + i);
        }
        await confirmed(p);
        return p;
      }
      const a = await reopen(0);
      assert.equal(next.commits.length, count);
      async function checkPending(p: Page) {
        if (fault)
          await expect(
            p.getByText('Interrupted old save', { exact: true }),
          ).toHaveCount(1);
        if (fault === 'rival')
          await expect(
            p.getByText('Competing old save', { exact: true }),
          ).toHaveCount(1);
      }
      await checkPending(a);
      await save(a, 'First new publication', () => next.commits.length);
      await expect.poll(() => next.commits.length).toBe(count + 1);
      const start = next.requests.length;
      await save(a, 'Next save from first profile', () => next.commits.length);
      assert.deepEqual(
        next.requests.slice(start).map((request) => request.path),
        ['/api/account', '/sync', '/my/catalogSlots', '/my/catalogParts'],
      );
      const b = await reopen(1);
      await expect(
        b.getByText('Next save from first profile', { exact: true }).first(),
      ).toBeVisible();
      await expect(
        b.getByText('First new publication', { exact: true }).first(),
      ).toBeVisible();
      await checkPending(b);
      await save(b, 'From second profile', () => next.commits.length);
      await expect.poll(() => next.commits.length).toBe(count + 3);
      await a.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(
        a.getByText('From second profile', { exact: true }).first(),
      ).toBeVisible({ timeout: 15000 });
      await confirmed(a);
      assert(!JSON.stringify(next.commits).includes('Private draft'));
      assert(!next.counts.otp && !next.blocked.length && !old.blocked.length);
      console.log(
        'Both profiles retained sign-in, drafts, and the shared note. Two-way publication confirmed.',
      );
    } finally {
      await browser.close();
    }
  } finally {
    server.kill();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
