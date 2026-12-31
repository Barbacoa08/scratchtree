import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { createCatalogService } from '../../server/catalog/access';
import { CatalogStore } from '../../server/catalog/store';
import { catalogHttp } from '../../src/lib/catalog/cloud-http';
import {
  chunkDigest,
  encodeShared,
  type Proposal,
} from '../../src/lib/catalog/cloud-protocol';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import { liveEditor } from '../../src/lib/sync/production';

const origin = 'https://editor.test.invalid';
const url = 'https://catalog.test.invalid/api/catalog/v1';
const databaseUrl = 'https://catalog-test.dexie.cloud';
const account = 'owner-1';
const other = 'owner-2';
const token = 'synthetic-token';
const otherToken = 'other-synthetic-token';
const databases: DatabaseSync[] = [];
type MockGrant = {
  subject: string;
  state: string;
  canSync: boolean;
  accessUntil: string | null;
  firstPaymentSyncUntil?: string;
};

function open() {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  return db;
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function fixture(db = open()) {
  const until = new Date(Date.now() + 60_000).toISOString();
  const claims = {
    sub: account,
    email: 'synthetic@example.invalid',
    iss: 'https://dexie.cloud',
    aud: ['catalog-test', databaseUrl],
    scopes: ['ACCESS_DB'],
    exp: Date.now() / 1000 + 60,
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async (target, init) => {
    expect(String(target)).toBe(databaseUrl + '/token/validate');
    expect(init).toMatchObject({ cache: 'no-store', redirect: 'error' });
    const bearer = new Headers(init?.headers).get('Authorization');
    if (bearer === 'Bearer ' + token)
      return Response.json({ valid: true, claims });
    if (bearer === 'Bearer ' + otherToken)
      return Response.json({ valid: true, claims: { ...claims, sub: other } });
    return new Response(null, { status: 401 });
  });
  const allowedSubjects = new Set([account, other]);
  const accountStatus = vi.fn(
    async ({
      subject,
    }: {
      subject: string;
      signal: AbortSignal;
    }): Promise<MockGrant> => ({
      subject,
      state: 'paid',
      canSync: true,
      accessUntil: until,
    }),
  );
  const options = {
    db,
    origin,
    databaseUrl,
    authorization: { allowedSubjects, accountStatus },
    fetch,
  };
  return { options, fetch, claims, accountStatus, allowedSubjects, until };
}

function post(actor = account, bearer = token, endpoint = url) {
  return new Request(endpoint, {
    method: 'POST',
    headers: {
      Origin: origin,
      Authorization: 'Bearer ' + bearer,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ op: 'head', account: actor }),
  });
}

it('uses the verified subject to isolate stored heads across eligible accounts', async () => {
  const { options, fetch, accountStatus } = fixture();
  const handle = createCatalogService(options);
  const client = catalogHttp({
    url,
    account,
    token: async () => token,
    signal: new AbortController().signal,
    request: async (target, init) => {
      const headers = new Headers(init?.headers);
      headers.set('Origin', origin);
      return handle(new Request(target, { ...init, headers }));
    },
  });
  const bytes = encodeShared({ items: [], purges: [] });
  const proposal: Proposal = {
    account,
    library: crypto.randomUUID(),
    id: crypto.randomUUID(),
    base: 0,
    size: bytes.length,
    chunks: [await chunkDigest(bytes)],
  };
  expect(await client.prepare(proposal)).toEqual([0]);
  await client.put(proposal, 0, bytes);
  expect(await client.publish(proposal)).toMatchObject({ status: 'accepted' });
  expect(await client.head()).toMatchObject({ ...proposal, revision: 1 });
  const isolated = await handle(post(other, otherToken));
  expect(isolated.status).toBe(200);
  expect(await isolated.json()).toBeNull();
  expect((await handle(post(account, otherToken))).status).toBe(403);
  expect(fetch).toHaveBeenCalledTimes(6);
  expect(accountStatus).toHaveBeenCalledTimes(6);
  expect(accountStatus).toHaveBeenLastCalledWith({
    subject: other,
    token: otherToken,
    signal: expect.any(AbortSignal),
    databaseUrl,
  });
});

it('checks the Dexie audience, scope, and expiry before consulting enrollment', async () => {
  const { options, fetch, claims, accountStatus, allowedSubjects } = fixture();
  const handle = createCatalogService(options);
  expect((await handle(post(account, 'unverified'))).status).toBe(401);
  for (const invalid of [
    { aud: ['another', 'https://another.dexie.cloud'] },
    { scopes: ['ACCESS_DB', 'GLOBAL_READ'] },
    { exp: 0 },
  ]) {
    fetch.mockResolvedValueOnce(
      Response.json({ valid: true, claims: { ...claims, ...invalid } }),
    );
    expect((await handle(post())).status).toBe(401);
  }
  allowedSubjects.delete(account);
  expect((await handle(post())).status).toBe(401);
  expect(accountStatus).not.toHaveBeenCalled();
});

it('denies a subject removed from catalog enrollment during a status lookup', async () => {
  const { options, accountStatus, allowedSubjects, until } = fixture();
  const handle = createCatalogService(options);
  accountStatus.mockImplementationOnce(async () => {
    allowedSubjects.delete(account);
    return {
      subject: account,
      state: 'paid',
      canSync: true,
      accessUntil: until,
    };
  });
  expect((await handle(post())).status).toBe(401);
});

it('rechecks current coverage per request and fails closed for invalid or unavailable decisions', async () => {
  const { options, accountStatus, until } = fixture();
  const valid = {
    subject: account,
    state: 'paid',
    canSync: true,
    accessUntil: until,
  };
  const handle = createCatalogService(options);
  expect((await handle(post())).status).toBe(200);
  for (const grant of [
    { ...valid, subject: other },
    { ...valid, state: 'setup' },
    { ...valid, state: 'expired' },
    { ...valid, state: 'checking-renewal' },
    { ...valid, canSync: false },
    { ...valid, accessUntil: 'invalid' },
    { ...valid, accessUntil: '2025-01-01T00:00:00.000Z' },
  ]) {
    accountStatus.mockResolvedValueOnce(grant);
    expect((await handle(post())).status).toBe(401);
  }
  accountStatus.mockRejectedValueOnce(Error('Private entitlement detail'));
  const unavailable = await handle(post());
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({
    error: 'Catalog request failed.',
  });
});

it('accepts lifetime, trial, renewal grace, and verified first-payment coverage', async () => {
  const { options, accountStatus, until } = fixture();
  const handle = createCatalogService(options);
  for (const grant of [
    { state: 'lifetime', accessUntil: null },
    { state: 'trial', accessUntil: until },
    { state: 'grace', accessUntil: until },
    {
      state: 'checking-renewal',
      accessUntil: until,
      firstPaymentSyncUntil: until,
    },
  ]) {
    accountStatus.mockImplementationOnce(async () => ({
      subject: account,
      canSync: true,
      ...grant,
    }));
    expect((await handle(post())).status).toBe(200);
  }
});

it('rejects versions and paths other than the versioned catalog route', async () => {
  const { options, fetch } = fixture();
  const handle = createCatalogService(options);
  for (const path of [
    '/api/catalog',
    '/api/catalog/v2',
    '/api/catalog/v1/',
    '/api/catalog/v1?x=1',
  ]) {
    expect(
      (await handle(post(account, token, new URL(path, url).href))).status,
    ).toBe(404);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects production configuration and binds the dedicated SQLite store to the exact Dexie origin and wire version', () => {
  const { options } = fixture();
  for (const databaseUrl of [
    cloudConfiguration.databaseUrl,
    'http://catalog-test.dexie.cloud',
    'https://catalog-test.dexie.cloud:1234',
    'https://catalog-test.dexie.cloud/extra',
    'https://person@catalog-test.dexie.cloud',
  ])
    expect(() => createCatalogService({ ...options, databaseUrl })).toThrow();
  expect(() =>
    createCatalogService({ ...options, origin: liveEditor }),
  ).toThrow();
  expect(() => createCatalogService(options)).not.toThrow();
  expect(() =>
    createCatalogService({ ...options, databaseUrl: databaseUrl + '/' }),
  ).not.toThrow();
  expect(() =>
    createCatalogService({
      ...options,
      databaseUrl: 'https://another.dexie.cloud',
    }),
  ).toThrow();
  options.db.exec('UPDATE catalog_binding SET version = 2');
  expect(() => createCatalogService(options)).toThrow();
});

it('refuses an unbound catalog database with notes stored under an unknown authority', async () => {
  const { options } = fixture();
  const port = new CatalogStore(options.db).forAccount(account);
  const bytes = encodeShared({ items: [], purges: [] });
  const proposal: Proposal = {
    account,
    library: crypto.randomUUID(),
    id: crypto.randomUUID(),
    base: 0,
    size: bytes.length,
    chunks: [await chunkDigest(bytes)],
  };
  await port.prepare(proposal);
  await port.put(proposal, 0, bytes);
  expect(await port.publish(proposal)).toMatchObject({ status: 'accepted' });
  expect(() => createCatalogService(options)).toThrow();
  expect(await port.head()).toMatchObject({ ...proposal, revision: 1 });
});

it('disconnect cancels both the Dexie verifier and the downstream entitlement check', async () => {
  const { options, fetch, accountStatus, claims } = fixture();
  const handle = createCatalogService(options);
  const controller = new AbortController();
  const verified = Promise.withResolvers<Response>();
  fetch.mockReturnValueOnce(verified.promise);
  const pending = handle(new Request(post(), { signal: controller.signal }));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  controller.abort();
  expect((await pending).status).toBe(408);
  verified.resolve(Response.json({ valid: true, claims }));
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(accountStatus).not.toHaveBeenCalled();
  const next = new AbortController();
  accountStatus.mockImplementationOnce(async ({ signal }) => {
    await new Promise((resolve) =>
      signal.addEventListener('abort', resolve, { once: true }),
    );
    throw Error('Cancelled');
  });
  const request = handle(new Request(post(), { signal: next.signal }));
  await vi.waitFor(() => expect(accountStatus).toHaveBeenCalledOnce());
  next.abort();
  expect((await request).status).toBe(408);
  expect(accountStatus.mock.calls[0][0].signal.aborted).toBe(true);
});
