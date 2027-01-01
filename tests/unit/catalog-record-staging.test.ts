import { describe, expect, it } from 'vitest';
import { freeze, segment } from '../../src/lib/catalog/cloud-journal';
import { ordered } from '../../src/lib/catalog/cloud-local';
import type { SharedCatalog } from '../../src/lib/catalog/cloud-protocol';
import { validateShared } from '../../src/lib/catalog/cloud-protocol';
import { encodeRows } from '../../src/lib/catalog/record-layout';
import { item } from '../fixtures/items';
import { uuid } from '../performance/catalog/workload';
import { StagingAuthority } from '../scale-app/records/staging/authority';
import {
  createStage,
  readBlocks,
  uploadStage,
  validateStage,
  type BlockJournal,
} from '../scale-app/records/staging/transfer';

const account = 'synthetic-staging';
const library = uuid(100);
const candidate = uuid(101);
const data: SharedCatalog = {
  generation: uuid(102),
  items: [
    item({
      id: uuid(3),
      parentId: uuid(2),
      markdown: '\r\n🌲雪\t**quoted** "book"\u0001\ud800\r\n'.repeat(741),
      position: 7,
      done: true,
    }),
    item({
      id: uuid(2),
      kind: 'tree',
      markdown: '# Tree\r\n',
      position: 13,
    }),
    item({
      id: uuid(1),
      markdown: 'Trash',
      position: 4,
      deletedAt: 1900,
      restoreParentId: uuid(2),
      restoreIndex: 5,
    }),
  ],
  purges: [
    { id: uuid(5), purgedAt: 87 },
    { id: uuid(4), purgedAt: 16 },
  ],
  groups: [
    { id: 'favorites', name: 'Favorites', itemIds: [uuid(3), uuid(1)] },
    { id: uuid(7), name: 'Named', itemIds: [uuid(2), uuid(3)] },
  ],
};

async function journal(state = data, base = 12): Promise<BlockJournal> {
  const { proposal, bytes } = await freeze(account, library, base, state);
  const head = {
    ...proposal,
    revision: base + 1,
    bytes: validateShared(state, library),
  };
  return { head, get: async (index) => segment(bytes, index, head).slice() };
}

describe('Isolated record staging', () => {
  it('takes ownership of bytes across archive, upload, and readback', async () => {
    const source = await journal();
    const original = await source.get(0);
    const archive = await StagingAuthority.open(account, {
      head: source.head,
      get: async () => {
        const borrowed = original.slice();
        queueMicrotask(() => queueMicrotask(() => borrowed.fill(0)));
        return borrowed;
      },
    });
    expect(await archive.retainedBlocks().get(0)).toEqual(original);
    const plan = await createStage(account, source, candidate, 4096);
    await archive.upload.begin(plan.manifest);
    const first = Array.from(plan.batches())[0];
    const borrowed = Buffer.from(first);
    await archive.upload.put(candidate, 0, borrowed);
    borrowed.fill(0);
    const returned = await archive.upload.read(candidate, 0);
    expect(returned).toEqual(first);
    returned.fill(0);
    expect(await archive.upload.read(candidate, 0)).toEqual(first);
  });

  it('awaits final progress from a remote provider on upload and resume', async () => {
    const source = await journal();
    const authority = await StagingAuthority.open(account, source);
    const plan = await createStage(account, source, candidate, 4096);
    const provider = {
      ...authority.upload,
      progress: async (target: string) => authority.upload.progress(target),
    };
    expect((await uploadStage(plan, provider)).sent).toBe(
      plan.manifest.chunks.length,
    );
    expect((await uploadStage(plan, provider)).sent).toBe(0);
  });
  it('rejects the active namespace both at planning and admission', async () => {
    const source = await journal();
    const authority = await StagingAuthority.open(account, source);
    const original = authority.active();
    await expect(
      createStage(account, source, original.namespace, 4096),
    ).rejects.toThrow();
    const plan = await createStage(account, source, candidate, 4096);
    plan.manifest.seed.id = original.namespace;
    await expect(uploadStage(plan, authority.upload)).rejects.toThrow();
    expect(authority.active()).toEqual(original);
  });

  it('resumes a lost acknowledgment without duplicating bytes, activates independently, and rolls back the exact archive', async () => {
    const source = await journal();
    const authority = await StagingAuthority.open(account, source);
    const original = authority.active();
    const plan = await createStage(account, source, candidate, 4096);
    expect(plan.manifest.chunks.length).toBeGreaterThan(4);
    await expect(
      uploadStage(plan, {
        ...authority.upload,
        put: async (target, index, body) => {
          await authority.upload.put(target, index, body);
          if (index === 2) throw Error('Lost upload acknowledgment');
        },
      }),
    ).rejects.toThrow('Lost upload acknowledgment');
    expect(await authority.upload.progress(candidate)).toBe(3);
    expect(authority.active()).toEqual(original);

    const recreated = await createStage(account, source, candidate, 4096);
    const result = await uploadStage(recreated, authority.upload);
    expect(result.reused).toBe(3);
    expect(result.sent + result.reused).toBe(plan.manifest.chunks.length);
    const fence = authority.fence(original, candidate);
    await expect(authority.activate(fence)).rejects.toThrow(/verified/);
    const verified = await authority.verify(fence);
    expect(verified.data).toEqual(ordered(data));
    expect(verified.head.revision).toBe(1);
    expect(verified.head.library).toBe(source.head.library);
    const activated = await authority.activate(fence);
    expect(authority.active()).toEqual(activated);
    expect(activated.layout).toBe('records');
    expect((await authority.readRecords()).data).toEqual(ordered(data));
    const pending = await journal(ordered(data), activated.head.revision);
    const outgoing = authority.writeRecords(
      activated,
      pending.head,
      encodeRows(library, ordered(data)),
    );
    const restored = authority.rollback(activated);
    await expect(outgoing).rejects.toThrow(/fenced/);
    expect(restored.layout).toBe('blocks');
    expect(restored.head).toEqual(source.head);
    expect(
      (await readBlocks(account, authority.retainedBlocks())).bytes,
    ).toEqual((await readBlocks(account, source)).bytes);
    await expect(
      authority.writeBlocks(
        original,
        await journal(data, original.head.revision),
      ),
    ).rejects.toThrow();
  });

  it('rejects wrong baselines, stale prefixes, corrupt chunks, and in-flight appends without publishing', async () => {
    const source = await journal();
    const authority = await StagingAuthority.open(account, source);
    const plan = await createStage(account, source, candidate, 4096);
    authority.upload.begin(plan.manifest);
    const blocks = [...plan.batches()];
    await expect(authority.upload.put(candidate, 1, blocks[1])).rejects.toThrow(
      /order/,
    );
    const corrupt = blocks[0].slice();
    corrupt[0] ^= 1;
    await expect(authority.upload.put(candidate, 0, corrupt)).rejects.toThrow(
      /chunk/,
    );
    await authority.upload.put(candidate, 0, blocks[0]);
    await authority.upload.put(candidate, 0, blocks[0]);
    expect(await authority.upload.progress(candidate)).toBe(1);

    await expect(
      uploadStage(plan, {
        ...authority.upload,
        read: async (target, index) => {
          const block = await authority.upload.read(target, index);
          block[0] ^= 1;
          return block;
        },
      }),
    ).rejects.toThrow(/chunk/);
    const fresh = await journal(
      { ...data, items: data.items.slice().reverse() },
      source.head.revision,
    );
    await authority.writeBlocks(authority.active(), fresh);
    expect(() => authority.fence(authority.active(), candidate)).toThrow(
      /baseline/,
    );
    expect(authority.active().head).toEqual(fresh.head);
    await expect(
      createStage(
        account,
        {
          ...source,
          get: async (index) => {
            const block = await source.get(index);
            block[0] ^= 1;
            return block;
          },
        },
        uuid(103),
        4096,
      ),
    ).rejects.toThrow(/block/);
  });

  it('fences both layouts, rejects a concurrent verification after fence release, and refuses rollback after new records', async () => {
    const source = await journal();
    const authority = await StagingAuthority.open(account, source);
    const original = authority.active();
    const pending = await journal(data, original.head.revision);
    const plan = await createStage(account, source, candidate, 4096);
    await uploadStage(plan, authority.upload);
    const readGate = Promise.withResolvers<void>();
    const outgoing = authority.writeBlocks(original, {
      head: pending.head,
      get: async (index) => {
        await readGate.promise;
        return pending.get(index);
      },
    });
    const fence = authority.fence(original, candidate);
    readGate.resolve();
    await expect(outgoing).rejects.toThrow(/fenced/);
    const started = authority.verify(fence);
    const released = authority.release(fence);
    await expect(started).rejects.toThrow(/fence/);
    const replacementFence = authority.fence(released, candidate);
    await expect(authority.writeBlocks(original, pending)).rejects.toThrow();
    await expect(authority.writeBlocks(released, pending)).rejects.toThrow();
    const proof = await authority.verify(replacementFence);
    const changed = ordered({
      ...data,
      items: data.items.map((note) =>
        note.id === uuid(3) ? { ...note, markdown: 'New work' } : note,
      ),
    });
    const next = await journal(changed, proof.head.revision);
    const rows = encodeRows(library, changed);
    await expect(
      authority.writeRecords(released, next.head, rows),
    ).rejects.toThrow();

    const activated = await authority.activate(replacementFence);
    await expect(authority.writeBlocks(released, pending)).rejects.toThrow();
    const proposals = [
      authority.writeRecords(activated, next.head, rows),
      authority.writeRecords(activated, next.head, rows),
    ];
    const outcomes = await Promise.allSettled(proposals);
    const winners = outcomes.filter((result) => result.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    const write = winners[0].value;
    expect(authority.active()).toEqual(write);
    expect((await authority.readRecords()).data).toEqual(changed);
    expect(() => authority.rollback(activated)).toThrow();
    expect(() => authority.rollback(write)).toThrow(/newer/);
    expect(
      (await readBlocks(account, authority.retainedBlocks())).data,
    ).toEqual(data);
  });
});

it('refuses a self-consistent staged receipt for the wrong exact source', async () => {
  const source = await journal();
  const altered = await journal({
    ...data,
    items: data.items.map((note) =>
      note.id === uuid(2) ? { ...note, markdown: '# Gate\r\n' } : note,
    ),
  });
  const authority = await StagingAuthority.open(account, source);
  const plan = await createStage(account, altered, candidate, 4096);
  const original = authority.active();
  await uploadStage(
    { ...plan, manifest: { ...plan.manifest, source: source.head } },
    authority.upload,
  );
  const fence = authority.fence(original, candidate);
  await expect(authority.verify(fence)).rejects.toThrow(/disagrees/);
  await expect(authority.activate(fence)).rejects.toThrow(/verified/);
  expect(authority.release(fence).head).toEqual(original.head);
});

it('reads a record larger than one chunk and supports the variable-block journal', async () => {
  const items = Array.from({ length: 512 }, (_, index) =>
    item({
      id: uuid(200 + index),
      position: 2 * index,
      markdown: '🌲雪\r\n'.repeat(520),
    }),
  );
  const large = { items, purges: [] };
  const base = await freeze(account, library, 0, large);
  const latest = {
    ...large,
    items: [
      { ...items[0], markdown: items[0].markdown + '🌲' },
      ...items.slice(1),
    ],
  };
  const frozen = await freeze(account, library, 1, latest, base);
  const { proposal, bytes } = frozen;
  expect(proposal.ends).toBeDefined();
  const head = {
    ...proposal,
    revision: 2,
    bytes: validateShared(latest, library),
  };
  const source = {
    head,
    get: async (index: number) => segment(bytes, index, head),
  };
  const authority = await StagingAuthority.open(account, source);
  const plan = await createStage(account, source, candidate, 4096);
  await uploadStage(plan, authority.upload);
  const fence = authority.fence(authority.active(), candidate);
  expect((await authority.verify(fence)).data).toEqual(latest);
  await authority.activate(fence);
  expect((await authority.readRecords()).data).toEqual(latest);
});

it('bounds the staging manifest separately from a chunk and binds it to the source account', async () => {
  const source = await journal();
  const { manifest } = await createStage(account, source, candidate, 4096);
  expect(() => validateStage(manifest, 'wrong-account')).toThrow();
  const chunk = manifest.chunks[0];
  expect(() =>
    validateStage(
      { ...manifest, chunks: Array.from({ length: 4000 }, () => chunk) },
      account,
    ),
  ).toThrow(/manifest exceeds/);
});
