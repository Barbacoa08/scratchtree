import { test, expect, vi } from 'vitest';
import type { CatalogDatabase } from '../../src/lib/catalog/database';
import {
  preparationFor,
  preparationId,
  readinessFor,
  stationKey,
  activationId,
  resolutionId,
  resolutionFor,
} from '../../src/lib/catalog/cloud-activation';
import { catalogStorage } from '../../src/lib/catalog/cloud-rest';
import { catalogSlotId } from '../../src/lib/catalog/cloud-head';
import { dexieCatalog } from '../../src/lib/catalog/cloud-dexie';
import { digest, libraryIdForUser } from '../../src/lib/sync/intents';

async function fixture() {
  const url = 'https://fixture.dexie.cloud',
    account = 'me';
  const namespace = await libraryIdForUser(account);
  const epoch = crypto.randomUUID(),
    library = crypto.randomUUID(),
    publication = crypto.randomUUID();
  const seed = {
    id: catalogSlotId(namespace, 1),
    head: {
      account,
      library,
      id: publication,
      revision: 1,
      base: 0,
      size: 3,
      bytes: 1,
      chunks: ['0'.repeat(64)],
    },
    sources: [publication],
  };
  const receipt = {
    id: activationId(namespace),
    issuer: url,
    lead: crypto.randomUUID(),
    peer: crypto.randomUUID(),
    epoch,
    library,
    publication,
    shared: await digest('shared'),
    seed: await digest(seed),
  };
  const next = {
    ...seed,
    id: catalogSlotId(namespace, 2),
    head: { ...seed.head, base: 1, revision: 2, id: crypto.randomUUID() },
  };
  const rows = new Map<string, object>();
  rows.set(namespace, { id: namespace, epoch });
  for (const row of [
    receipt,
    seed,
    next,
    resolutionFor(receipt, namespace, 'open'),
    readinessFor(receipt, namespace),
    preparationFor(receipt, namespace),
  ])
    rows.set(row.id, row);
  const pin = { key: 'catalog-upgrade-v1', station: receipt.lead, receipt };
  const get = vi.fn(async (_key: string): Promise<unknown> =>
    _key === stationKey
      ? { key: stationKey, id: receipt.lead }
      : structuredClone(pin),
  );
  const station = { table: () => ({ get }) } as unknown as CatalogDatabase;
  const reads: string[] = [];
  const request: typeof fetch = async (input, init) => {
    expect(init?.method).toBe('GET');
    expect(init?.cache).toBe('no-store');
    const path = new URL(String(input)).pathname;
    const key = path.split('/').at(-1)!;
    expect(path).toBe(
      '/my/' + (key === namespace ? 'libraries' : 'catalogSlots') + '/' + key,
    );
    reads.push(key);
    const row = rows.get(key);
    return row
      ? Response.json({ realmId: account, owner: account, ...row })
      : new Response(null, { status: 404 });
  };
  const store = catalogStorage({
    url,
    station,
    request,
    signal: new AbortController().signal,
    account,
    token: async () => 'test',
    add: async () => {
      throw Error('read only');
    },
  });
  return {
    seed,
    receipt,
    namespace,
    pin,
    get,
    rows,
    next,
    reads,
    store,
    port: dexieCatalog(account, store),
  };
}
test('a prepared station rechecks authority on warm heads even after seed blocks retire', async () => {
  const f = await fixture();
  expect(await f.port.head()).toEqual(f.next.head);
  expect(f.reads).toContain(f.seed.id);
  f.rows.set(resolutionId(f.namespace), { id: resolutionId(f.namespace) });
  await expect(f.port.head()).rejects.toThrow();
  await expect(f.store.authority()).rejects.toThrow();
});
test('a paired release never admits a profile without its station pin', async () => {
  const f = await fixture();
  f.get.mockResolvedValue(undefined);
  await expect(f.port.head()).rejects.toThrow('earlier sync format');
  expect(f.reads).toEqual([f.namespace, preparationId(f.namespace)]);
});
test('a missing, changed, or redirected source, activation, or seed holds the prepared station', async () => {
  const f = await fixture();
  for (const key of [
    f.namespace,
    f.receipt.id,
    f.seed.id,
    readinessFor(f.receipt, f.namespace).id,
  ]) {
    const prior = f.rows.get(key)!;
    f.rows.delete(key);
    await expect(f.port.head()).rejects.toThrow();
    for (const mismatch of [
      { owner: 'other' },
      { realmId: 'other' },
      { id: 'other' },
      { unexpected: true },
    ]) {
      f.rows.set(key, { ...prior, ...mismatch });
      await expect(f.port.head()).rejects.toThrow();
    }
    f.rows.set(key, prior);
  }
  for (const changed of [
    { epoch: crypto.randomUUID() },
    { issuer: 'https://other.dexie.cloud' },
    { shared: await digest('new') },
    { seed: await digest('other') },
  ]) {
    f.rows.set(f.receipt.id, { ...f.receipt, ...changed });
    await expect(f.port.head()).rejects.toThrow();
  }
  f.rows.set(f.receipt.id, f.receipt);
  f.rows.set(f.seed.id, { ...f.seed, sources: [crypto.randomUUID()] });
  await expect(f.port.head()).rejects.toThrow();
  f.rows.set(f.seed.id, f.seed);
  f.rows.set(f.namespace, { id: f.namespace, epoch: crypto.randomUUID() });
  await expect(f.port.head()).rejects.toThrow();
});
test('an ordinary read requires the positive decision even after activation', async () => {
  const f = await fixture();
  f.rows.delete(resolutionId(f.namespace));
  await expect(f.store.authority()).rejects.toThrow();
  f.rows.set(
    resolutionId(f.namespace),
    resolutionFor(f.receipt, f.namespace, 'withdraw'),
  );
  await expect(f.store.authority()).rejects.toThrow('withdrawn');
});

test('a copied activation pin requires its own exact station', async () => {
  const f = await fixture();
  f.get
    .mockResolvedValueOnce(f.pin)
    .mockResolvedValueOnce({ key: stationKey, id: f.receipt.peer });
  await expect(f.store.authority()).rejects.toThrow();
  expect(f.reads).toEqual([]);
});

test('a malformed pin never falls through to an empty account', async () => {
  const f = await fixture();
  f.rows.clear();
  for (const marker of [
    null,
    {},
    { ...f.pin, receipt: { ...f.receipt, id: 'other' } },
    {
      ...f.pin,
      receipt: { ...f.receipt, issuer: 'https://other.dexie.cloud' },
    },
  ]) {
    f.get.mockResolvedValueOnce(marker);
    await expect(f.port.head()).rejects.toThrow();
  }
  expect(f.reads).toEqual([]);
});

test('an unprepared profile cannot adopt an upgrade even with the legacy pointer hidden', async () => {
  const f = await fixture();
  f.get.mockResolvedValue(undefined);
  for (const row of [
    preparationFor(f.receipt, f.namespace),
    f.receipt,
    { id: resolutionId(f.namespace) },
  ]) {
    f.rows.clear();
    f.rows.set(row.id, row);
    await expect(f.port.head()).rejects.toThrow('earlier sync format');
  }
});
test('a valid same-account warm floor cannot change the approved library', async () => {
  const f = await fixture();
  f.next.head.library = crypto.randomUUID();
  const warm = dexieCatalog('me', f.store, f.next.head);
  await expect(warm.head()).rejects.toThrow();
});

test('discovery reuses the exact approved seed and rejects a conflicting first floor', async () => {
  const f = await fixture();
  f.rows.delete(f.next.id);
  const slot = vi.spyOn(f.store, 'slot');
  expect(await f.port.head()).toEqual(f.seed.head);
  expect(slot.mock.calls.some(([id]) => id === f.seed.id)).toBe(false);
  const floor = { ...f.seed.head, id: crypto.randomUUID() };
  await expect(dexieCatalog('me', f.store, floor).head()).rejects.toThrow();
});
test('preparation inserted during discovery blocks the first candidate', async () => {
  const f = await fixture();
  f.get.mockResolvedValue(undefined);
  f.rows.clear();
  const lookup = f.store.slot;
  f.store.slot = async (id) => {
    const prepared = preparationFor(f.receipt, f.namespace);
    f.rows.set(prepared.id, prepared);
    f.rows.set(f.seed.id, f.seed);
    return lookup(id);
  };
  await expect(f.port.head()).rejects.toThrow('earlier sync format');
});

test('a second publication stages only against its exact prepared first slot', async () => {
  const f = await fixture();
  f.rows.delete(f.next.id);
  const { revision: _revision, bytes: _bytes, ...proposal } = f.next.head;
  proposal.chunks = ['1'.repeat(64)];
  f.store.read = async () => null;
  await f.port.head();
  expect(await f.port.prepare(proposal)).toEqual([0]);
  await expect(
    f.port.prepare({ ...proposal, library: crypto.randomUUID() }),
  ).rejects.toThrow();
  f.rows.set(resolutionId(f.namespace), { id: resolutionId(f.namespace) });
  await expect(f.port.prepare(proposal)).rejects.toThrow();
});
