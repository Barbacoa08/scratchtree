import { expect, it, vi } from 'vitest';
import { createDexieVerification } from '../../server/billing/dexie';
import { createAccountService } from '../../server/billing/service';
import { libraryIdForUser } from '../../src/lib/sync/intents';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import type { BillingEnvironment } from '../../server/billing/environment';

const subject = 'synthetic-writer';
const token = 'verified.synthetic.bearer';
const email = 'writer@example.test';
const issuer = 'https://sandbox1.dexie.cloud';
const origin = 'https://editor.example.test';
const start = Date.parse('2026-12-08T21:00:00Z');
const library = '10000000-0000-4000-8000-000000000001';
const epoch = '20000000-0000-4000-8000-000000000002';

async function fixture({
  catalogReady = true,
  environment,
  databaseUrl = issuer,
}: {
  catalogReady?: boolean;
  environment?: BillingEnvironment;
  databaseUrl?: string;
} = {}) {
  let now = start;
  const libraryId = await libraryIdForUser(subject);
  const slotPath = (revision: number) =>
    '/my/catalogSlots/s1-' + libraryId + '-' + revision;
  const legacyPath = '/my/libraries/' + libraryId;
  const proof = {
    libraryId,
    epoch,
    catalog: { version: 1, library, revision: 1 },
  };
  const slot = (revision: number) => ({
    id: 's1-' + libraryId + '-' + revision,
    realmId: subject,
    head: {
      account: subject,
      library,
      id: epoch,
      revision,
      base: revision - 1,
      size: 20,
      chunks: ['a'.repeat(64)],
      bytes: 0,
    },
    sources: [epoch],
  });
  const provider = {
    valid: true,
    claims: {
      sub: subject,
      email,
      iss: 'https://dexie.cloud',
      aud: [new URL(databaseUrl).hostname.split('.')[0], databaseUrl],
      exp: start / 1000 + 10_800,
      scopes: ['ACCESS_DB'],
    },
  };
  const replies = new Map<string, () => Response>([
    ['/token/validate', () => Response.json(provider)],
    [slotPath(1), () => Response.json(slot(1))],
  ]);
  const fetcher = vi.fn<typeof fetch>(async (value, init) => {
    const url = new URL(String(value));
    expect(url.origin).toBe(databaseUrl);
    expect(url.search).toBe('');
    expect(init).toMatchObject({ cache: 'no-store', redirect: 'error' });
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer ' + token,
    );
    return replies.get(url.pathname)?.() ?? new Response(null, { status: 404 });
  });
  let stored: { etag: string; value: unknown } | null = null;
  let version = 0;
  const store = {
    read: async () => structuredClone(stored),
    write: vi.fn(
      async (_key: string, value: unknown, expected: string | null) => {
        if ((stored?.etag ?? null) !== expected) return false;
        stored = { etag: String(++version), value: structuredClone(value) };
        return true;
      },
    ),
  };
  const handle = createAccountService({
    store,
    databaseUrl,
    environment,
    origins: new Set([origin]),
    enabled: true,
    signupAllowed: (candidate) => candidate === subject,
    lifetimeSubject: '',
    ...createDexieVerification({
      databaseUrl,
      now: () => now,
      fetch: fetcher,
      catalogReady: catalogReady ? (environment ?? 'sandbox') : undefined,
    }),
    now: () => now,
  });
  function request(path: string, body: unknown, requestOrigin = origin) {
    return handle(
      new Request('https://account.example.test/api/account/' + path, {
        method: 'POST',
        headers: {
          Origin: requestOrigin,
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    );
  }
  return {
    provider,
    replies,
    fetcher,
    store,
    slot,
    slotPath,
    legacyPath,
    proof,
    join: () => request('status', {}),
    ready: (body: unknown = proof, requestOrigin = origin) =>
      request('ready', body, requestOrigin),
    shift: (millis: number) => {
      now += millis;
    },
    reads: () =>
      fetcher.mock.calls.map(([value]) => new URL(String(value)).pathname),
  };
}

it('issues one 14-day trial for the exact current Catalog publication and reuses it on retry', async () => {
  const f = await fixture();
  expect((await f.join()).status).toBe(200);
  f.fetcher.mockClear();
  const response = await f.ready();
  expect(response.status).toBe(200);
  const first = await response.json();
  expect(first).toMatchObject({
    subject,
    state: 'trial',
    version: 2,
    trialTerm: '14-days',
    trialEndsAt: new Date(start + 14 * 86_400_000).toISOString(),
  });
  expect(f.reads()).toEqual([
    '/token/validate',
    f.legacyPath,
    f.slotPath(1),
    f.slotPath(2),
  ]);
  expect((await f.store.read())?.value).toMatchObject({
    trial: { startedAt: start, libraryId: f.proof.libraryId, epoch },
  });
  f.replies.delete(f.slotPath(1));
  f.shift(60_000);
  f.fetcher.mockClear();
  const retry = await f.ready();
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({
    version: first.version,
    trialEndsAt: first.trialEndsAt,
  });
  expect(f.reads()).toEqual(['/token/validate']);
  expect(f.store.write).toHaveBeenCalledTimes(2);
});

it('keeps untagged readiness on the V8 pointer and blocks Catalog when that pointer exists', async () => {
  const f = await fixture();
  const v8 = { libraryId: f.proof.libraryId, epoch: 'v8-epoch' };
  f.replies.set(f.legacyPath, () =>
    Response.json({
      id: v8.libraryId,
      epoch: v8.epoch,
      owner: subject,
      realmId: subject,
    }),
  );
  await f.join();
  f.fetcher.mockClear();
  expect((await f.ready()).status).toBe(409);
  expect(f.reads()).toEqual(['/token/validate', f.legacyPath]);
  expect((await f.ready(v8)).status).toBe(200);
  expect((await f.store.read())?.value).toMatchObject({ trial: v8 });
});

it.each([{ catalogReady: false }, { environment: 'live' as const }])(
  'rejects the Catalog proof when unavailable in the account service %j',
  async (options) => {
    const f = await fixture(options);
    await f.join();
    f.fetcher.mockClear();
    expect((await f.ready()).status).toBe(400);
    expect(f.reads()).toEqual(['/token/validate']);
    expect(f.store.write).toHaveBeenCalledTimes(1);
  },
);

it('does not opt the production Dexie database in to Catalog readiness', async () => {
  const f = await fixture({ databaseUrl: cloudConfiguration.databaseUrl });
  await f.join();
  f.fetcher.mockClear();
  expect((await f.ready()).status).toBe(400);
  expect(f.reads()).toEqual(['/token/validate']);
});

it('requires the exact tagged format and the derived library namespace', async () => {
  const f = await fixture();
  await f.join();
  f.fetcher.mockClear();
  for (const body of [
    { ...f.proof, libraryId: library },
    { ...f.proof, epoch: 'v8-epoch' },
    { ...f.proof, unknown: 'extra' },
    { ...f.proof, catalog: null },
    { ...f.proof, catalog: { ...f.proof.catalog, version: 2 } },
    { ...f.proof, catalog: { ...f.proof.catalog, library: f.proof.libraryId } },
    { ...f.proof, catalog: { ...f.proof.catalog, revision: 0 } },
    {
      ...f.proof,
      catalog: { ...f.proof.catalog, revision: Number.MAX_SAFE_INTEGER },
    },
  ])
    expect((await f.ready(body)).status).toBe(400);
  expect(f.reads()).toEqual(Array(8).fill('/token/validate'));
  expect(f.store.write).toHaveBeenCalledTimes(1);
});

it('authorizes requests and verifies issuer, database, subject, and eligible setup', async () => {
  const f = await fixture();
  expect((await f.ready()).status).toBe(409);
  expect((await f.ready(f.proof, 'https://other.example.test')).status).toBe(
    403,
  );
  await f.join();
  f.provider.claims.aud = ['other', 'https://other.dexie.cloud'];
  expect((await f.ready()).status).toBe(401);
  f.provider.claims.aud = ['sandbox1', issuer];
  f.provider.claims.sub = 'different-writer';
  expect((await f.ready()).status).toBe(400);
  f.provider.claims.sub = subject;
  f.shift(3_600_000);
  expect((await f.ready()).status).toBe(409);
  expect(f.reads().every((path) => path === '/token/validate')).toBe(true);
  expect(f.store.write).toHaveBeenCalledTimes(1);
});

it('rejects stale proofs, then accepts the current Catalog revision', async () => {
  const f = await fixture();
  await f.join();
  const newer = f.slot(2);
  newer.head.id = crypto.randomUUID();
  f.replies.set(f.slotPath(2), () => Response.json(newer));
  expect((await f.ready()).status).toBe(409);
  expect(f.store.write).toHaveBeenCalledTimes(1);
  const attempt = await f.ready({
    ...f.proof,
    epoch: newer.head.id,
    catalog: { ...f.proof.catalog, revision: 2 },
  });
  expect(attempt.status).toBe(200);
  expect((await f.store.read())?.value).toMatchObject({
    trial: { epoch: newer.head.id },
  });
});

it('requires a complete, exact slot, account realm, epoch, and publication metadata', async () => {
  const f = await fixture();
  await f.join();
  const exact = f.slot(1);
  for (const slot of [
    [],
    { ...exact, id: 'other-slot' },
    { ...exact, realmId: 'other-realm' },
    { ...exact, realmId: undefined },
    { ...exact, owner: 'other-owner' },
    { ...exact, head: { ...exact.head, account: 'other-account' } },
    { ...exact, head: { ...exact.head, library: crypto.randomUUID() } },
    { ...exact, head: { ...exact.head, id: crypto.randomUUID() } },
    { ...exact, head: { ...exact.head, revision: 2 } },
    { ...exact, head: { ...exact.head, chunks: [] } },
    { ...exact, sources: [] },
    { ...exact, next: 'unknown-field' },
  ]) {
    f.replies.set(f.slotPath(1), () => Response.json(slot));
    expect((await f.ready()).status).toBe(409);
  }
  expect(f.store.write).toHaveBeenCalledTimes(1);
});

it('requires definitive absence of both the legacy pointer and the next slot', async () => {
  const f = await fixture();
  await f.join();
  for (const path of [f.legacyPath, f.slotPath(2)]) {
    for (const reply of [
      () => Response.json(null),
      () => new Response(null, { status: 401 }),
      () => new Response(null, { status: 403 }),
      () => new Response(null, { status: 500 }),
      () => new Response(null, { status: 206 }),
      () =>
        new Response(null, {
          status: 404,
          headers: { Link: '</other>; rel=next' },
        }),
      () =>
        new Response(null, {
          status: 404,
          headers: { 'Content-Range': 'items 0-0/1' },
        }),
      () =>
        Object.defineProperty(
          new Response(null, { status: 404 }),
          'redirected',
          { value: true },
        ),
      () =>
        Object.defineProperty(new Response(null, { status: 404 }), 'url', {
          value: 'https://other.dexie.cloud/missing',
        }),
    ]) {
      f.replies.set(path, reply);
      expect((await f.ready()).ok).toBe(false);
    }
    f.replies.delete(path);
  }
  expect(f.store.write).toHaveBeenCalledTimes(1);
  expect((await f.ready()).status).toBe(200);
});

it('declines partial, truncated, redirected, or oversized current proof responses', async () => {
  const f = await fixture();
  await f.join();
  const exact = f.slot(1);
  for (const reply of [
    () => Response.json(exact, { status: 206 }),
    () =>
      Response.json(exact, { headers: { 'Content-Range': 'bytes 0-99/200' } }),
    () => Response.json(exact, { headers: { 'Content-Length': '2000' } }),
    () => Response.json(exact, { headers: { 'Content-Length': '99999' } }),
    () =>
      new Response('{', { headers: { 'Content-Type': 'application/json' } }),
    () =>
      Object.defineProperty(Response.json(exact), 'redirected', {
        value: true,
      }),
  ]) {
    f.replies.set(f.slotPath(1), reply);
    expect((await f.ready()).ok).toBe(false);
  }
  expect(f.store.write).toHaveBeenCalledTimes(1);
});

it('keeps the setup deadline and atomic first trial when requests race', async () => {
  const expired = await fixture();
  await expired.join();
  expired.replies.set(expired.slotPath(2), () => {
    expired.shift(3_600_000);
    return new Response(null, { status: 404 });
  });
  expect((await expired.ready()).status).toBe(409);
  expect(expired.store.write).toHaveBeenCalledTimes(1);

  const f = await fixture();
  await f.join();
  const both = await Promise.all([f.ready(), f.ready()]);
  expect(both.map((result) => result.status)).toEqual([200, 200]);
  expect(await both[0].json()).toEqual(await both[1].json());
  expect((await f.store.read())?.value).toMatchObject({ version: 2 });
});

it.each([1, 2])(
  'rejects an otherwise exact proof when slot %i is missing from the cold discovery path',
  async (missing) => {
    const f = await fixture();
    await f.join();
    const latest = f.slot(4);
    for (const revision of [1, 2, 3, 4])
      f.replies.set(f.slotPath(revision), () =>
        Response.json(f.slot(revision)),
      );
    f.replies.delete(f.slotPath(missing));
    expect(
      (
        await f.ready({
          ...f.proof,
          epoch: latest.head.id,
          catalog: { ...f.proof.catalog, revision: latest.head.revision },
        })
      ).status,
    ).toBe(409);
    expect(f.store.write).toHaveBeenCalledTimes(1);
  },
);

it('requires the cold discovery path to agree on the account, realm, ownership, and library', async () => {
  const f = await fixture();
  await f.join();
  const first = f.slot(1);
  const latest = f.slot(2);
  f.replies.set(f.slotPath(2), () => Response.json(latest));
  for (const previous of [
    { ...first, owner: 'foreign-owner' },
    { ...first, realmId: 'foreign-realm' },
    { ...first, head: { ...first.head, account: 'foreign-account' } },
    { ...first, head: { ...first.head, revision: 7 } },
    { ...first, head: { ...first.head, library: crypto.randomUUID() } },
  ]) {
    f.replies.set(f.slotPath(1), () => Response.json(previous));
    expect(
      (
        await f.ready({
          ...f.proof,
          epoch: latest.head.id,
          catalog: { ...f.proof.catalog, revision: latest.head.revision },
        })
      ).status,
    ).toBe(409);
  }
  expect(f.store.write).toHaveBeenCalledTimes(1);
});

it('discovers a distant head with bounded exact reads and rechecks the next slot', async () => {
  const f = await fixture();
  await f.join();
  const revision = 127;
  const latest = f.slot(revision);
  for (let n = 1; n <= revision; n++)
    f.replies.set(f.slotPath(n), () => Response.json(f.slot(n)));
  let successorReads = 0;
  f.replies.set(f.slotPath(revision + 1), () => {
    successorReads++;
    return successorReads === 1
      ? new Response(null, { status: 404 })
      : Response.json(f.slot(revision + 1));
  });
  const proof = {
    ...f.proof,
    epoch: latest.head.id,
    catalog: { ...f.proof.catalog, revision },
  };
  f.fetcher.mockClear();
  expect((await f.ready(proof)).status).toBe(409);
  expect(successorReads).toBe(2);
  expect(f.reads().length).toBeLessThan(20);
  expect(f.store.write).toHaveBeenCalledTimes(1);

  f.replies.delete(f.slotPath(revision + 1));
  f.fetcher.mockClear();
  expect((await f.ready(proof)).status).toBe(200);
  expect(f.reads().length).toBeLessThan(20);
  expect(f.reads().at(-1)).toBe(f.slotPath(revision + 1));
});

it.each([429, 500, 503])(
  'reports upstream HTTP %i as a retryable service failure',
  async (status) => {
    const f = await fixture();
    await f.join();
    f.replies.set(f.slotPath(2), () => new Response(null, { status }));
    expect((await f.ready()).status).toBe(503);
    expect(f.store.write).toHaveBeenCalledTimes(1);
    f.replies.delete(f.slotPath(2));
    expect((await f.ready()).status).toBe(200);
  },
);

it('cancels an unread proof body at the overall verification deadline', async () => {
  const f = await fixture();
  await f.join();
  const deadline = new AbortController();
  const timer = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValue(deadline.signal);
  const reading = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  try {
    f.replies.set(
      f.slotPath(1),
      () =>
        new Response(
          new ReadableStream(
            {
              pull() {
                reading.resolve();
              },
              cancel() {
                canceled.resolve();
              },
            },
            { highWaterMark: 0 },
          ),
          {
            headers: { 'Content-Type': 'application/json' },
          },
        ),
    );
    const pending = f.ready();
    await reading.promise;
    deadline.abort(new DOMException('Verification timed out.', 'TimeoutError'));
    expect((await pending).status).toBe(503);
    await canceled.promise;
    expect(timer).toHaveBeenCalledTimes(2);
    expect(f.store.write).toHaveBeenCalledTimes(1);
  } finally {
    timer.mockRestore();
  }
});
