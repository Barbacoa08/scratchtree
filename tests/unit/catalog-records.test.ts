import { describe, expect, it } from 'vitest';
import type { Item } from '../../src/lib/domain/notes';
import {
  encodeRows,
  changedRows,
  decodeRows,
} from '../../src/lib/catalog/record-layout';
import { ordered } from '../../src/lib/catalog/cloud-local';
import { workload, uuid } from '../performance/catalog/workload';
const library = uuid(992000);
const item = (id: number, markdown: string, position = id): Item => ({
  id: uuid(id),
  markdown,
  parentId: null,
  kind: 'note',
  position,
  color: null,
  done: false,
  createdAt: 4,
  updatedAt: 5,
  deletedAt: null,
  restoreIndex: null,
  restoreParentId: null,
});
describe('Catalog record representation', () => {
  it('sends a bounded change even near the beginning of a 1 MiB note', () => {
    const text = '🌲'.repeat(262144);
    const state = { items: [item(1, text)], purges: [] };
    const first = encodeRows(library, state);
    for (const replacement of [
      text.slice(2),
      'café' + text.slice(4),
      text.slice(0, 2400) + '雪' + text.slice(2402),
    ]) {
      const next = { items: [item(1, replacement)], purges: [] };
      const rows = encodeRows(library, next, first);
      const diff = changedRows(first, rows);
      expect(Buffer.byteLength(JSON.stringify(diff))).toBeLessThan(8000);
      expect(decodeRows(library, rows)).toEqual(next);
    }
  });
  it('moves a 25,000-child tree without writing descendant text or shifted siblings', async () => {
    const items: Item[] = [];
    let index = 0;
    for await (const x of workload(1024, 1800000000000).items) {
      if (index >= 25064) break;
      if (index < 12 || index >= 64) items.push({ ...x, markdown: 'small' });
      index++;
    }
    const before = encodeRows(library, { items, purges: [] });
    const after = ordered({
      items: items.map((x) =>
        x.id === uuid(0)
          ? { ...x, parentId: uuid(2), position: 0 }
          : x.parentId === null
            ? { ...x, position: x.position - 1 }
            : x,
      ),
      purges: [],
    });
    const next = encodeRows(library, after, before);
    const changes = changedRows(before, next);
    expect(changes.put.length).toBeLessThanOrEqual(3);
    expect(changes.remove).toEqual([]);
    expect(decodeRows(library, next)).toEqual(after);
  }, 30000);
  it('keeps sparse placement, groups and purges exact and refuses broken rows', () => {
    const state = {
      items: [item(1, 'hello'), item(3, 'World', 19)],
      groups: [{ id: 'favorites', name: 'Favorites', itemIds: [uuid(3)] }],
      purges: [{ id: uuid(5), purgedAt: 20 }],
      generation: uuid(998),
    };
    const rows = encodeRows(library, state);
    expect(decodeRows(library, rows)).toEqual(state);
    expect(changedRows(rows, encodeRows(library, state, rows))).toEqual({
      put: [],
      remove: [],
    });
    expect(() =>
      decodeRows(
        library,
        new Map([...rows].filter(([k]) => !k.includes('text'))),
      ),
    ).toThrow();
    expect(() => decodeRows(uuid(88), rows)).toThrow();
  });
});

it('handles complete first-page removal, a cleared note, and a subsequent insert', () => {
  const source = 'x'.repeat(1536) + 'y'.repeat(1536) + '🌲';
  let rows = encodeRows(library, { items: [item(1, source)], purges: [] });
  for (const text of [source.slice(1536), '', 'new', '', source, '🌲']) {
    const state = { items: [item(1, text)], purges: [] };
    rows = encodeRows(library, state, rows);
    expect(decodeRows(library, rows)).toEqual(state);
  }
});

it('rejects page cycles, orphan pages, duplicate followers, and invalid fields', () => {
  const state = { items: [item(1, 'A'), item(2, 'B')], purges: [] };
  const rows = encodeRows(library, state);
  const key = 'n2-' + library + '-';
  const bad = (id: string, value: unknown) =>
    expect(() =>
      decodeRows(library, new Map(rows).set(key + id, JSON.stringify(value))),
    ).toThrow();
  bad('text-' + uuid(1) + '-0', [0, 'cycle']);
  bad('text-' + uuid(1) + '-1', [null, 'orphan']);
  bad('text-' + uuid(1) + '-0', ['0', 'string index']);
  const id = 'item-' + uuid(2),
    row = JSON.parse(rows.get(key + id)!);
  bad(id, { ...row, previous: null });
  bad(id, { ...row, meta: { ...row.meta, position: 3 } });
  bad(id, { ...row, meta: { ...row.meta, draft: 'hidden' } });
});

it('preserves exact source through repeated UTF-8 page boundary edits', () => {
  let text = ('α'.repeat(765) + '\r\n🌲\tA').repeat(5);
  let rows = encodeRows(library, { items: [item(1, text)], purges: [] });
  for (let i = 1; i < 95; i++) {
    const chars = Array.from(text);
    chars.splice(
      (i * 367) % chars.length,
      i % 5,
      ...Array.from(['雪', '\r\n', '🌳', '**X**', ''][i % 5]),
    );
    text = chars.join('');
    const next = { items: [item(1, text)], purges: [] };
    rows = encodeRows(library, next, rows);
    expect(decodeRows(library, rows)).toEqual(next);
  }
});

it('keeps the established page boundaries for ASCII and multibyte source', () => {
  const pageKey = 'n2-' + library + '-text-' + uuid(1) + '-';
  for (const [first, second] of [
    ['a'.repeat(1536), 'b'.repeat(768)],
    ['a'.repeat(1152), 'b'.repeat(1151)],
    ['a'.repeat(1150), '🌲' + 'b'.repeat(1149)],
    ['a'.repeat(1535), '🌲' + 'b'.repeat(800)],
    ['a'.repeat(1533) + '\ud800', 'b'.repeat(768)],
  ]) {
    const rows = encodeRows(library, {
      items: [item(1, first + second)],
      purges: [],
    });
    expect(rows.get(pageKey + '0')).toBe(JSON.stringify([1, first]));
    expect(rows.get(pageKey + '1')).toBe(JSON.stringify([null, second]));
    expect(rows.has(pageKey + '2')).toBe(false);
  }
});

it('round-trips saved UTF-16 units, even when later edits complete a pair', () => {
  const state = (text: string) => ({ items: [item(1, text)], purges: [] });
  const prefix = 'x'.repeat(1533) + '\ud800';
  let rows = encodeRows(library, state(prefix));
  for (const text of [
    prefix,
    prefix + '\udc00',
    prefix + '\udc00\ud800',
    '\udc00',
  ]) {
    rows = encodeRows(library, state(text), rows);
    expect(decodeRows(library, rows)).toEqual(state(text));
  }
});

it('does not accumulate tiny interior pages at an insertion boundary', () => {
  let text = 'a'.repeat(1536) + 'b'.repeat(5000);
  const state = () => ({ items: [item(1, text)], purges: [] });
  let rows = encodeRows(library, state());
  for (let i = 0; i < 96; i++) {
    text = text.slice(0, 1536) + String(i % 10) + text.slice(1536);
    const next = encodeRows(library, state(), rows);
    expect(next.size).toBeLessThan(13);
    expect(JSON.stringify(changedRows(rows, next)).length).toBeLessThan(6000);
    rows = next;
  }
  expect(decodeRows(library, rows)).toEqual(state());
});
it('normalizes a sparse imported sibling order without rewriting every sibling', () => {
  const root = { ...item(0, 'Tree', 0), kind: 'tree' as const };
  const target = { ...item(1, 'Destination', 1), kind: 'tree' as const };
  const children = Array.from({ length: 512 }, (_, i) => ({
    ...item(i + 2, 'Note', i * 3),
    parentId: target.id,
  }));
  const before = encodeRows(library, {
    items: [root, target, ...children],
    purges: [],
  });
  const after = ordered({
    items: [
      { ...root, parentId: target.id, position: children.length },
      { ...target, position: 0 },
      ...children.map((x, position) => ({ ...x, position })),
    ],
    purges: [],
  });
  const rows = encodeRows(library, after, before);
  expect(decodeRows(library, rows)).toEqual(after);
  expect(JSON.stringify(changedRows(before, rows)).length).toBeLessThan(2500);
});
