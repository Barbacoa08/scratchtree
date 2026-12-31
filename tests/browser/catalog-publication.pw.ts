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

const publicationIssuer = 'https://publication-fixture.dexie.cloud';
const publicationAccount = 'fixture-user';
const publicationBearer = 'fixture-bearer';
declare const slotProbe: typeof import('../fixtures/catalog-publication');

test.describe('isolated SDK publication', () => {
  test.use({ serviceWorkers: 'block' });
  for (const failure of ['network', 'cancellation', 'navigation'] as const) {
    test(`a ${failure} interruption never leaks a queued slot into renewed sign-in`, async ({
      page,
      baseURL,
    }) => {
      const writes: string[] = [];
      const unexpected: string[] = [];
      const origin = new URL(baseURL!).origin;
      let mode: typeof failure | 'allow' = failure;
      let release!: () => void;
      const interrupted = new Promise<void>((resolve) => (release = resolve));
      await page.context().route('**/*', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const headers = {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Headers': 'authorization,content-type',
          'Access-Control-Allow-Methods': 'POST,OPTIONS',
        };
        if (url.origin === origin) return route.continue();
        if (url.origin !== publicationIssuer) {
          unexpected.push(url.origin);
          return route.abort();
        }
        if (request.method() === 'OPTIONS')
          return route.fulfill({ status: 204, headers });
        const body = request.postDataJSON();
        if (url.pathname === '/token' && body.grant_type === 'otp')
          return route.fulfill({
            headers,
            json: body.otp
              ? {
                  type: 'tokens',
                  claims: { sub: publicationAccount },
                  userType: 'client',
                  accessToken: publicationBearer,
                  accessTokenExpiration: Date.now() + 600_000,
                  refreshToken: 'fixture-refresh',
                }
              : { type: 'otp-sent', otp_id: 'fixture-challenge' },
          });
        if (url.pathname === '/sync') {
          for (const change of body.changes ?? []) {
            expect(change.table).toBe('catalogSlots');
            expect(request.headers().authorization).toBe(
              'Bearer ' + publicationBearer,
            );
            for (const mutation of change.muts) {
              expect(mutation.type).toBe('insert');
              expect(mutation.userId).toBe(publicationAccount);
              writes.push(...mutation.keys);
            }
          }
          if (body.changes?.length && mode === 'network')
            return route.abort('internetdisconnected');
          if (
            body.changes?.length &&
            (mode === 'cancellation' || mode === 'navigation')
          ) {
            await interrupted;
            return route.abort('aborted').catch(() => {});
          }
          return route.fulfill({
            headers,
            json: {
              dbId: 'fixture-db',
              schema: body.schema,
              serverRevision: '1',
              changes: [],
              realms: request.headers().authorization
                ? [publicationAccount]
                : [],
              inviteRealms: [],
            },
          });
        }
        unexpected.push(url.pathname);
        await route.abort();
      });
      const open = async () => {
        await installCatalogProbe(page, './catalog-publication.ts');
        await page.unrouteAll();
        await page.evaluate(async (url) => {
          const fixture = window as unknown as {
            probe: typeof slotProbe;
            slotProbe: typeof slotProbe;
          };
          fixture.slotProbe = fixture.probe;
          await fixture.slotProbe.open(url);
        }, publicationIssuer);
      };
      try {
        await open();
        await page.evaluate(() => slotProbe.login());
        const attempt = page
          .evaluate(() => slotProbe.publish(1))
          .catch(() => 'interrupted');
        await expect.poll(() => writes.length).toBe(1);
        if (failure === 'cancellation') {
          await page.evaluate(() => slotProbe.cancel());
          release();
        }
        if (failure !== 'navigation') {
          expect(await attempt).toBe('failed');
          await expect
            .poll(() => page.evaluate(() => slotProbe.databases()))
            .toEqual([]);
          // The pinned SDK immediately retries a failed fetch after 500 ms
          // unless the one-shot publisher closes at the observed failure.
          await page.waitForTimeout(850);
          expect(writes).toHaveLength(1);
        }
        mode = 'allow';
        await page.evaluate(() => slotProbe.orphan());
        await open();
        release();
        expect(await page.evaluate(() => slotProbe.subject())).toBe(
          publicationAccount,
        );
        // The newly opened identity stands in for account-status checking. The
        // issuer would accept the old bearer; no new publication was authorized.
        await page.waitForTimeout(850);
        expect(writes).toHaveLength(1);
        expect(await page.evaluate(() => slotProbe.databases())).toEqual([]);
        expect(await page.evaluate(() => slotProbe.publish(2))).toBe(
          'published',
        );
        await expect
          .poll(() => page.evaluate(() => slotProbe.databases()))
          .toEqual([]);
        const preparation = await page.evaluate(() =>
          slotProbe.prepareStation(),
        );
        expect(writes.slice(2)).toEqual([preparation]);
        await expect
          .poll(() => page.evaluate(() => slotProbe.databases()))
          .toEqual([]);
        await page.evaluate(() => slotProbe.orphan());
        expect(await page.evaluate(() => slotProbe.databases())).toHaveLength(
          1,
        );
        await page.evaluate(() => slotProbe.logout());
        expect(await page.evaluate(() => slotProbe.databases())).toEqual([]);
        expect(writes).toHaveLength(3);
        expect(writes[1]).not.toBe(writes[0]);
        expect(unexpected).toEqual([]);
      } finally {
        release();
      }
    });
  }
});
