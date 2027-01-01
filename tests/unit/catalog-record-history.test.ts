import { expect, it, vi } from 'vitest';
import { digest, libraryIdForUser } from '../../src/lib/sync/intents';
import { catalogSlotId } from '../../src/lib/catalog/cloud-head';
import { compact } from '../../src/lib/catalog/records/receipt';
import { uuid } from '../performance/catalog/workload';
import { recordHistory } from '../../src/lib/catalog/records/history';

const account = 'test-subject',
  issuer = 'https://synthetic.invalid';
async function fixture() {
  const ns = await libraryIdForUser(account);
  const head = {
    account,
    id: uuid(1),
    library: uuid(2),
    revision: 1,
    base: 0,
    size: 3,
    bytes: 0,
    chunks: ['f'.repeat(64)],
  };
  const block = { id: catalogSlotId(ns, 1), head, sources: [head.id] };
  const prep = {
    id: 'b1-' + ns,
    mode: 'cloud-v1',
    issuer,
    epoch: 'retained',
    shared: 'a'.repeat(64),
    seed: await digest(block),
  };
  const release = { ...prep, id: 'r1-' + ns };
  const pointer = { id: ns, epoch: prep.epoch };
  const record = {
    id: catalogSlotId(ns, 2),
    format: 4,
    head: await compact({ ...head, id: uuid(3), revision: 2, base: 1 }),
  };
  const owned = (row: object) => ({ ...row, realmId: account });
  const read = (libraries: object[], slots: object[]) =>
    recordHistory(issuer, account, libraries.map(owned), slots.map(owned));
  return { prep, release, pointer, record, block, read, ns };
}
it('recognizes a released cloud-only block prefix and a contiguous record suffix', async () => {
  const { prep, release, pointer, record, block, read } = await fixture();
  for (const [lib, controls] of [
    [[], []],
    [[pointer], [prep, release]],
  ]) {
    expect(await read(lib, [record, ...controls, block])).toEqual({
      blocks: [block],
      records: [record],
    });
  }
  expect(await read([], [])).toEqual({ blocks: [], records: [] });
});
it('keeps frozen groups separate from the released pointer and record history', async () => {
  const { prep, release, pointer, record, block, read } = await fixture();
  const controls = [release, prep, block];
  const group = {
    id: 'note-groups:' + pointer.epoch,
    epoch: pointer.epoch,
    ['m_favorites_' + uuid(9)]: 0,
  };
  expect(await read([group, pointer], controls)).toEqual({
    blocks: [block],
    records: [],
  });
  expect(await read([pointer, group], [...controls, record])).toEqual({
    blocks: [block],
    records: [record],
  });
  for (const rows of [
    [group],
    [
      { ...pointer, epoch: 'other' },
      { ...group, id: 'note-groups:other', epoch: 'other' },
    ],
    [pointer, group, group],
    [pointer, { ...group, id: 'note-groups:other', epoch: 'other' }],
    [pointer, { ...group, epoch: 'other' }],
    [pointer, { ...group, owner: 'other' }],
    [pointer, { ...group, extra: 1 }],
    [pointer, { ...group, ['m_favorites_' + uuid(9)]: -1 }],
    [pointer, { id: uuid(7), epoch: pointer.epoch }],
    [pointer, group, { id: uuid(7), epoch: pointer.epoch }],
  ])
    await expect(read(rows, controls)).rejects.toThrow();
  await expect(read([group], [])).rejects.toThrow();
});

it('refuses ambiguous histories, foreign rows, and unreleased pointers', async () => {
  const { prep, release, pointer, record, block, read, ns } = await fixture();
  for (const rows of [
    [block],
    [prep, block],
    [prep, release, record],
    [prep, release, block, { ...record, owner: 'other' }],
    [
      prep,
      release,
      block,
      { ...record, head: { ...record.head, library: uuid(5) } },
    ],
    [
      prep,
      release,
      block,
      record,
      {
        ...block,
        id: catalogSlotId(ns, 3),
        head: { ...block.head, base: 2, revision: 3 },
      },
    ],
    [prep, release, block, block],
    [prep, release, { ...block, head: { ...block.head, size: 4 } }],
    [prep, release, block, { id: 'a1-' + ns }],
  ])
    await expect(read([pointer], rows)).rejects.toThrow();
  await expect(read([], [prep, release, block])).rejects.toThrow();
  await expect(
    read([{ ...pointer, epoch: 'different' }], [prep, release, block]),
  ).rejects.toThrow();
});

it('rejects repeated publication IDs across the handoff and later revisions', async () => {
  const { record, block, ns, read } = await fixture();
  await expect(
    read(
      [],
      [block, { ...record, head: { ...record.head, id: block.head.id } }],
    ),
  ).rejects.toThrow();
  await expect(
    read(
      [],
      [
        block,
        record,
        {
          ...record,
          id: catalogSlotId(ns, 3),
          head: { ...record.head, base: 2, revision: 3 },
        },
      ],
    ),
  ).rejects.toThrow();
});

it('requires a missing successor on reopen and rejects a later block slot', async () => {
  const { hasSuccessor } = await import('../../src/lib/catalog/records/port');
  const { block, ns, record } = await fixture();
  const head = { ...block.head, base: 1, revision: 2, id: record.head.id };
  const scope = {
    account,
    issuer: new URL(issuer),
    signal: new AbortController().signal,
    credential: { token: 'fixture', expiresAt: Date.now() + 60000 },
    check() {},
  };
  const id = catalogSlotId(ns, 3);
  const next = {
    id,
    realmId: account,
    head: { ...block.head, base: 2, revision: 3 },
  };
  const response = (body: unknown, status = 200) => {
    vi.stubGlobal('fetch', async (url: string) => {
      expect(url).toBe(issuer + '/my/catalogSlots/' + id);
      return Object.defineProperty(Response.json(body, { status }), 'url', {
        value: url,
      });
    });
  };
  try {
    response({}, 404);
    expect(await hasSuccessor(scope, head)).toBe(false);
    response({}, 403);
    await expect(hasSuccessor(scope, head)).rejects.toThrow();
    response({ ...next, sources: block.sources });
    await expect(hasSuccessor(scope, head)).rejects.toThrow();
    response({ ...next, format: 4, head: await compact(next.head) });
    expect(await hasSuccessor(scope, head)).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});
