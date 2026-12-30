import { expect, it } from 'vitest';
import { item } from '../fixtures/items';
import {
  chunkDigest,
  validateProposal,
  validateHead,
  encodeShared,
  decodeShared,
  validateShared,
  CHUNK_BYTES,
} from '../../src/lib/catalog/cloud-protocol';

const account = 'synthetic';
const library = crypto.randomUUID();
const note = item({ id: crypto.randomUUID(), markdown: '🌲雪', deletedAt: 2 });
const data = { items: [note], purges: [] };

it('uses a strict account-bound manifest with exact chunk coverage', async () => {
  const bytes = encodeShared(data);
  const proposal = {
    account,
    library,
    id: crypto.randomUUID(),
    base: 0,
    size: bytes.length,
    chunks: [await chunkDigest(bytes)],
  };
  validateProposal(proposal, account);
  const head = { ...proposal, revision: 1, bytes: 7 };
  validateHead(head, account);
  expect(() => validateProposal(head, account)).toThrow();
  expect(() => validateProposal(proposal, 'another')).toThrow();
  for (const patch of [
    { base: -1 },
    { size: CHUNK_BYTES + 1 },
    { chunks: ['wrong'] },
    { id: 'unknown' },
    { revision: 2 },
    { bytes: -1 },
    { library: 'invalid' },
  ])
    expect(() => validateHead({ ...head, ...patch }, account)).toThrow();
});

it('counts only saved UTF-8 source and refuses device data and noncanonical bytes', () => {
  expect(validateShared(data, library)).toBe(7);
  const bytes = encodeShared(data);
  expect(decodeShared(bytes, library)).toEqual(data);
  for (const v of [
    { ...data, drafts: [] },
    { ...data, items: [{ ...note, privateDraft: 'x' }] },
    { ...data, purges: [{ id: note.id, purgedAt: 0 }] },
    { ...data, items: [{ ...note, parentId: crypto.randomUUID() }] },
  ])
    expect(() => validateShared(v, library)).toThrow();
  expect(() =>
    decodeShared(new Uint8Array([239, 187, 191, ...bytes]), library),
  ).toThrow();
  expect(() => decodeShared(new Uint8Array([...bytes, 32]), library)).toThrow();
});

it('pins the v1 byte encoding of saved text, sparse order, and a timed purge', () => {
  const wire =
    '{"items":[{"color":null,"createdAt":0,"deletedAt":null,"done":false,"id":"00000000-0000-4000-8000-000000000001","kind":"note","markdown":"雪\\n","parentId":null,"position":9,"restoreIndex":null,"restoreParentId":null,"updatedAt":0}],"purges":[{"id":"00000000-0000-4000-8000-000000000002","purgedAt":10}]}';
  const bytes = new TextEncoder().encode(wire);
  const data = decodeShared(bytes, library);
  expect(validateShared(data, library)).toBe(4);
  expect(encodeShared(data)).toEqual(bytes);
});
