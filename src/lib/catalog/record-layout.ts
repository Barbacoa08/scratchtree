import type { Item } from '../domain/notes';
import { MAX_SOURCE } from '../domain/notes';
import { utf8Bytes } from '../domain/utf8';
import { canonicalJson } from '../sync/intents';
import { validateShared, type SharedCatalog } from './cloud-protocol';
import { check, fields, integer, owner } from './transfer-validation';

// A record describes current state. There is no stream of keystrokes to replay.
export type RecordRows = Map<string, string>;
export interface RecordChanges {
  put: { id: string; data: string }[];
  remove: string[];
}

export function changedRows(
  before: RecordRows,
  after: RecordRows,
): RecordChanges {
  const put: RecordChanges['put'] = [];
  for (const [id, data] of after)
    if (before.get(id) !== data) put.push({ id, data });
  const remove = Array.from(before.keys()).filter((key) => !after.has(key));
  return { put, remove };
}

// Stable page numbers avoid shifting the rest of a long note on insertion.
// Page zero is always first, and each page points to the next one.
const pageBytes = 1536;
// Allow for a four-byte character crossing the midpoint.
const minimum = pageBytes / 2 - 3;
const splitsPair = (s: string, at: number) =>
  s.charCodeAt(at - 1) >= 0xd800 &&
  s.charCodeAt(at - 1) <= 0xdbff &&
  s.charCodeAt(at) >= 0xdc00 &&
  s.charCodeAt(at) <= 0xdfff;
interface Page {
  index: number;
  text: string;
}
function pages(rows: RecordRows, key: string, used?: Set<string>): Page[] {
  const result: Page[] = [];
  const seen = new Set<number>();
  let index: number | null = 0,
    total = 0;
  while (index !== null) {
    check(integer(index) && !seen.has(index) && seen.size < 2048);
    seen.add(index);
    const id = key + index,
      data = rows.get(id);
    check(data !== undefined);
    used?.add(id);
    const page: unknown = JSON.parse(data);
    check(
      Array.isArray(page) && page.length === 2 && typeof page[1] === 'string',
    );
    const [next, text] = page;
    check(next === null || integer(next));
    if (result.length)
      check(!splitsPair(result.at(-1)!.text.slice(-1) + text[0], 1));
    const size = utf8Bytes(text);
    total += size;
    check(
      size <= pageBytes &&
        (next === null || size >= minimum) &&
        total <= MAX_SOURCE &&
        (size > 0 || (index === 0 && next === null)),
    );
    result.push({ index, text });
    index = next;
  }
  return result;
}

function pieces(text: string) {
  let remaining = utf8Bytes(text);
  if (remaining <= pageBytes) return [text];
  const result: string[] = [];
  let start = 0,
    offset = 0,
    length = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    const bytes = code < 128 ? 1 : code < 2048 ? 2 : code <= 65535 ? 3 : 4;
    // Balance the final pair so an inserted character never creates a tiny
    // interior page. All other pages can use their full capacity.
    const limit =
      remaining > pageBytes && remaining < pageBytes * 1.5
        ? Math.ceil(remaining / 2)
        : pageBytes;
    if (length + bytes > limit) {
      remaining -= length;
      result.push(text.slice(start, offset));
      start = offset;
      length = 0;
    }
    offset += char.length;
    length += bytes;
  }
  result.push(text.slice(start));
  return result;
}

function writeSource(
  rows: RecordRows,
  key: string,
  source: string,
  prior?: RecordRows,
) {
  const old = prior?.has(key + 0) ? pages(prior, key) : [];
  let first = 0,
    last = old.length,
    start = 0,
    end = source.length;
  while (first < last && source.startsWith(old[first].text, start))
    start += old[first++].text.length;
  if (
    first &&
    (!old[first - 1].text ||
      splitsPair(source, start) ||
      (start < end &&
        first === last &&
        utf8Bytes(old[first - 1].text) < minimum))
  )
    start -= old[--first].text.length;
  while (
    last > Math.max(first, 1) &&
    end - old[last - 1].text.length >= start &&
    source.endsWith(old[last - 1].text, end)
  )
    end -= old[--last].text.length;
  // Rebalance only the changed span and, if necessary, its neighbor.
  if (
    last < old.length &&
    (splitsPair(source, end) ||
      (!first && end === 0) ||
      (end > start && utf8Bytes(source.slice(start, end)) < minimum))
  )
    end += old[last++].text.length;
  const next = old.slice(0, first);
  let fresh = old.reduce((max, x) => Math.max(max, x.index + 1), 0);
  if (start < end || !first) {
    for (const text of pieces(source.slice(start, end))) {
      const index = first < last ? old[first++].index : fresh++;
      next.push({ index, text });
    }
  }
  next.push(...old.slice(last));
  for (const [i, page] of next.entries())
    rows.set(
      key + page.index,
      JSON.stringify([next[i + 1]?.index ?? null, page.text]),
    );
}

export const recordPrefix = (library: string) => 'n2-' + library + '-';

// A gap from the previous sibling preserves sparse imported ranks. A move
// only changes the moved root and neighbors at the old and new boundaries.
export function encodeRows(
  library: string,
  data: SharedCatalog,
  prior?: RecordRows,
) {
  return encodeSelection(library, data, prior);
}

function encodeSelection(
  library: string,
  data: SharedCatalog,
  prior?: RecordRows,
  sources?: ReadonlySet<string>,
) {
  validateShared(data, library);
  const { items, purges, ...header } = data;
  const rows: RecordRows = new Map();
  const prefix = recordPrefix(library);
  rows.set(prefix + 'header', canonicalJson(header));
  const priorSibling = new Map<string, Item>();
  // Normalizing imported positions removes one optional sparse index per
  // owner instead of rewriting every now-adjacent sibling.
  const gaps = new Map<string, Record<string, number>>();
  for (const item of [...items].sort((a, b) => a.position - b.position)) {
    const { id, position, markdown, ...meta } = item;
    const key = owner(item);
    const previous = priorSibling.get(key);
    const gap = position - (previous?.position ?? -1) - 1;
    if (gap) {
      let sparse = gaps.get(key);
      if (!sparse) gaps.set(key, (sparse = {}));
      sparse[id] = gap;
    }
    rows.set(
      prefix + 'item-' + id,
      canonicalJson({
        meta,
        previous: previous?.id ?? null,
      }),
    );
    priorSibling.set(key, item);
    if (!sources || sources.has(id))
      writeSource(rows, prefix + 'text-' + id + '-', markdown, prior);
  }
  for (const [key, index] of gaps)
    rows.set(prefix + 'gaps-' + key, canonicalJson(index));
  for (const row of purges)
    rows.set(prefix + 'purge-' + row.id, String(row.purgedAt));
  return rows;
}

export function decodeRows(library: string, rows: RecordRows): SharedCatalog {
  const prefix = recordPrefix(library);
  const raw = rows.get(prefix + 'header');
  check(raw !== undefined);
  const header = JSON.parse(raw);
  check(
    fields(
      header,
      ['generation', 'groups'].filter((key) => Object.hasOwn(header, key)),
    ),
  );
  const data: SharedCatalog = { ...header, items: [], purges: [] };
  const used = new Set([prefix + 'header']);
  const followers = new Map<string, Map<string | null, Item>>();
  for (const [key, value] of rows) {
    check(key.startsWith(prefix));
    if (key.startsWith(prefix + 'purge-')) {
      const id = key.slice((prefix + 'purge-').length);
      data.purges.push({ id, purgedAt: JSON.parse(value) });
      used.add(key);
    } else if (key.startsWith(prefix + 'item-')) {
      const id = key.slice((prefix + 'item-').length);
      const row = JSON.parse(value);
      check(fields(row, ['meta', 'previous']));
      check(
        row.meta &&
          typeof row.meta === 'object' &&
          !Array.isArray(row.meta) &&
          !['id', 'markdown', 'position'].some((key) =>
            Object.hasOwn(row.meta, key),
          ),
      );
      const markdown = pages(rows, prefix + 'text-' + id + '-', used)
        .map((p) => p.text)
        .join('');
      const item: Item = { ...row.meta, id, position: 0, markdown };
      const k = owner(item);
      let list = followers.get(k);
      if (!list) followers.set(k, (list = new Map()));
      check(!list.has(row.previous));
      list.set(row.previous, item);
      used.add(key);
    }
  }
  for (const [key, list] of followers) {
    const id = prefix + 'gaps-' + key;
    const sparse = JSON.parse(rows.get(id) ?? '{}');
    check(sparse && typeof sparse === 'object' && !Array.isArray(sparse));
    if (rows.has(id)) used.add(id);
    let previous: string | null = null,
      position = -1;
    while (list.size) {
      const item = list.get(previous);
      check(item);
      list.delete(previous);
      const gap = Object.hasOwn(sparse, item.id) ? sparse[item.id] : 0;
      check(integer(gap));
      delete sparse[item.id];
      item.position = position += 1 + gap;
      data.items.push(item);
      previous = item.id;
    }
    check(!Object.keys(sparse).length);
  }
  check(used.size === rows.size);
  const byId = (a: { id: string }, b: { id: string }) =>
    a.id.toLowerCase() < b.id.toLowerCase()
      ? -1
      : a.id.toLowerCase() > b.id.toLowerCase()
        ? 1
        : 0;
  data.items.sort(byId);
  data.purges.sort(byId);
  validateShared(data, library);
  return data;
}

// Only the exact confirmed baseline can supply the unchanged sources.
// For each changed or deleted note, verify its physical page chain against
// that baseline before reusing page numbers or computing any removals.
export async function recordDelta(
  library: string,
  before: SharedCatalog,
  after: SharedCatalog,
  load: (prefix: string) => Promise<RecordRows>,
): Promise<RecordChanges> {
  const changed = new Set<string>();
  const prior = new Map(before.items.map((x) => [x.id, x.markdown]));
  const next = new Map(after.items.map((x) => [x.id, x.markdown]));
  for (const id of [...prior.keys(), ...next.keys()])
    if (prior.get(id) !== next.get(id)) changed.add(id);
  const old = encodeSelection(library, before, undefined, new Set());
  for (const id of changed) {
    if (!prior.has(id)) continue;
    const key = recordPrefix(library) + 'text-' + id + '-';
    const loaded = await load(key);
    const used = new Set<string>();
    const source = pages(loaded, key, used)
      .map((p) => p.text)
      .join('');
    check(source === prior.get(id) && used.size === loaded.size);
    for (const [k, v] of loaded) old.set(k, v);
  }
  const result = encodeSelection(library, after, old, changed);
  for (const id of changed)
    if (next.has(id)) {
      const key = recordPrefix(library) + 'text-' + id + '-';
      check(
        pages(result, key)
          .map((p) => p.text)
          .join('') === next.get(id),
      );
    }
  return changedRows(old, result);
}
