import { expect, it } from 'vitest';
import {
  preparationId,
  resolutionId,
} from '../../src/lib/catalog/cloud-activation';
import { catalogSlotId } from '../../src/lib/catalog/cloud-head';
import { freeze, segment } from '../../src/lib/catalog/cloud-journal';
import { ordered } from '../../src/lib/catalog/cloud-local';
import {
  CHUNK_BYTES,
  chunkDigest,
  encodeShared,
  validateShared,
  type SharedCatalog,
} from '../../src/lib/catalog/cloud-protocol';
import { base64 } from '../../src/lib/catalog/cloud-rest';
import { reconstruct } from '../../src/lib/catalog/records/receipt';
import { decodeRows, recordPrefix } from '../../src/lib/catalog/record-layout';
import { digest, libraryIdForUser } from '../../src/lib/sync/intents';
import { item } from '../fixtures/items';
import { uuid } from '../performance/catalog/workload';
import {
  archiveBlockJournal,
  migrateBlockJournal,
  preflightBlockJournal,
  type CoordinatedProvider,
  type JournalView,
  type PrivateRecordRow,
} from '../scale-app/records/coordinated/operator';

const issuer = 'https://coordinated-fixture.dexie.cloud';
const account = 'synthetic-coordinated';
const library = uuid(100);
const publication = uuid(101);
const long = '🌲\r\n\t "quote" \u0001'.repeat(13600);
const data: SharedCatalog = {
  generation: uuid(102),
  items: [
    item({ id: uuid(4), markdown: long, parentId: uuid(3), position: 43 }),
    item({ id: uuid(3), kind: 'tree', markdown: '# Tree\r\n', position: 11 }),
    item({
      id: uuid(2),
      markdown: 'Trash',
      position: 6,
      deletedAt: 1900,
      restoreParentId: uuid(3),
      restoreIndex: 5,
    }),
  ],
  purges: [
    { id: uuid(6), purgedAt: 87 },
    { id: uuid(5), purgedAt: 16 },
  ],
  groups: [
    { id: 'favorites', name: 'Favorites', itemIds: [uuid(4), uuid(2)] },
    { id: uuid(7), name: 'Named', itemIds: [uuid(3), uuid(4)] },
  ],
};

const owned = <T extends object>(row: T) => ({ ...row, realmId: account });

async function fixture(shared = data, variable = false) {
  const namespace = await libraryIdForUser(account);
  const blocks = await Promise.all(
    [0, 1].map(async (base) => {
      const source = base ? shared : { items: [], purges: [] };
      const { proposal, bytes } = await freeze(account, library, base, source);
      if (base && variable) {
        proposal.ends = [CHUNK_BYTES / 2, bytes.length];
        proposal.chunks = await Promise.all(
          proposal.ends.map((_, index) =>
            chunkDigest(segment(bytes, index, proposal)),
          ),
        );
      }
      const head = {
        ...proposal,
        revision: base + 1,
        bytes: validateShared(source, library),
      };
      const slot = {
        id: catalogSlotId(namespace, head.revision),
        head,
        sources: head.chunks.map(() => head.id),
      };
      const parts = head.chunks.map((hash, index) =>
        owned({
          id: 'p1-' + head.id + '-' + hash,
          data: base64(segment(bytes, index, head)),
        }),
      );
      return { slot, parts };
    }),
  );
  const preparation = {
    id: preparationId(namespace),
    issuer,
    mode: 'cloud-v1',
    epoch: uuid(103),
    shared: 'a'.repeat(64),
    seed: await digest(blocks[0].slot),
  };
  const original: JournalView = {
    libraries: [
      owned({ id: namespace, epoch: preparation.epoch }),
      owned({
        id: 'note-groups:' + preparation.epoch,
        epoch: preparation.epoch,
        'm_favorites_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa': 1,
      }),
    ],
    slots: [
      owned(preparation),
      owned({ ...preparation, id: resolutionId(namespace) }),
      ...blocks.map(({ slot }) => owned(slot)),
    ],
    parts: blocks.at(-1)!.parts, // Previous revisions may have retired bodies.
  };
  const remote = structuredClone(original);
  const latest = blocks.at(-1)!.slot.head;
  const batches: PrivateRecordRow[][] = [];
  let publications = 0;
  const provider: CoordinatedProvider = {
    issuer,
    async read(requested) {
      expect(requested).toBe(account);
      return structuredClone(remote);
    },
    async stage(requested, rows) {
      expect(requested).toBe(account);
      expect(rows.every((row) => row.realmId === account)).toBe(true);
      expect(
        rows.every(
          (row) =>
            !remote.parts.some((x) => row.id === (x as { id: string }).id),
        ),
      ).toBe(true);
      batches.push(structuredClone([...rows]));
      remote.parts.push(...structuredClone(rows));
    },
    async publish(requested, slot, tip) {
      expect(requested).toBe(account);
      expect(
        !remote.slots.some((x) => slot.id === (x as { id: string }).id),
      ).toBe(true);
      expect(
        !remote.parts.some((x) => tip.id === (x as { id: string }).id),
      ).toBe(true);
      remote.slots.push(structuredClone(slot));
      remote.parts.push(structuredClone(tip));
      publications++;
    },
  };
  return {
    original,
    remote,
    latest,
    provider,
    batches,
    publications: () => publications,
  };
}

it('archives the released block account and appends a verified same-library record publication', async () => {
  const { original, remote, latest, provider, batches } = await fixture();
  const archive = JSON.parse(
    JSON.stringify(await archiveBlockJournal(provider, account)),
  );
  const result = await migrateBlockJournal(provider, archive, publication);

  expect(result.status).toBe('published');
  expect(result.head).toMatchObject({
    account,
    library,
    id: publication,
    revision: 3,
    base: 2,
    bytes: latest.bytes,
  });
  expect(result.head).not.toHaveProperty('ends');
  expect(remote.libraries).toEqual(original.libraries);
  expect(remote.slots.slice(0, -1)).toEqual(original.slots);
  expect(remote.parts.slice(0, original.parts.length)).toEqual(original.parts);
  expect(remote.parts.at(-1)).toEqual(
    owned({
      id: recordPrefix(library) + 'tip',
      publication,
    }),
  );
  expect(batches.length).toBeGreaterThan(0);
  for (const batch of batches) {
    expect(batch.length).toBeLessThanOrEqual(1000);
    expect(
      new TextEncoder().encode(JSON.stringify(batch)).length,
    ).toBeLessThanOrEqual(1024 * 1024);
  }
  const rows = new Map(batches.flat().map(({ id, data }) => [id, data]));
  const shared = decodeRows(library, rows);
  expect(shared).toEqual(ordered(data));
  const receipt = remote.slots.at(-1) as {
    format: number;
    head: Parameters<typeof reconstruct>[0];
  };
  expect(receipt.format).toBe(4);
  expect(await reconstruct(receipt.head, encodeShared(shared))).toEqual(
    result.head,
  );
  expect(remote.parts.length).toBe(original.parts.length + rows.size + 1);
});

it('resumes a partial acknowledged or uncertain upload and a lost final reply without rewriting rows', async () => {
  const { provider, remote, batches, publications } = await fixture();
  const archive = await archiveBlockJournal(provider, account);
  await expect(
    migrateBlockJournal(
      {
        ...provider,
        async stage(scope, rows) {
          await provider.stage(scope, rows.slice(0, 1));
          throw Error('Lost stage reply.');
        },
      },
      archive,
      publication,
    ),
  ).rejects.toThrow('Lost stage reply.');
  expect(publications()).toBe(0);
  const staged = remote.parts.at(-1);

  await expect(
    migrateBlockJournal(
      {
        ...provider,
        async publish(scope, slot, tip) {
          await provider.publish(scope, slot, tip);
          throw Error('Lost publish reply.');
        },
      },
      structuredClone(archive),
      publication,
    ),
  ).rejects.toThrow('Lost publish reply.');
  expect(publications()).toBe(1);
  expect(remote.parts.filter((row) => row === staged)).toHaveLength(1);
  const count = batches.length;
  expect(
    (await migrateBlockJournal(provider, structuredClone(archive), publication))
      .status,
  ).toBe('already-published');
  expect(batches).toHaveLength(count);
  expect(publications()).toBe(1);
  await expect(
    migrateBlockJournal(provider, archive, uuid(104)),
  ).rejects.toThrow();
});

it.each([
  'wrong data',
  'wrong publication',
  'extra row',
  'duplicate row',
  'extra field',
  'mixed pointer',
  'changed old row',
] as const)(
  'stops before activation when fresh verification sees %s',
  async (fault) => {
    const { provider, remote, publications } = await fixture();
    const archive = await archiveBlockJournal(provider, account);
    await expect(
      migrateBlockJournal(
        {
          ...provider,
          async stage(scope, rows) {
            await provider.stage(scope, rows);
            const [row] = rows;
            switch (fault) {
              case 'wrong data':
                Object.assign(remote.parts.at(-1)!, { data: 'null' });
                break;
              case 'wrong publication':
                Object.assign(remote.parts.at(-1)!, { publication: uuid(200) });
                break;
              case 'extra row':
                remote.parts.push({
                  ...row,
                  id: recordPrefix(library) + 'extra',
                });
                break;
              case 'duplicate row':
                remote.parts.push(structuredClone(row));
                break;
              case 'extra field':
                Object.assign(remote.parts.at(-1)!, { extra: undefined });
                break;
              case 'mixed pointer':
                Object.assign(remote.libraries[0]!, { epoch: uuid(200) });
                break;
              case 'changed old row':
                Object.assign(remote.parts[0]!, { owner: account });
                break;
            }
          },
        },
        archive,
        publication,
      ),
    ).rejects.toThrow();
    expect(publications()).toBe(0);
  },
);

it('refuses invalid archive bytes without uploading and a foreign issuer without reading', async () => {
  const { provider, batches } = await fixture();
  const archive = await archiveBlockJournal(provider, account);
  const damaged = structuredClone(archive);
  Object.assign(damaged.parts[0]!, { data: 'bm90IHRoZSBibG9jaw==' });
  await expect(
    migrateBlockJournal(provider, damaged, publication),
  ).rejects.toThrow();
  await expect(
    migrateBlockJournal(
      {
        ...provider,
        issuer: 'https://different-fixture.dexie.cloud',
        async read() {
          throw Error('Read foreign issuer.');
        },
      },
      archive,
      publication,
    ),
  ).rejects.not.toThrow('Read foreign issuer.');
  expect(batches).toHaveLength(0);
});

it('checks the published state from authority and refuses false success from a write reply', async () => {
  const { provider, remote } = await fixture();
  const archive = await archiveBlockJournal(provider, account);
  await expect(
    migrateBlockJournal(
      {
        ...provider,
        async publish(scope, slot, tip) {
          await provider.publish(scope, slot, tip);
          Object.assign(remote.parts.at(-1)!, { publication: uuid(104) });
        },
      },
      archive,
      publication,
    ),
  ).rejects.toThrow();
  await expect(
    migrateBlockJournal(provider, archive, publication),
  ).rejects.toThrow();
});

it('reassembles variable legacy blocks and writes fixed boundaries without reusing the old publication identity', async () => {
  const escaped = '\u0001'.repeat(200_000);
  const shared = {
    ...data,
    items: data.items.map((note) => ({
      ...note,
      markdown: note.deletedAt === null ? escaped : note.markdown,
    })),
  };
  const { latest, provider, batches } = await fixture(shared, true);
  expect(latest.ends).toBeDefined();
  const archive = await archiveBlockJournal(provider, account);
  const { head } = await migrateBlockJournal(provider, archive, publication);
  expect(head.ends).toBeUndefined();
  const bytes = encodeShared(ordered(shared));
  expect(head.chunks).toEqual(
    await Promise.all([
      chunkDigest(bytes.subarray(0, CHUNK_BYTES)),
      chunkDigest(bytes.subarray(CHUNK_BYTES)),
    ]),
  );
  expect(batches.length).toBeGreaterThan(2);
});

it('stops on a later block revision and leaves the authoritative winner in place', async () => {
  const { latest, provider, remote, batches, publications } = await fixture();
  const archive = await archiveBlockJournal(provider, account);
  const competitor = owned({
    id: catalogSlotId(await libraryIdForUser(account), 3),
    head: { ...latest, id: uuid(200), revision: 3, base: 2 },
    sources: latest.chunks.map(() => latest.id),
  });
  remote.slots.push(competitor);
  await expect(
    migrateBlockJournal(provider, archive, publication),
  ).rejects.toThrow();
  expect(batches).toHaveLength(0);
  expect(publications()).toBe(0);
  expect(remote.slots.at(-1)).toEqual(competitor);
});

it('splits a large library by serialized bytes and row count before publication', async () => {
  const shared = {
    items: Array.from({ length: 1200 }, (_, i) =>
      item({
        id: uuid(i + 8000),
        markdown: i === 0 ? '雪'.repeat(349500) : 'x',
        position: i,
      }),
    ),
    purges: [],
  };
  const { provider, batches } = await fixture(shared);
  await migrateBlockJournal(
    provider,
    await archiveBlockJournal(provider, account),
    publication,
  );
  expect(batches.length).toBeGreaterThan(2);
  expect(batches.some((batch) => batch.length === 1000)).toBe(true);
  for (const batch of batches) {
    expect(batch.length).toBeLessThanOrEqual(1000);
    expect(
      new TextEncoder().encode(JSON.stringify(batch)).length,
    ).toBeLessThanOrEqual(1024 * 1024);
  }
});

it('accepts inherited block keys only from the immediate predecessor', async () => {
  const { remote, provider } = await fixture({ items: [], purges: [] });
  const [first, second] = remote.slots.slice(
    -2,
  ) as import('../../src/lib/catalog/cloud-head').Slot[];
  const part = remote.parts[0] as { id: string };
  function pointTo(source: string) {
    second.sources = [source];
    part.id = 'p1-' + source + '-' + second.head.chunks[0];
  }
  pointTo(first.head.id);
  await archiveBlockJournal(provider, account);
  pointTo(uuid(700));
  await expect(archiveBlockJournal(provider, account)).rejects.toThrow();
});

it('preflights the exact transfer offline without modifying the archive or publishing', async () => {
  const { provider, batches, publications } = await fixture();
  const archive = await archiveBlockJournal(provider, account);
  const original = structuredClone(archive);
  const plan = await preflightBlockJournal(archive, publication);
  expect(archive).toEqual(original);
  expect(batches).toHaveLength(0);
  expect(publications()).toBe(0);
  const result = await migrateBlockJournal(provider, archive, publication);
  expect(plan).toEqual({
    head: result.head,
    batches: batches.length,
    largestBatchBytes: Math.max(
      ...batches.map(
        (batch) => new TextEncoder().encode(JSON.stringify(batch)).length,
      ),
    ),
    stagedRows: batches.flat().length,
  });
});
