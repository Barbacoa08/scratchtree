import { expect, it } from 'vitest';
import { item } from '../fixtures/items';
import { uuid } from '../performance/catalog/workload';
import {
  changedRows,
  encodeRows,
  recordDelta,
} from '../../src/lib/catalog/record-layout';
import {
  CHUNK_BYTES,
  chunkDigest,
  type Head,
} from '../../src/lib/catalog/cloud-protocol';
import {
  compact,
  validateReceipt,
  reconstruct,
} from '../../src/lib/catalog/records/receipt';
import { exactRows } from '../../src/lib/catalog/records/proof';

const library = uuid(992000);
it('rebuilds a fixed journal from a compact receipt and rejects changes to either chunk', async () => {
  const bytes = new Uint8Array(CHUNK_BYTES + 1);
  const head: Head = {
    id: uuid(101),
    account: 'synthetic',
    base: 4,
    revision: 5,
    library,
    size: bytes.length,
    bytes: 100,
    chunks: [
      await chunkDigest(bytes.subarray(0, CHUNK_BYTES)),
      await chunkDigest(bytes.subarray(CHUNK_BYTES)),
    ],
  };
  const stamp = await compact(head);
  validateReceipt(stamp, head.account, 5);
  expect(await reconstruct(stamp, bytes)).toEqual(head);
  expect(() => validateReceipt(stamp, 'different', 5)).toThrow();
  expect(() => validateReceipt(stamp, head.account, 6)).toThrow();
  expect(() =>
    validateReceipt({ ...stamp, digest: 'short' }, head.account, 5),
  ).toThrow();
  expect(() =>
    validateReceipt({ ...stamp, chunks: [] }, head.account, 5),
  ).toThrow();
  await expect(
    compact({ ...head, ends: [CHUNK_BYTES, bytes.length] }),
  ).rejects.toThrow();
  for (const offset of [0, CHUNK_BYTES]) {
    const invalid = bytes.slice();
    invalid[offset]++;
    await expect(reconstruct(stamp, invalid)).rejects.toThrow();
  }
});
it('requires every changed row and the tip in the private, exact readback', () => {
  const expected = [
    { id: 'tip', publication: 'one' },
    { id: 'row', data: 'note', publication: 'one' },
  ];
  const [tip, row] = expected.map((x) => ({ ...x, realmId: 'user' }));
  exactRows([row, tip], expected, 'user');
  for (const invalid of [
    [row],
    [tip, tip],
    [tip, row, row],
    [{ ...tip, publication: 'two' }, row],
    [tip, { ...row, data: 'other' }],
    [tip, { ...row, realmId: 'other' }],
    [tip, { ...row, owner: 'other' }],
  ])
    expect(() => exactRows(invalid, expected, 'user')).toThrow();
});
it('loads text only for changed and removed notes and matches a full comparison', async () => {
  const note = (position: number, markdown: string) =>
    item({ id: uuid(1 + position), position, markdown });
  const a = note(0, '雪'.repeat(12000)),
    b = note(1, 'b'.repeat(1048576)),
    c = note(2, 'remove');
  const before = { items: [a, b, c], purges: [] };
  const after = {
    items: [
      {
        ...a,
        markdown: a.markdown.slice(0, 6000) + 'x' + a.markdown.slice(6000),
      },
      { ...b, done: true },
      note(3, 'new'),
    ],
    purges: [{ id: c.id, purgedAt: 77 }],
  };
  const old = encodeRows(library, before);
  const read = async (prefix: string) =>
    new Map([...old].filter(([k]) => k.startsWith(prefix)));
  const loads: string[] = [];
  const result = await recordDelta(library, before, after, async (key) => {
    loads.push(key);
    return read(key);
  });
  expect(loads).toHaveLength(2);
  expect(loads.some((k) => k.includes(b.id))).toBe(false);
  const full = changedRows(old, encodeRows(library, after, old));
  expect(new Map(result.put.map((r) => [r.id, r.data]))).toEqual(
    new Map(full.put.map((r) => [r.id, r.data])),
  );
  expect(result.remove.sort()).toEqual(full.remove.sort());
  await expect(
    recordDelta(
      library,
      before,
      after,
      async (prefix) => new Map([[prefix + '0', '[null,"other"]']]),
    ),
  ).rejects.toThrow();
});
