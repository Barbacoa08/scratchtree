import { expect, it, vi } from 'vitest';
import { validatePublication } from '../../server/catalog/validate';
import { LIMITS } from '../../src/lib/catalog/database';
import {
  decodeShared,
  encodeShared,
  validateShared,
  type SharedCatalog,
} from '../../src/lib/catalog/cloud-protocol';
import {
  FAVORITES_GROUP_ID,
  FAVORITES_GROUP_NAME,
  MAX_GROUP_NAME_LENGTH,
  MAX_SOURCE,
} from '../../src/lib/domain/notes';
import { item } from '../fixtures/items';

const library = '80000000-0000-4000-8000-000000000000';
const treeId = '00000000-0000-4000-8000-000000000000';
const noteId = '00000000-0000-4000-8000-000000000001';
const purgeId = '00000000-0000-4000-8000-000000000002';
const encoder = new TextEncoder();
const favorites = (itemIds: string[] = []) => ({
  id: FAVORITES_GROUP_ID,
  name: FAVORITES_GROUP_NAME,
  itemIds,
});
const valid: SharedCatalog = {
  groups: [favorites([noteId])],
  items: [
    item({ id: treeId, kind: 'tree', markdown: '"☃️🌱"', position: 14 }),
    item({
      id: noteId,
      parentId: treeId,
      markdown: '\0\n\r\t\\\ud800',
      position: 3,
    }),
  ],
  purges: [{ id: purgeId, purgedAt: Number.MAX_SAFE_INTEGER }],
};
function* split(wire: Uint8Array, size: number) {
  for (let offset = 0; offset < wire.length; offset += size)
    yield wire.subarray(offset, offset + size);
}
function validateText(text: string) {
  return validatePublication(split(encoder.encode(text), 11), library);
}

it('matches the canonical codec across arbitrary byte boundaries and preserves exact facts', () => {
  for (const value of [valid, { items: [], purges: [] }]) {
    const wire = encodeShared(value);
    expect(decodeShared(wire, library)).toEqual(value);
    for (const size of [1, 2, 7, 17, 43, wire.length]) {
      expect(validatePublication(split(wire, size), library)).toEqual({
        bytes: validateShared(value, library),
        items: value.items.map(({ id }) => id),
        purges: value.purges,
      });
    }
  }
});

it('rejects noncanonical placement, spellings, and trailing bytes', () => {
  const wire = new TextDecoder().decode(encodeShared(valid));
  for (const text of [
    ` ${wire}`,
    `\uFEFF${wire}`,
    `${wire}\n`,
    wire.slice(0, -1),
    wire.replace('"kind":"tree"', '"kind":"tree","kind":"tree"'),
    wire.replace('"kind":"tree"', '"kind":"tree" '),
    wire.replace('"position":14', '"position":1.4e1'),
    wire.replace('"position":14', '"position":14.0'),
    wire.replace('\\u0000', '\\u000A'),
    wire.replace('\\u0000', '\\u000g'),
    wire.replace('☃', '\\u2603'),
    '{"purges":[],"items":[]}',
    '{"drafts":[],"items":[],"purges":[]}',
    '{"items":[],"purges":[],"groups":[]}',
    '{"items":[{"x":true},],"purges":[]}',
  ])
    expect(() => validateText(text)).toThrow();
  const invalidUtf8 = Uint8Array.of(0xed, 0xa0, 0x80);
  expect(() =>
    validatePublication(
      [
        encoder.encode('{"items":[{"markdown":"'),
        invalidUtf8,
        encoder.encode('"}],"purges":[]}'),
      ],
      library,
    ),
  ).toThrow();
  expect(() =>
    validatePublication(
      [encodeShared(valid)],
      library.toUpperCase().replace('8', 'A'),
    ),
  ).toThrow();
});

it('applies existing graph and shared-only validation to streamed rows', () => {
  for (const data of [
    { ...valid, groups: [] },
    { ...valid, groups: [favorites([purgeId])] },
    { ...valid, groups: [favorites([noteId, noteId])] },
    { ...valid, items: [item({ id: noteId, parentId: treeId })] },
    { ...valid, items: [item({ id: noteId, parentId: noteId, kind: 'tree' })] },
    { ...valid, items: [item({ id: purgeId })] },
    { ...valid, items: [item({ id: noteId }), item({ id: treeId })] },
    { ...valid, items: [{ ...valid.items[0], draft: 'device data' }] },
    { ...valid, purges: [{ id: purgeId, purgedAt: 0, extra: true }] },
  ]) {
    const wire = encodeShared(data);
    expect(() => decodeShared(wire, library)).toThrow();
    expect(() => validatePublication(split(wire, 11), library)).toThrow();
  }
});

it('accepts a maximally escaped source and group name without changing their byte counts', () => {
  const data: SharedCatalog = {
    items: [item({ id: noteId, markdown: '\0'.repeat(MAX_SOURCE) })],
    purges: [],
    groups: [
      favorites([noteId]),
      {
        id: treeId,
        name: '\0'.repeat(MAX_GROUP_NAME_LENGTH),
        itemIds: [noteId],
      },
    ],
  };
  expect(
    validatePublication(split(encodeShared(data), 16384), library),
  ).toEqual({
    bytes: MAX_SOURCE,
    items: [noteId],
    purges: [],
  });
});

it('rejects nested or overwide untrusted values before any JSON.parse amplification', () => {
  for (const value of [
    '{"items":[[]],"purges":[]}',
    '{"items":[{"markdown":[] }],"purges":[]}',
    '{"items":[{"markdown":{"deep":{"nest":true}}}],"purges":[]}',
    '{"groups":[{"itemIds":[["nested"]]}],"items":[],"purges":[]}',
    '{"groups":[{"itemIds":[{},{}]}],"items":[],"purges":[]}',
    '{"items":[{"position":' + '1'.repeat(1000) + '}],"purges":[]}',
    '{"groups":[{"itemIds":[' +
      '"",'.repeat(LIMITS.items) +
      '""]}],"items":[],"purges":[]}',
  ]) {
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(() => validateText(value)).toThrow();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  }
});

it('rejects an oversized field before consuming the rest of the payload', () => {
  let exhausted = false;
  let closed = false;
  function* hostile() {
    try {
      yield encoder.encode('{"items":[{"markdown":"');
      const controls = encoder.encode('\\u0000'.repeat(16384));
      for (let i = 0; i < 100; i++) yield controls;
      exhausted = true;
      yield encoder.encode('"}],"purges":[]}');
    } finally {
      closed = true;
    }
  }
  expect(() => validatePublication(hostile(), library)).toThrow();
  expect(exhausted).toBe(false);
  expect(closed).toBe(true);
});
