import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, type Page } from '@playwright/test';
import { button } from '../integrated/mock-account.ts';
import type { provider } from './provider.ts';

export async function exercisePeer(
  a: Page,
  transport: ReturnType<typeof provider>,
  client: () => Promise<Page>,
  save: (page: Page, text: string) => Promise<void>,
  confirmed: (page: Page) => Promise<void>,
) {
  const editor = (page: Page) =>
    page.getByRole('textbox', { name: 'New note Markdown' });
  const b = await client();
  const wake = () => b.evaluate(() => window.dispatchEvent(new Event('focus')));
  const received = (text: string) => b.getByText(text, { exact: true }).first();
  async function publish(text: string) {
    const count = transport.commits.length;
    await save(a, text);
    await expect.poll(() => transport.commits.length).toBe(count + 1);
    await confirmed(a);
  }
  const retry = button(b, 'Retry sync');
  await editor(b).fill('Local draft');
  await sleep(750);
  for (const fault of ['receipt', 'stale'] as const) {
    const text = 'Peer change ' + fault;
    await publish(text);
    const count = transport.commits.length;
    transport.damageNextPull(fault);
    await wake();
    await retry.waitFor();
    await expect(received(text)).toHaveCount(0);
    await expect(b.locator('body')).not.toContainText('Up to date');
    const restart = transport.requests.length;
    await retry.click();
    await confirmed(b);
    // Discard the stale shortcut on failure, including deadline expiry.
    // Retry gets a new grant and restarts at the durable receipt.
    assert.deepEqual(
      transport.requests.slice(restart, restart + 2).map((r) => r.path),
      ['/api/account', '/my/catalogSlots'],
    );
    await expect(received(text)).toBeVisible();
    assert.equal(transport.commits.length, count);
  }
  // Advance again while the pre-adoption marker is in flight. The
  // final check must catch this even after local installation.
  await publish('Before adoption');
  transport.afterNextMarker(async () => {
    transport.afterNextMarker(() => publish('During adoption'));
  });
  await wake();
  await retry.waitFor();
  await expect(b.locator('body')).not.toContainText('Up to date');
  await retry.click();
  await confirmed(b);
  await expect(received('During adoption')).toBeVisible();
  await expect(editor(b)).toHaveText('Local draft');
  assert(!JSON.stringify(transport.commits).includes('Local draft'));
  // Model a reservation that is still open when the daily marker
  // arrives. Only this read sees the hold. No user retry should be needed.
  await publish('Peer during reservation');
  transport.advanceDays(1);
  transport.afterNextMarker(async () => {
    await b.evaluate(() => {
      const count = IDBIndex.prototype.count;
      IDBIndex.prototype.count = function (...args) {
        const request = count.apply(this, args);
        if (this.objectStore.name === 'holds' && this.name === 'epoch') {
          IDBIndex.prototype.count = count;
          Object.defineProperty(request, 'result', { value: 1 });
          document.documentElement.dataset.heldSave = 'true';
        }
        return request;
      };
    });
  });
  await wake();
  await b.waitForFunction(() => document.documentElement.dataset.heldSave);
  await expect(received('Peer during reservation')).toBeVisible({
    timeout: 10000,
  });
  await confirmed(b);
  // A local save while the deferred marker is outstanding supersedes
  // the fast path. Reconcile under a fresh grant and keep both appends.
  await publish('Concurrent peer');
  transport.advanceDays(1);
  const start = transport.requests.length;
  transport.afterNextMarker(async () => {
    await save(b, 'Concurrent local');
    await expect(
      b
        .locator('[data-entry-id] .note-body')
        .filter({ hasText: 'Concurrent local' }),
    ).toHaveCount(1);
  });
  await wake();
  await expect(received('Concurrent peer')).toBeVisible({
    timeout: 15000,
  });
  await confirmed(b);
  assert.deepEqual(
    transport.requests.slice(start, start + 3).map((r) => r.path),
    ['/api/account', '/my/catalogParts', '/api/account'],
  );
  const fresh = await client();
  for (const text of ['Concurrent local', 'Concurrent peer'])
    await expect(
      fresh.locator('.note-body').filter({ hasText: text }),
    ).toHaveCount(1);
  assert.deepEqual(transport.blocked, []);
  console.log(
    JSON.stringify({
      peerFaults: 3,
      heldSave: true,
      privateDraft: true,
      concurrentSave: true,
    }),
  );
}
