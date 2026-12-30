import { test, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { installCatalogProbe } from '../fixtures/catalog-probe';
import { Authority } from '../scale-app/quota/authority';
import { prepareUpload } from '../scale-app/quota/publication';

declare const probe: typeof import('../scale-app/quota/catalog-client');

test('two catalog editors preserve a large first publication and replay a lost edit response', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120000);
  const db = new DatabaseSync(':memory:');
  const authority = new Authority(db);
  const actor = 'synthetic',
    name = 'scratchtree-synthetic-catalog-' + crypto.randomUUID();
  const peer = await browser.newContext({ baseURL });
  const second = await peer.newPage();
  const load = async () =>
    installCatalogProbe(page, '../scale-app/quota/catalog-client.ts');
  try {
    await load();
    const seed = await page.evaluate(
      ({ actor, name }) => probe.initial(name, actor),
      { actor, name },
    );
    expect(JSON.stringify(seed)).not.toContain('PRIVATE');
    expect(Object.keys(seed.shared).sort()).toEqual([
      'epoch',
      'groupRow',
      'notes',
      'orders',
      'purges',
    ]);
    const now = seed.shared.notes[0].createdAt;
    expect(
      seed.shared.purges.map((row) => row.purgedAt).sort((a, b) => a - b),
    ).toEqual([0, ...[91, 90, 89].map((days) => now - days * 86400000)]);
    expect(
      seed.shared.notes.some((row) => row.placement.deletedAt !== null),
    ).toBe(true);
    expect(
      seed.shared.notes.some((row) => row.placement.parentId !== null),
    ).toBe(true);

    const { manifest, parts } = prepareUpload(actor, seed.id, seed.shared);
    expect(manifest.bytes).toBeGreaterThan(10 * 1024 * 1024);
    for (const [i, part] of parts.entries())
      authority.first.put(actor, manifest, i, part);
    expect(authority.first.publish(actor, manifest)).toBe('accepted');
    expect(authority.first.publish(actor, manifest)).toBe('replay');
    const current = () => ({ actor, ...authority.read(actor) });
    const original = current();
    await page.evaluate(({ name, original }) => probe.save(name, original), {
      name,
      original,
    });
    // Lose all in-memory state after the controller has acknowledged the edit.
    await load();
    await expect(
      page.evaluate((name) => probe.resume(name, 'unrelated-account'), name),
    ).rejects.toThrow('No account-bound attempt.');
    const request = await page.evaluate(
      ({ name, actor }) => probe.resume(name, actor),
      { name, actor },
    );
    expect(JSON.stringify(request)).not.toContain('PRIVATE');
    expect(request.change.markdown).toBe('Saved from A 🪴\r\n**exact**  ');
    expect(authority.commit(actor, request).status).toBe('accepted');
    // The response is lost. The original command must survive a second reload.
    await load();
    const retry = await page.evaluate(
      ({ name, actor }) => probe.resume(name, actor),
      { name, actor },
    );
    expect(retry).toEqual(request);
    const reply = authority.commit(actor, retry);
    if (reply.status !== 'replay') throw Error('Missing replay receipt.');
    const admission = { request: retry, revision: reply.acceptedRevision };
    const updated = current();
    expect(updated.revision).toBe(2);
    expect(
      await page.evaluate(
        ({ name, original, admission }) =>
          probe.confirm(name, original, admission),
        { name, original, admission },
      ),
    ).toBe(false);
    const outcomes = await page.evaluate(
      async ({ name, actor, updated, admission }) => {
        const missing = await probe.confirm(name, updated);
        const other = await probe.confirm(name, updated, {
          ...admission,
          request: { ...admission.request, id: 'wrong' },
        });
        const last = updated.shared.notes.find(
          (row) => row.id !== admission.request.change.before.id,
        )!;
        const before = last.markdown;
        last.markdown += '!';
        const changed = await probe.confirm(name, updated, admission);
        last.markdown = before;
        const retained = await probe.resume(name, actor);
        const confirmed = await probe.confirm(name, updated, admission);
        return { missing, other, changed, retained, confirmed };
      },
      { name, actor, updated, admission },
    );
    expect(outcomes).toEqual({
      missing: false,
      other: false,
      changed: false,
      retained: request,
      confirmed: true,
    });
    await expect(
      page.evaluate(({ name, actor }) => probe.resume(name, actor), {
        name,
        actor,
      }),
    ).rejects.toThrow('No account-bound attempt.');

    await installCatalogProbe(second, '../scale-app/quota/catalog-client.ts');
    const result = await second.evaluate(
      async ({ name, updated, actor }) => {
        const refuses = async (other: string, reason: string) => {
          try {
            await probe.adopt(name, updated, other);
          } catch (error) {
            if (!(error instanceof Error) || error.message !== reason)
              throw error;
            return;
          }
          throw Error('Unexpected adoption');
        };
        await refuses('unrelated-account', 'Wrong account.');
        const purge = updated.shared.purges[0];
        purge.epoch = 'different';
        await refuses(actor, 'Lossy projection.');
        purge.epoch = updated.shared.epoch;
        const first = updated.shared.orders[0].ids;
        first.push(first[0]);
        await refuses(actor, 'Lossy projection.');
        first.pop();
        const result = await probe.adopt(name, updated, actor);
        const identity = await probe.verifyPeer(name, updated);
        await refuses(actor, 'Catalog changed.');
        if ((await probe.verifyPeer(name, updated)) !== identity)
          throw Error('Peer changed after refused adoption.');
        return result;
      },
      { name, updated, actor },
    );
    expect(result).toEqual({
      markdown: request.change.markdown,
      items: seed.shared.notes.length,
      drafts: 0,
      recovery: 0,
      receipts: 0,
    });
  } finally {
    await peer.close();
    db.close();
  }
});
