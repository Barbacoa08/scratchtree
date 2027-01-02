import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, type Locator, type Page } from '@playwright/test';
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
  async function publishChange(change: () => Promise<void>) {
    const count = transport.commits.length;
    await change();
    await expect
      .poll(() => transport.commits.length, { timeout: 15000 })
      .toBe(count + 1);
    await confirmed(a);
    return transport.commits[count];
  }
  async function publish(text: string) {
    await publishChange(() => save(a, text));
  }
  const retry = button(b, 'Retry sync');
  await editor(b).fill('Local draft');
  await sleep(750);
  for (const fault of ['receipt', 'stale', 'owner'] as const) {
    const text = 'Peer change ' + fault;
    await publish(text);
    const count = transport.commits.length;
    if (fault === 'owner') {
      // A full read alone also rejects the wrong owner. Verify the installed
      // SDK actually reached the warm inventory path before rejecting it.
      await b.evaluate(() => {
        const keys = IDBObjectStore.prototype.getAllKeys;
        IDBObjectStore.prototype.getAllKeys = function (...args) {
          if (this.name === 'catalogParts') {
            document.documentElement.dataset.inventory = 'true';
            IDBObjectStore.prototype.getAllKeys = keys;
          }
          return keys.apply(this, args);
        };
      });
    }
    transport.damageNextPull(fault);
    await wake();
    await retry.waitFor();
    if (fault === 'owner')
      assert.equal(
        await b.evaluate(() => document.documentElement.dataset.inventory),
        'true',
      );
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

  const card = (page: Page, text: string) =>
    page.locator('article[data-entry-id]').filter({ hasText: text });
  async function replace(note: Locator, source: string) {
    const id = await note.getAttribute('data-entry-id');
    const target = a.locator(`article[data-entry-id="${id}"]`);
    await target.locator('.note-body').dblclick();
    const inline = target.getByRole('textbox', { name: 'Edit Markdown' });
    await expect(inline).toBeFocused();
    await inline.press('ControlOrMeta+a');
    await a.keyboard.insertText(source);
    await inline.press('Escape');
  }
  const title = 'Multi-page source';
  const alreadyTrashed = 'Peer change receipt';
  const originalPeer = 'Before adoption';
  const shortened = 'Only the shortened source remains';
  const edited = 'An unrelated saved note was edited';
  const privateDraft = 'Draft on the catching-up device';

  await a.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(card(a, 'Concurrent local')).toBeVisible();
  await confirmed(a);
  await publishChange(async () => {
    await editor(a).fill(`${title}\n${'Removed text '.repeat(400)}end`);
    await button(a, 'Save note').click();
  });
  const longId = await card(a, title).getAttribute('data-entry-id');
  assert(longId);
  await publishChange(async () => {
    await card(a, alreadyTrashed).click();
    await button(a, 'Delete note').click();
  });
  await wake();
  await expect(card(b, title)).toBeVisible();
  await button(b, 'Trash').click();
  await expect(card(b, alreadyTrashed)).toBeVisible();
  await confirmed(b);
  await button(b, 'Root').click();
  await editor(b).fill(privateDraft);
  await b.context().setOffline(true);

  // The last revision edits an unrelated note. Catch-up must also apply
  // removals from the earlier revisions of the same library.
  const before = transport.commits.length;
  const shrink = await publishChange(() => replace(card(a, title), shortened));
  assert(
    shrink.some(
      ({ table, muts }) =>
        table === 'catalogParts' &&
        muts.some(
          (m) =>
            m.type === 'delete' &&
            m.keys.some((key) => key.includes(`-text-${longId}-`)),
        ),
    ),
  );
  await button(a, 'Trash').click();
  await publishChange(async () => {
    const target = card(a, alreadyTrashed);
    await target.click();
    await target
      .getByRole('button', { name: 'Permanently delete note' })
      .click();
  });
  await button(a, 'Root').click();
  await publishChange(() => replace(card(a, originalPeer), edited));

  await expect(card(b, title)).toBeVisible();
  await expect(card(b, originalPeer)).toBeVisible();
  await b.context().setOffline(false);
  await wake();
  await expect(card(b, edited)).toBeVisible();
  await confirmed(b);
  await expect(editor(b)).toHaveText(privateDraft);

  for (const page of [a, b, await client()]) {
    await expect(
      page.locator(`article[data-entry-id="${longId}"] .note-body`),
    ).toHaveText(shortened);
    for (const text of [edited, 'Concurrent local', 'Concurrent peer'])
      await expect(card(page, text)).toHaveCount(1);
    await expect(card(page, originalPeer)).toHaveCount(0);
    await button(page, 'Trash').click();
    await expect(card(page, alreadyTrashed)).toHaveCount(0);
  }
  assert.equal(transport.commits.length, before + 3);
  assert(!JSON.stringify(transport.commits).includes(privateDraft));
  assert.deepEqual(transport.blocked, []);
  console.log(
    JSON.stringify({
      peerFaults: 4,
      heldSave: true,
      privateDraft: true,
      concurrentSave: true,
      missedRevisions: 3,
    }),
  );
}
