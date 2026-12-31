import { expect, test } from 'vitest';
import {
  activationId,
  preparationId,
  readinessId,
  resolutionId,
  validateUpgradeControl,
} from '../../src/lib/catalog/cloud-activation';
import { dexieCatalog, type Slot } from '../../src/lib/catalog/cloud-dexie';
import { catalogSlotId } from '../../src/lib/catalog/cloud-head';
import {
  catalogStorage,
  LegacyLibraryPresent,
} from '../../src/lib/catalog/cloud-rest';
import { digest, libraryIdForUser } from '../../src/lib/sync/intents';

async function fixture(allowPendingActivation?: true) {
  const account = 'fixture-account';
  const url = 'https://fixture.dexie.cloud';
  const namespace = await libraryIdForUser(account);
  const publication = crypto.randomUUID();
  const pointer = { id: namespace, epoch: crypto.randomUUID() };
  const seed: Slot = {
    id: catalogSlotId(namespace, 1),
    head: {
      account,
      library: crypto.randomUUID(),
      id: publication,
      revision: 1,
      base: 0,
      size: 3,
      bytes: 1,
      chunks: ['0'.repeat(64)],
    },
    sources: [publication],
  };
  const nextPublication = crypto.randomUUID();
  const next: Slot = {
    id: catalogSlotId(namespace, 2),
    head: {
      ...seed.head,
      base: 1,
      revision: 2,
      id: nextPublication,
      chunks: ['1'.repeat(64)],
    },
    sources: [nextPublication],
  };
  const preparation = {
    id: preparationId(namespace),
    mode: 'cloud-v1' as const,
    epoch: pointer.epoch,
    issuer: url,
    shared: await digest('shared catalog'),
    seed: await digest(seed),
  };
  const release = { ...preparation, id: resolutionId(namespace) };
  const rows = new Map<string, object>();
  for (const row of [pointer, preparation, release, seed, next])
    rows.set(row.id, row);
  const request: typeof fetch = async (input, init) => {
    expect(init?.method).toBe('GET');
    const key = new URL(String(input)).pathname.split('/').at(-1)!;
    const row = rows.get(key);
    if (row instanceof Response) return row;
    return row
      ? Response.json({ realmId: account, owner: account, ...row })
      : new Response(null, { status: 404 });
  };
  const store = catalogStorage({
    url,
    account,
    request,
    allowPendingActivation,
    signal: new AbortController().signal,
    token: async () => 'test',
    add: async () => {
      throw Error('read only');
    },
  });
  return {
    url,
    namespace,
    rows,
    pointer,
    preparation,
    release,
    seed,
    next,
    store,
    port: dexieCatalog(account, store),
  };
}

test('the SDK accepts the exact preparation and release controls', async () => {
  const { url, namespace, preparation, release } = await fixture();
  for (const receipt of [preparation, release]) {
    expect(() => validateUpgradeControl(receipt, url, namespace)).not.toThrow();
    const extra = { ...receipt, decision: 'open' };
    expect(() => validateUpgradeControl(extra, url, namespace)).toThrow();
  }
});

test('a fresh reader anchors to a verified release without reading retired blocks', async () => {
  const { store, port, next, seed } = await fixture();
  await expect(store.authority()).resolves.toEqual(seed);
  await expect(port.head()).resolves.toEqual(next.head);
});

test('no reader can use a cloud-only preparation before release', async () => {
  for (const pending of [undefined, true] as const) {
    const { rows, release, port } = await fixture(pending);
    rows.delete(release.id);
    await expect(port.head()).rejects.toBeInstanceOf(LegacyLibraryPresent);
  }
});

test('cloud controls never admit a reader when the V8 pointer is hidden or invalid', async () => {
  const { rows, pointer, port } = await fixture();
  rows.delete(pointer.id);
  await expect(port.head()).rejects.toBeInstanceOf(LegacyLibraryPresent);
  for (const mismatch of [
    { epoch: 'other-epoch' },
    { owner: 'other-account' },
    { realmId: 'other-account' },
    { extra: true },
  ]) {
    rows.set(pointer.id, { ...pointer, ...mismatch });
    await expect(port.head()).rejects.toBeInstanceOf(LegacyLibraryPresent);
  }
});

test('cloud release requires matching private controls and excludes paired activation', async () => {
  const { rows, namespace, preparation, release, port } = await fixture();
  for (const mismatch of [
    { id: readinessId(namespace) },
    { mode: 'other' },
    { issuer: 'https://other.dexie.cloud' },
    { epoch: '' },
    { shared: 'a'.repeat(64) },
    { seed: 'F'.repeat(64) },
    { lead: crypto.randomUUID() },
  ]) {
    rows.set(release.id, { ...release, ...mismatch });
    await expect(port.head()).rejects.toBeInstanceOf(LegacyLibraryPresent);
  }
  rows.set(release.id, release);
  rows.delete(preparation.id);
  await expect(port.head()).rejects.toBeInstanceOf(LegacyLibraryPresent);
  rows.set(preparation.id, preparation);
  for (const id of [readinessId(namespace), activationId(namespace)]) {
    rows.set(id, { id });
    await expect(port.head()).rejects.toBeInstanceOf(LegacyLibraryPresent);
    rows.delete(id);
  }
});

test('a warm reader continues checking the exact first slot', async () => {
  const { rows, seed, next, port } = await fixture();
  await expect(port.head()).resolves.toEqual(next.head);
  rows.set(seed.id, { ...seed, head: { ...seed.head, bytes: 2 } });
  await expect(port.head()).rejects.toBeInstanceOf(LegacyLibraryPresent);
  rows.delete(seed.id);
  await expect(port.head()).rejects.toBeInstanceOf(LegacyLibraryPresent);
});

test('a matching digest cannot bless an invalid first slot', async () => {
  const { rows, preparation, release, seed, port } = await fixture();
  for (const invalid of [
    { ...seed, head: { ...seed.head, revision: 2, base: 1 } },
    { ...seed, sources: [crypto.randomUUID()] },
  ]) {
    const seedDigest = await digest(invalid);
    rows.set(seed.id, invalid);
    rows.set(preparation.id, { ...preparation, seed: seedDigest });
    rows.set(release.id, { ...release, seed: seedDigest });
    await expect(port.head()).rejects.toBeInstanceOf(LegacyLibraryPresent);
  }
});

test('a release service outage keeps the retry path available', async () => {
  const { rows, release, port, next } = await fixture();
  rows.set(release.id, new Response(null, { status: 503 }));
  await expect(port.head()).rejects.not.toBeInstanceOf(LegacyLibraryPresent);
  rows.set(release.id, release);
  await expect(port.head()).resolves.toEqual(next.head);
});
