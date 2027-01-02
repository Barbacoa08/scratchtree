import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { buildRecords } from './build.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, expect, type Page } from '@playwright/test';

import { button, signIn } from '../integrated/mock-account.ts';
import { issuer } from '../integrated/build.ts';
import { observe } from './observe.ts';
import { exercisePeer } from './peer.ts';
import { pressure } from './pressure.ts';
import { provider } from './provider.ts';

const engine = process.argv[2] ?? 'chromium';
assert(engine === 'chromium');
const port = process.env.SCRATCHTREE_RECORD_PORT ?? '4687';
assert(/^\d{4,5}$/.test(port));
const origin = 'http://127.0.0.1:' + port;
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
        SCRATCHTREE_WEB_TEST_PORT: port,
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
      function summary(start: number) {
        const bodies = transport.requests.slice(start);
        const bytes = bodies.reduce((n, b) => {
          assert(b.received && b.received > 0);
          return n + b.sent + b.received;
        }, 0);
        return { requests: bodies.length, bytes };
      }
      async function measure(
        action: () => Promise<void>,
        maxRequests: number,
        maxBytes: number,
      ) {
        const start = transport.requests.length;
        await action();
        const calls = transport.requests.slice(start).map((b) => b.path);
        assert.deepEqual(
          calls,
          maxRequests === 2
            ? ['/api/account', '/my/catalogParts']
            : ['/api/account', '/sync', '/my/catalogSlots', '/my/catalogParts'],
        );
        const result = summary(start);
        assert(result.requests <= maxRequests && result.bytes <= maxBytes);
        return result;
      }
      async function edited(page: Page, operation: 'edit' | 'done') {
        const total = transport.commits.length;
        if (operation === 'edit') {
          await page.keyboard.press('e');
          await page.keyboard.insertText(' updated');
          await page.keyboard.press('Enter');
        } else await page.keyboard.press('x');
        await expect
          .poll(() => transport.commits.length, {
            timeout: 15000,
            intervals: [50],
          })
          .toBe(total + 1);
        await confirmed(page);
      }
      const a = await client();
      if (process.argv[3] === 'peer') {
        await exercisePeer(a, transport, client, save, confirmed);
      } else if (process.argv[3] === 'pressure') {
        const count = Number(process.argv[4] ?? 6);
        assert(Number.isSafeInteger(count) && count > 0 && count <= 39);
        await pressure(a, count, () => transport.commits.length);
      } else if (process.argv[3] === 'history') {
        const count = Number(process.argv[4] ?? 32);
        assert(Number.isSafeInteger(count) && count > 0 && count <= 250);
        const initial = transport.commits.length;
        await save(a, 'History check');
        await expect
          .poll(() => transport.commits.length, {
            timeout: 15000,
            intervals: [50],
          })
          .toBe(initial + 1);
        await confirmed(a);
        await a.getByText('History check', { exact: true }).first().click();
        for (let i = 0; i < count; i++)
          await measure(() => edited(a, 'done'), 4, 20000);
        const start = transport.requests.length;
        await a.reload();
        await confirmed(a);
        const restart = summary(start);
        const cold = transport.requests.length;
        const peer = await client();
        await expect(
          peer.getByText('History check', { exact: true }),
        ).toHaveCount(1);
        const fresh = summary(cold);
        const receipts = transport.commits
          .flat()
          .filter((c) => c.table === 'catalogSlots')
          .flatMap((c) => c.muts.flatMap((m) => m.values ?? []));
        assert.equal(receipts.length, initial + count + 1);
        assert(restart.bytes < 10000);
        assert.deepEqual(transport.blocked, []);
        console.log(
          JSON.stringify({
            revisions: receipts.length,
            receiptBytes: Buffer.byteLength(JSON.stringify(receipts)),
            restart,
            fresh,
          }),
        );
      } else {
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
          async () => {
            await change(a, 'Synthetic saved note');
            await confirmed(a);
          },
          4,
          20000,
        );
        async function unchanged(page: Page) {
          const stamp = page.locator('.sync-confirmation time').first();
          const before = await stamp.getAttribute('datetime');
          return measure(
            async () => {
              await page.evaluate(() =>
                window.dispatchEvent(new Event('focus')),
              );
              await expect(stamp).not.toHaveAttribute('datetime', before!);
              await confirmed(page);
            },
            2,
            1000,
          );
        }
        // Cross a real maintenance boundary before A checks and B catches up.
        transport.advanceDays(1);
        const checked = await unchanged(a);
        await editor(a).fill('Private draft');
        await sleep(800);
        const dailyStart = transport.requests.length;
        await b.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect(
          b.getByText('Synthetic saved note', { exact: true }).first(),
        ).toBeVisible();
        await confirmed(b);
        const dailyCatchup = summary(dailyStart);
        const warmSave = await measure(
          async () => {
            await change(b, 'Independent note');
            await confirmed(b);
          },
          4,
          20000,
        );
        const warmStart = transport.requests.length;
        await a.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect(
          a.getByText('Independent note', { exact: true }).first(),
        ).toBeVisible();
        await expect(editor(a)).toHaveText('Private draft');
        await confirmed(a);
        const warmCatchup = summary(warmStart);
        assert.deepEqual([dailyCatchup.requests, warmCatchup.requests], [5, 5]);
        const restart = transport.requests.length;
        await a.reload();
        await confirmed(a);
        const cold = transport.requests.slice(restart);
        const proof = cold.filter((b) => b.path.startsWith('/my/'));
        assert.deepEqual(
          proof.map((b) => b.path),
          ['/my/catalogSlots', '/my/catalogParts', '/my/catalogSlots'],
        );
        const coldBytes = summary(restart).bytes;
        assert(coldBytes > 0 && coldBytes < 10000);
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
        transport.damageReceipt();
        const prior = transport.commits.length;
        await a.reload();
        await button(a, 'Retry sync').waitFor();
        assert.equal(transport.commits.length, prior);
        await button(a, 'Retry sync').click();
        await confirmed(a);
        await change(a, 'Interrupted cold open');
        await confirmed(a);
        // This editor has missed updates. A failed SDK snapshot on that
        // path must still block adoption even with a valid older receipt.
        transport.damageColdCache();
        await b.reload();
        await button(b, 'Retry sync').waitFor();
        assert.equal(transport.commits.length, initial + 5);
        await button(b, 'Retry sync').click();
        await confirmed(b);
        await expect(
          b.getByText('Interrupted cold open', { exact: true }).first(),
        ).toBeVisible();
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
        await verify
          .getByText('First sibling', { exact: true })
          .first()
          .click();
        await observe(verify);
        const edit = await measure(() => edited(verify, 'edit'), 4, 20000);
        await expect(
          verify.getByText('First sibling updated', { exact: true }).first(),
        ).toBeVisible();
        const done = await measure(() => edited(verify, 'done'), 4, 20000);
        await fresh.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect(
          fresh.getByText('First sibling updated', { exact: true }).first(),
        ).toBeVisible();
        await confirmed(fresh);
        const observed = await verify.evaluate(() => window.recordProbe);
        assert.equal(observed.deltas, 2);
        assert.equal(observed.full, 0);
        await verify.evaluate(() => {
          window.recordProbe.interrupt = true;
        });
        await save(verify, 'Interrupted worker');
        await button(verify, 'Retry sync').waitFor();
        assert.equal(transport.commits.length, initial + 11);
        await button(verify, 'Retry sync').click();
        await confirmed(verify);
        assert.equal(transport.commits.length, initial + 12);
        const resumed = await client();
        await expect(
          resumed.getByText('Interrupted worker', { exact: true }),
        ).toHaveCount(1);
        // Return a formerly current marker after a peer has already advanced.
        transport.afterNextMarker(async () => {
          await change(verify, 'During restart');
          await confirmed(verify);
        });
        await resumed.reload();
        await expect(
          resumed.getByText('During restart', { exact: true }).first(),
        ).toBeVisible({ timeout: 25000 });
        await confirmed(resumed);
        assert.equal(transport.commits.length, initial + 13);
        // Hold the exact receipt while another device catches up and saves.
        // The first writer must acknowledge its own receipt and follow the peer.
        transport.afterNextReceipt(async () => {
          await resumed.evaluate(() =>
            window.dispatchEvent(new Event('focus')),
          );
          await expect(
            resumed.getByText('Before peer', { exact: true }).first(),
          ).toBeVisible({ timeout: 20000 });
          await confirmed(resumed);
          await change(resumed, 'Later peer');
          await confirmed(resumed);
        });
        await change(verify, 'Before peer');
        await expect(
          verify.getByText('Later peer', { exact: true }).first(),
        ).toBeVisible({ timeout: 25000 });
        await confirmed(verify);
        assert.equal(transport.commits.length, initial + 15);
        // On a new server day, hold the worker reply until a peer has
        // committed. Even this maintenance pass needs a final live check.
        transport.advanceDays(1);
        await verify.evaluate(() => {
          window.Worker = class extends Worker {
            constructor(url: string | URL, options?: WorkerOptions) {
              super(url, options);
              if (!String(url).includes('records.worker-')) return;
              const hold = (event: MessageEvent) => {
                if (event.data?.kind !== 'done') return;
                event.stopImmediatePropagation();
                this.removeEventListener('message', hold);
                document.documentElement.dataset.held = 'true';
                window.addEventListener(
                  'resume-worker',
                  () =>
                    this.dispatchEvent(
                      new MessageEvent('message', { data: event.data }),
                    ),
                  { once: true },
                );
              };
              this.addEventListener('message', hold);
              window.Worker = Object.getPrototypeOf(window.Worker);
            }
          };
          window.dispatchEvent(new Event('focus'));
        });
        await verify.waitForFunction(
          () => document.documentElement.dataset.held === 'true',
          null,
          { timeout: 15000 },
        );
        await change(resumed, 'During daily check');
        await confirmed(resumed);
        await verify.evaluate(() =>
          window.dispatchEvent(new Event('resume-worker')),
        );
        await expect(
          verify.getByText('During daily check', { exact: true }).first(),
        ).toBeVisible({ timeout: 25000 });
        await confirmed(verify);
        assert.equal(transport.commits.length, initial + 16);
        assert.deepEqual(transport.blocked, []);
        console.log(
          JSON.stringify({
            engine,
            version: browser.version(),
            release,
            initial,
            writes: 16,
            observed,
            edit,
            done,
            refused: transport.refused,
            dailyCatchup,
            warmCatchup,
            warmSave,
            firstSave,
            checked,
            coldBytes,
            independentReadback: true,
            privateDraft: true,
            blocked: 0,
          }),
        );
      }
    } finally {
      await browser.close();
    }
  } finally {
    server.kill();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
