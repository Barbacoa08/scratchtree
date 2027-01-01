import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { buildRecords } from './build.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, expect, type Page } from '@playwright/test';

import { button, signIn } from '../integrated/mock-account.ts';
import { issuer, accountOrigin } from '../integrated/build.ts';
import { provider } from './provider.ts';

const engine = process.argv[2] ?? 'chromium';
assert(engine === 'chromium');
const origin = 'http://127.0.0.1:4687';
const transport = provider(origin);
const confirmed = (p: Page) =>
  expect(p.locator('body')).toContainText('Up to date', {
    timeout: 25000,
  });
const editor = (p: Page) =>
  p.getByRole('textbox', { name: 'New note Markdown' });
async function save(page: Page, text: string) {
  await editor(page).fill(text);
  await button(page, 'Save note').click();
  await expect(
    page.locator('.note-body').filter({ hasText: text }).first(),
  ).toBeVisible();
}
const root = mkdtempSync(join(tmpdir(), 'scratchtree-records-'));
try {
  buildRecords(root, issuer);
  const release = JSON.parse(
    readFileSync(
      join(root, '.projects/public-web-catalog-dist/app-release.json'),
      'utf8',
    ),
  ).release;
  assert.match(release, /^[0-9a-f]{64}$/);
  const server = spawn(
    process.execPath,
    ['tests/support/public-web-server.mjs'],
    {
      env: {
        PATH: process.env.PATH,
        SCRATCHTREE_WEB_TEST_PORT: '4687',
        SCRATCHTREE_WEB_TEST_BUILD: join(
          root,
          '.projects/public-web-catalog-dist',
        ),
      },
    },
  );
  try {
    await expect
      .poll(async () => {
        assert.equal(server.exitCode, null);
        return fetch(origin + '/app-release.json', { redirect: 'error' })
          .then(async (r) => r.ok && (await r.json()).release === release)
          .catch(() => false);
      })
      .toBe(true);
    const browser = await chromium.launch({
      proxy: { server: origin, bypass: '127.0.0.1' },
    });
    try {
      async function client() {
        const context = await browser.newContext();
        await context.route('**/*', transport.route);
        const p = await context.newPage();
        p.setDefaultTimeout(20000);
        await p.goto(origin);
        await signIn(p);
        await confirmed(p);
        return p;
      }
      // Collect both directions of each application exchange on one
      // client, excluding OPTIONS, headers, and the loopback app shell.
      async function measure(
        page: Page,
        action: () => Promise<void>,
        maxRequests: number,
        maxBytes: number,
      ) {
        const bodies: Promise<number>[] = [];
        const start = transport.requests.length;
        const capture = (response: import('@playwright/test').Response) => {
          const request = response.request();
          if (
            // Chromium also reports the worker's response to the page.
            response.fromServiceWorker() ||
            request.method() === 'OPTIONS' ||
            ![accountOrigin, issuer].includes(new URL(response.url()).origin)
          )
            return;
          const sent = request.postDataBuffer()?.length ?? 0;
          bodies.push(response.body().then((body) => sent + body.length));
        };
        page.context().on('response', capture);
        try {
          await action();
        } finally {
          page.context().off('response', capture);
        }
        const bytes = (await Promise.all(bodies)).reduce((a, b) => a + b, 0);

        const calls = transport.requests.slice(start);
        assert.deepEqual(calls, [
          '/api/account',
          '/sync',
          '/my/catalogSlots',
          '/my/catalogParts',
        ]);
        assert.equal(calls.length, bodies.length);
        assert(bodies.length >= 2 && bodies.length <= maxRequests);
        assert(bytes > 0 && bytes <= maxBytes);
        return { requests: bodies.length, bytes };
      }
      const a = await client();
      const b = await client();
      const initial = transport.commits.length;
      async function change(page: Page, text: string) {
        const total = transport.commits.length;
        await save(page, text);
        await expect
          .poll(() => transport.commits.length, { timeout: 15000 })
          .toBe(total + 1);
      }
      const firstSave = await measure(
        a,
        async () => {
          await change(a, 'Synthetic saved note');
          await confirmed(a);
        },
        4,
        20000,
      );
      await editor(a).fill('Private draft');
      await sleep(800);
      await b.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(
        b.getByText('Synthetic saved note', { exact: true }).first(),
      ).toBeVisible();
      await confirmed(b);
      const warmSave = await measure(
        b,
        async () => {
          await change(b, 'Independent note');
          await confirmed(b);
        },
        4,
        20000,
      );
      await a.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(
        a.getByText('Independent note', { exact: true }).first(),
      ).toBeVisible();
      await expect(editor(a)).toHaveText('Private draft');
      await a.reload();
      await confirmed(a);
      await expect(editor(a)).toHaveText('Private draft');
      assert(!JSON.stringify(transport.commits).includes('Private draft'));
      for (const [fail, text] of [
        [transport.dropReply, 'Missing response'],
        [transport.corruptRead, 'Damaged proof'],
      ] as const) {
        fail();
        await change(a, text);
        const retry = button(a, 'Retry sync');
        await retry.waitFor();
        const committed = transport.commits.length;
        await retry.click();
        await confirmed(a);
        assert.equal(transport.commits.length, committed);
      }
      // A restart loses the trusted cursor. Reject corrupt discovery before
      // permitting further publication, then recover from the provider.
      transport.damageColdCache();
      const prior = transport.commits.length;
      await a.reload();
      await button(a, 'Retry sync').waitFor();
      assert.equal(transport.commits.length, prior);
      await button(a, 'Retry sync').click();
      await confirmed(a);
      await change(a, 'Interrupted cold open');
      await confirmed(a);
      const fresh = await client();
      for (const text of [
        'Synthetic saved note',
        'Independent note',
        'Missing response',
        'Damaged proof',
        'Interrupted cold open',
      ])
        await expect(fresh.getByText(text, { exact: true })).toHaveCount(1);
      assert.equal(transport.commits.length, initial + 5);
      await fresh
        .getByText('Independent note', { exact: true })
        .first()
        .click();
      await fresh.keyboard.press('Meta+Backspace');
      await expect
        .poll(() => transport.commits.length, { timeout: 15000 })
        .toBe(initial + 6);
      await confirmed(fresh);
      transport.advanceDays(181);
      await fresh.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect
        .poll(() => transport.commits.length, { timeout: 15000 })
        .toBe(initial + 7);
      await confirmed(fresh);
      const final = await client();
      await expect(
        final.getByText('Independent note', { exact: true }),
      ).toHaveCount(0);
      await button(final, 'Trash').click();
      await expect(
        final.getByText('Independent note', { exact: true }),
      ).toHaveCount(0);
      assert.equal(transport.commits.length, initial + 7);
      const sibling = await client();
      await change(fresh, 'First sibling');
      await confirmed(fresh);
      // The second editor has the same original revision. It must keep
      // the local intent when its conditional insert loses.
      await save(sibling, 'Second sibling');
      await expect
        .poll(() => transport.commits.length, { timeout: 25000 })
        .toBe(initial + 9);
      await confirmed(sibling);
      assert.deepEqual(transport.refused, [initial + 8]);
      const verify = await client();
      for (const name of ['First sibling', 'Second sibling'])
        await expect(verify.getByText(name, { exact: true })).toHaveCount(1);
      assert.deepEqual(transport.blocked, []);
      console.log(
        JSON.stringify({
          engine,
          version: browser.version(),
          release,
          initial,
          writes: 9,
          refused: transport.refused,
          warmSave,
          firstSave,
          independentReadback: true,
          privateDraft: true,
          blocked: 0,
        }),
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
