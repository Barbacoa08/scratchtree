import { expect, test } from 'vitest';
import {
  dexieCatalog,
  type CatalogStorage,
  type Slot,
} from '../../src/lib/catalog/cloud-dexie';
import {
  CHUNK_BYTES as max,
  validateProposal,
} from '../../src/lib/catalog/cloud-protocol';
import { freeze, layout, segment } from '../../src/lib/catalog/cloud-journal';
import { item } from '../fixtures/items';
const account = 'test-subject',
  library = crypto.randomUUID();
function memory() {
  const slots = new Map<string, Slot>(),
    blocks = new Map<string, Uint8Array>();
  let lose = false;
  const storage: CatalogStorage = {
    async slot(key) {
      return slots.get(key) ?? null;
    },
    async add(row) {
      if (!slots.has(row.id)) slots.set(row.id, row);
      if (lose) {
        lose = false;
        throw Error('lost');
      }
    },
    async read(key) {
      return blocks.get(key) ?? null;
    },
    async put(key, data) {
      blocks.set(key, data);
    },
    async remove(key) {
      blocks.delete(key);
    },
  };
  return {
    slots,
    blocks,
    storage,
    port: () => dexieCatalog(account, storage),
    drop() {
      lose = true;
    },
  };
}
async function proposal(base: number, markdown = 'abc') {
  return freeze(account, library, base, {
    items: [item({ id: crypto.randomUUID(), markdown })],
    purges: [],
  });
}
async function stage(
  port: ReturnType<typeof dexieCatalog>,
  data: Awaited<ReturnType<typeof proposal>>,
) {
  for (const i of await port.prepare(data.proposal))
    await port.put(data.proposal, i, segment(data.bytes, i, data.proposal));
}
test('two admitted contenders have one durable winner and one rebase', async () => {
  const db = memory(),
    a = db.port(),
    b = db.port(),
    first = await proposal(0),
    second = await proposal(0);
  await stage(a, first);
  await stage(b, second);
  const replies = await Promise.all([
    a.publish(first.proposal, 3),
    b.publish(second.proposal, 3),
  ]);
  expect(replies.map((r) => r.status).sort()).toEqual(['accepted', 'stale']);
  const head = await db.port().head();
  expect(head?.revision).toBe(1);
  const winner = head?.id === first.proposal.id ? first : second;
  expect(await db.port().get(head!, 0)).toEqual(winner.bytes);
  expect(db.blocks.size).toBe(1);
});
test('a dropped commit response is recoverable without duplicating the upload', async () => {
  const db = memory(),
    port = db.port(),
    data = await proposal(0);
  await stage(port, data);
  db.drop();
  await expect(port.publish(data.proposal, 3)).rejects.toThrow();
  const fresh = db.port();
  expect((await fresh.publish(data.proposal, 3)).status).toBe('accepted');
  expect(db.slots.size).toBe(1);
  const next = await proposal(1, 'abcd');
  await stage(fresh, next);
  expect((await fresh.publish(next.proposal, 4)).status).toBe('accepted');
  expect((await db.port().publish(data.proposal, 3)).status).toBe('accepted');
  expect((await db.port().head())?.bytes).toBe(4);
  expect(db.blocks.size).toBe(1);
});
test('abandoned parts wait through an empty slot and a lost winning reply', async () => {
  const db = memory();
  const upload = await proposal(0);
  const p = upload.proposal;
  const signal = new AbortController().signal;
  const port = db.port();
  await stage(port, upload);
  const keys = [...db.blocks.keys()];
  expect(await port.retireAbandoned!(p, 0, signal)).toBe(0);
  expect([...db.blocks.keys()]).toEqual(keys);

  db.drop();
  await expect(port.publish(p, 3)).rejects.toThrow('lost');
  expect(await db.port().retireAbandoned!(p, 0, signal)).toBeNull();
  expect([...db.blocks.keys()]).toEqual(keys);
  expect(await db.port().get((await db.port().head())!, 0)).toEqual(
    upload.bytes,
  );
});

test('abandoned parts need an exact losing slot and retry a failed removal', async () => {
  const db = memory();
  const previous = await proposal(0);
  const a = db.port();
  await stage(a, previous);
  await a.publish(previous.proposal, 3);
  const abandoned = await proposal(1);
  const p = abandoned.proposal;
  await stage(a, abandoned);
  const peer = await proposal(1, 'peer');
  await stage(a, peer);
  await a.publish(peer.proposal, 4);
  const latest = await proposal(2, 'latest');
  await stage(a, latest);
  await a.publish(latest.proposal, 6);
  const abandonedKey = 'p1-' + p.id + '-' + p.chunks[0];
  const latestKey =
    'p1-' + latest.proposal.id + '-' + latest.proposal.chunks[0];
  const keys = [abandonedKey, latestKey];
  expect([...db.blocks.keys()]).toEqual(keys);

  const winner = [...db.slots.values()].find((s) => s.head.revision === 2)!;
  db.slots.delete(winner.id);
  const signal = new AbortController().signal;
  expect(await db.port().retireAbandoned!(p, 0, signal)).toBe(0);
  expect([...db.blocks.keys()]).toEqual(keys);
  db.slots.set(winner.id, { ...winner, sources: [p.id] });
  await expect(db.port().retireAbandoned!(p, 0, signal)).rejects.toThrow();
  expect([...db.blocks.keys()]).toEqual(keys);
  db.slots.set(winner.id, winner);

  const failing = dexieCatalog(account, {
    ...db.storage,
    async remove() {
      throw Error('lost removal');
    },
  });
  expect(await failing.retireAbandoned!(p, 0, signal)).toBe(0);
  expect([...db.blocks.keys()]).toEqual(keys);
  expect(await db.port().retireAbandoned!(p, 0, signal)).toBeNull();
  expect([...db.blocks.keys()]).toEqual([latestKey]);
});

test('missing or modified blocks cannot be published or installed', async () => {
  const db = memory(),
    a = db.port(),
    data = await proposal(0);
  await stage(a, data);
  db.blocks.clear();
  await expect(a.publish(data.proposal, 3)).rejects.toThrow();
  expect(await db.port().head()).toBeNull();
  await stage(db.port(), data);
  await db.port().publish(data.proposal, 3);
  const head = await db.port().head();
  for (const bytes of db.blocks.values()) bytes[0] ^= 1;
  await expect(db.port().get(head!, 0)).rejects.toThrow();
});

test('SDK ownership decoration cannot mutate the expected receipt', async () => {
  const db = memory();
  const port = dexieCatalog(account, {
    ...db.storage,
    async add(row) {
      await db.storage.add(structuredClone(row));
      Object.assign(row, { realmId: account, owner: account });
    },
  });
  const input = await proposal(0);
  await stage(port, input);
  expect((await port.publish(input.proposal, 3)).status).toBe('accepted');
});

test('a one-byte edit at the front reuses all untouched later blocks and round trips', async () => {
  const data = {
    items: Array.from({ length: 15 }, (_, position) =>
      item({ id: crypto.randomUUID(), position, markdown: 'x'.repeat(800000) }),
    ),
    purges: [],
  };
  const prior = await freeze(account, library, 0, data);
  data.items[0].done = true;
  const after = await freeze(account, library, 1, data, prior);
  expect(after.proposal.chunks.slice(1)).toEqual(
    prior.proposal.chunks.slice(1),
  );
  const { assemble } = await import('../../src/lib/catalog/cloud-journal');
  const decoded = await assemble(after.proposal, async (i) =>
    segment(after.bytes, i, after.proposal),
  );
  expect(decoded.data.items).toEqual(data.items);
  const db = memory(),
    port = db.port();
  await stage(port, prior);
  await port.publish(prior.proposal, 12000000);
  let received = 0;
  const next = dexieCatalog(account, {
    ...db.storage,
    present: async (key, size) => db.blocks.get(key)?.length === size,
    read: async (key) => {
      const value = await db.storage.read(key);
      received += value?.length ?? 0;
      return value;
    },
  });
  expect(await next.prepare(after.proposal)).toEqual([0]);
  await next.put(after.proposal, 0, segment(after.bytes, 0, after.proposal));
  await next.publish(after.proposal, 12000000);
  const latest = (await next.head())!;
  const warm = await assemble(latest, (i) =>
    next.get(
      latest,
      i,
      i ? segment(prior.bytes, i, prior.proposal) : undefined,
    ),
  );
  expect(warm.data.items).toEqual(data.items);
  expect(received).toBeLessThanOrEqual(2 * max);
  const preserved = [...db.blocks.entries()].find(([key]) =>
    key.startsWith('p1-' + prior.proposal.id),
  )!;
  db.blocks.delete(preserved[0]);
  const index = latest.chunks.findIndex((hash) => preserved[0].endsWith(hash));
  await expect(
    next.get(latest, index, segment(prior.bytes, index, prior.proposal)),
  ).rejects.toThrow();
  db.blocks.set(...preserved);
  const pulled = await assemble(latest, (i) => db.port().get(latest, i));
  expect(pulled.data.items).toEqual(data.items);
  expect(db.blocks.size).toBe(new Set(latest.chunks).size);
}, 20000);

test('block offsets stay bounded over repeated inserts, appends, and erasures', async () => {
  const seed = await proposal(0);
  let bytes = new Uint8Array(max * 3 + 57).fill(1);
  let p = {
    ...seed.proposal,
    size: bytes.length,
    chunks: Array(4).fill(seed.proposal.chunks[0]),
  };
  for (const [at, drop, add] of [
    [0, 0, 1],
    [max, 1, 0],
    [-1, 0, 1],
    [0, max, 0],
    [max, 2, max + 9],
    [0, 2 * max, 1],
    [0, 0, max],
    [-1, 0, max],
  ]) {
    const offset = at < 0 ? bytes.length : at;
    const changed = new Uint8Array(bytes.length - drop + add);
    changed.set(bytes.subarray(0, offset));
    changed.fill(2, offset, offset + add);
    changed.set(bytes.subarray(offset + drop), offset + add);
    const ends = layout(changed, { bytes, proposal: p });
    p = {
      ...p,
      size: changed.length,
      ends,
      chunks: ends.map(() => p.chunks[0]),
    };
    validateProposal(p, account);
    expect(layout(changed, { bytes: changed, proposal: p })).toEqual(ends);
    bytes = changed;
  }
});
test('reject malformed or fragmented offsets', async () => {
  const p = (await proposal(0)).proposal;
  const size = max + 4,
    chunks = [...p.chunks, ...p.chunks];
  for (const ends of [
    null,
    undefined,
    [size],
    [max, size - 1],
    [max + 1, size],
    [size, size],
    [1, size],
    [max - 0.5, size],
    [max, size, 0],
  ]) {
    expect(() =>
      validateProposal({ ...p, chunks, size, ends }, account),
    ).toThrow();
  }
});

test('an interrupted retirement keeps a retriable receipt and cannot bury an old block', async () => {
  const db = memory();
  const one = await proposal(0),
    two = await proposal(1);
  await stage(db.port(), one);
  await db.port().publish(one.proposal, 3);
  await stage(db.port(), two);
  const failing = dexieCatalog(account, {
    ...db.storage,
    remove: async () => {
      throw Error('offline');
    },
  });
  await expect(failing.publish(two.proposal, 3)).rejects.toThrow('offline');
  expect(db.blocks.size).toBe(2);
  expect((await db.port().publish(two.proposal, 3)).status).toBe('accepted');
  expect(db.blocks.size).toBe(1);
  expect((await db.port().head())?.id).toBe(two.proposal.id);
});
