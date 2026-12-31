import Dexie from 'dexie';
import { visitIndexHeaders } from './index-headers';
import type {
  MoveDestination,
  MoveDestinations,
} from '../move-search/destinations';
import {
  advanceIndex,
  exactKey,
  indexHeader,
  indexManifest,
  sameCatalogEpoch,
  type CatalogDatabase,
  type Header,
  type Manifest,
  type Receipt,
  type SnapshotHeader,
} from './database';

const root = 'live';
// Keep background reads short enough for interactive writes in WKWebView.
const pageSize = 192;
const receiptPage = 32;
const receiptLimit = 2_000;
type Entry = Readonly<Header>;

async function activeManifest(
  db: CatalogDatabase,
  bound: SnapshotHeader,
): Promise<Manifest> {
  return indexManifest(await db.manifest.get('active'), bound);
}

// IDB yields after each page. Separate tasks also keep long in-memory graph
// walks cooperative on browsers that lack scheduler.yield().
class WorkSlice {
  #visited = 0;
  #started = performance.now();
  constructor(private readonly check: () => void) {}
  pause(): Promise<void> | undefined {
    if (++this.#visited % 512 !== 0 || performance.now() - this.#started < 6)
      return;
    return new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
      this.check();
      this.#started = performance.now();
    });
  }
}

function metadata(header: Header, epoch: string): Entry {
  if (header.epoch !== epoch || header.key !== exactKey(header.id)) {
    throw Error('Invalid Move catalog header.');
  }
  // Share the immutable header with structural reads. Reuse the common
  // strings instead of retaining two extra UUID strings on every row.
  const key = header.key === header.id ? header.id : header.key;
  return Object.freeze({ ...header, epoch, key });
}

function lowerBound(
  length: number,
  before: (index: number) => boolean,
): number {
  let start = 0;
  let end = length;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (before(middle)) start = middle + 1;
    else end = middle;
  }
  return start;
}

interface Catalog {
  cursor: SnapshotHeader;
  entries: Map<string, Entry>;
  children: Map<string, Set<string>>;
  live: string[];
  positions: Map<string, number>;
  hidden: Set<number>;
  trash: Set<string>;
}

function childrenOf(catalog: Catalog, parent: string): Set<string> {
  let children = catalog.children.get(parent);
  if (!children) {
    children = new Set();
    catalog.children.set(parent, children);
  }
  return children;
}

function* descendants(catalog: Catalog, id: string): IterableIterator<string> {
  const pending = [id];
  while (pending.length) {
    const next = pending.pop()!;
    yield next;
    for (const child of catalog.children.get(next) ?? []) pending.push(child);
  }
}

function isLive(catalog: Catalog, id: string): boolean {
  const position = catalog.positions.get(id);
  return position !== undefined && !catalog.hidden.has(position);
}

function setScope(catalog: Catalog, id: string, live: boolean): void {
  if (live) catalog.trash.delete(id);
  else catalog.trash.add(id);
  const position = catalog.positions.get(id);
  if (position === undefined) {
    if (live) {
      catalog.positions.set(id, catalog.live.length);
      catalog.live.push(id);
    }
  } else if (live) catalog.hidden.delete(position);
  else catalog.hidden.add(position);
}

function checkParent(entries: Map<string, Entry>, parentId: string): Entry {
  const parent = entries.get(parentId);
  if (parent?.kind !== 'tree') throw Error('Invalid Move catalog parent.');
  return parent;
}

async function initialize(
  entries: Map<string, Entry>,
  cursor: SnapshotHeader,
  slice: WorkSlice,
): Promise<Catalog> {
  const catalog: Catalog = {
    cursor,
    entries,
    children: new Map(),
    live: [root],
    positions: new Map([[root, 0]]),
    hidden: new Set(),
    trash: new Set(),
  };
  const pending: Array<{ entry: Entry; live: boolean }> = [];
  for (const entry of entries.values()) {
    if (entry.parentId === null)
      pending.push({ entry, live: entry.deletedAt === null });
    else {
      checkParent(entries, entry.parentId);
      childrenOf(catalog, entry.parentId).add(entry.id);
    }
    const pause = slice.pause();
    if (pause) await pause;
  }
  const live = new Set<string>();
  let reached = 0;
  while (pending.length) {
    const next = pending.pop()!;
    reached++;
    if (next.live) live.add(next.entry.id);
    for (const id of catalog.children.get(next.entry.id) ?? []) {
      const entry = entries.get(id)!;
      pending.push({ entry, live: next.live && entry.deletedAt === null });
      const pause = slice.pause();
      if (pause) await pause;
    }
    const pause = slice.pause();
    if (pause) await pause;
  }
  if (reached !== entries.size)
    throw Error('Move catalog hierarchy contains a cycle.');
  // Keep the exact header order regardless of the hierarchy traversal order.
  for (const id of entries.keys()) {
    setScope(catalog, id, live.has(id));
    const pause = slice.pause();
    if (pause) await pause;
  }
  return catalog;
}

async function reconcile(
  catalog: Catalog,
  changed: Iterable<Entry>,
  slice: WorkSlice,
): Promise<void> {
  const roots: Entry[] = [];
  for (const entry of changed) {
    const previous = catalog.entries.get(entry.id);
    if (
      !previous ||
      previous.parentId !== entry.parentId ||
      previous.deletedAt !== entry.deletedAt
    )
      roots.push(entry);
    if (previous?.parentId !== entry.parentId) {
      if (previous?.parentId != null)
        catalog.children.get(previous.parentId)?.delete(entry.id);
      if (entry.parentId !== null)
        childrenOf(catalog, entry.parentId).add(entry.id);
    }
    catalog.entries.set(entry.id, entry);
    const pause = slice.pause();
    if (pause) await pause;
  }
  for (const entry of roots) {
    let live = entry.deletedAt === null;
    let parent = entry.parentId;
    let visited = 0;
    while (parent !== null) {
      if (++visited > catalog.entries.size)
        throw Error('Move catalog hierarchy contains a cycle.');
      const ancestor = checkParent(catalog.entries, parent);
      live &&= ancestor.deletedAt === null;
      parent = ancestor.parentId;
      const pause = slice.pause();
      if (pause) await pause;
    }
    if (isLive(catalog, entry.id) === live) {
      setScope(catalog, entry.id, live);
      continue;
    }
    const pending = [{ entry, live }];
    while (pending.length) {
      const next = pending.pop()!;
      setScope(catalog, next.entry.id, next.live);
      for (const id of catalog.children.get(next.entry.id) ?? []) {
        const child = catalog.entries.get(id)!;
        pending.push({
          entry: child,
          live: next.live && child.deletedAt === null,
        });
        const pause = slice.pause();
        if (pause) await pause;
      }
      const pause = slice.pause();
      if (pause) await pause;
    }
  }
}

async function readTouched(
  db: CatalogDatabase,
  epoch: string,
  receipts: readonly Receipt[],
): Promise<Entry[]> {
  const entries: Entry[] = [];
  await visitIndexHeaders(db, epoch, receipts, (header) => {
    entries.push(metadata(header, epoch));
  });
  return entries;
}

async function catchUp(
  db: CatalogDatabase,
  cursor: SnapshotHeader,
  start: number,
  accept: (entry: Entry) => void,
  check: () => void,
): Promise<SnapshotHeader> {
  while (true) {
    const { epoch, sequence } = cursor;
    const page = await db.transaction(
      'r',
      db.manifest,
      db.headers,
      db.receipts,
      async () => {
        const active = await activeManifest(db, cursor);
        if (active.sequence - start > receiptLimit)
          throw Error('Too many changes during Move catalog build.');
        if (active.sequence === sequence)
          return { done: true, next: indexHeader(active) } as const;
        const until = Math.min(active.sequence, sequence + receiptPage);
        const receipts = await db.receipts
          .where('[epoch+sequence]')
          .between([epoch, sequence], [epoch, until], false, true)
          .toArray();
        if (receipts.length !== until - sequence)
          throw Error('Move catalog receipts have a gap.');
        const next = receipts.reduce(advanceIndex, cursor);
        indexManifest(active, next);
        return {
          done: false,
          next,
          rows: await readTouched(db, epoch, receipts),
        } as const;
      },
    );
    check();
    if (page.done) return page.next;
    // A touched row can already reflect a later receipt. Publish only after
    // catching up through the verified content sequence.
    for (const entry of page.rows) accept(entry);
    cursor = page.next;
  }
}

/** Metadata-only destinations and their exact, verified catalog binding. */
export class CatalogMove {
  #building = 0;
  #catalog?: Catalog;
  #updating?: Catalog;
  #captures = new WeakMap<
    MoveDestinations,
    {
      catalog: Catalog;
      cursor: SnapshotHeader;
      excluded: ReadonlySet<string>;
    }
  >();

  constructor(private readonly db: CatalogDatabase) {}

  // The caller has already pinned this manifest in a database transaction.
  // A stale or rebuilding index must never supply structural evidence. Copy
  // membership synchronously so later index updates cannot change the view.
  structureHeaders(db: CatalogDatabase, bound: SnapshotHeader) {
    const current = this.#catalog;
    if (
      db !== this.db ||
      !current ||
      this.#updating === current ||
      !sameCatalogEpoch(current.cursor, bound) ||
      current.cursor.sequence !== bound.sequence ||
      current.cursor.revision > bound.revision
    )
      return;
    return new Map(current.entries);
  }

  async build(bound: SnapshotHeader): Promise<number> {
    const build = ++this.#building;
    this.#catalog = undefined;
    const check = () => {
      if (build !== this.#building)
        throw Error('Move catalog build was superseded.');
    };
    const slice = new WorkSlice(check);
    const first = await activeManifest(this.db, bound);
    const start = bound.sequence;
    if (first.sequence - start > receiptLimit)
      throw Error('Too many changes during Move catalog build.');
    const entries = new Map<string, Entry>();
    let after = '';
    while (true) {
      const page = await this.db.transaction(
        'r',
        this.db.manifest,
        this.db.headers,
        async () => {
          await activeManifest(this.db, bound);
          return this.db.headers
            .where('[epoch+key]')
            .between(
              [bound.epoch, after],
              [bound.epoch, Dexie.maxKey],
              false,
              true,
            )
            .limit(pageSize)
            .toArray();
        },
      );
      check();
      if (!page.length) break;
      for (const header of page)
        entries.set(header.id, metadata(header, bound.epoch));
      after = page[page.length - 1].key;
      const pause = slice.pause();
      if (pause) await pause;
    }
    const cursor = await catchUp(
      this.db,
      bound,
      start,
      (entry) => entries.set(entry.id, entry),
      check,
    );
    const catalog = await initialize(entries, cursor, slice);
    while (true) {
      const changed = new Map<string, Entry>();
      catalog.cursor = await catchUp(
        this.db,
        catalog.cursor,
        start,
        (entry) => changed.set(entry.id, entry),
        check,
      );
      if (changed.size) await reconcile(catalog, changed.values(), slice);
      const verified = await activeManifest(this.db, catalog.cursor);
      check();
      if (verified.sequence !== catalog.cursor.sequence) continue;
      if (verified.items !== entries.size)
        throw Error('Move catalog count did not match the manifest.');
      catalog.cursor = indexHeader(verified);
      this.#catalog = catalog;
      return verified.revision;
    }
  }

  async update(receipt: Receipt): Promise<void> {
    const catalog = this.#catalog;
    if (!catalog || this.#updating === catalog)
      throw Error('Move catalog is unavailable.');
    const cursor = catalog.cursor;
    const exact = await this.db.transaction(
      'r',
      this.db.manifest,
      this.db.headers,
      this.db.receipts,
      async () => {
        const active = await activeManifest(this.db, cursor);
        const stored = await this.db.receipts.get([cursor.epoch, receipt.id]);
        if (
          !stored ||
          stored.id !== receipt.id ||
          stored.epoch !== receipt.epoch ||
          stored.sequence !== receipt.sequence ||
          stored.sequence !== active.sequence ||
          stored.result.epoch !== receipt.result.epoch ||
          stored.result.revision !== receipt.result.revision ||
          stored.command.id !== receipt.command.id ||
          stored.command.bound.sequence !== receipt.command.bound.sequence ||
          stored.command.bound.revision !== receipt.command.bound.revision ||
          !sameCatalogEpoch(stored.command.bound, receipt.command.bound)
        ) {
          throw Error('Move catalog receipt is stale or out of order.');
        }
        const next = advanceIndex(cursor, stored);
        indexManifest(active, next);
        return {
          next: indexHeader(active),
          changed: await readTouched(this.db, cursor.epoch, [stored]),
        };
      },
    );
    const check = () => {
      if (this.#catalog !== catalog || catalog.cursor !== cursor)
        throw Error('Move catalog changed before update.');
    };
    check();
    if (this.#updating === catalog) throw Error('Move catalog is unavailable.');
    this.#updating = catalog;
    try {
      await reconcile(catalog, exact.changed, new WorkSlice(check));
      check();
      catalog.cursor = exact.next;
    } catch (error) {
      if (this.#catalog === catalog) this.#catalog = undefined;
      throw error;
    } finally {
      if (this.#updating === catalog) this.#updating = undefined;
    }
  }

  async catchUp(expected: SnapshotHeader): Promise<SnapshotHeader> {
    const catalog = this.#catalog;
    if (!catalog || this.#updating === catalog)
      throw Error('Move catalog is unavailable.');
    const initial = catalog.cursor;
    if (!sameCatalogEpoch(initial, expected))
      throw Error('Move catalog catch-up changed its binding.');
    const check = () => {
      if (this.#catalog !== catalog || catalog.cursor !== initial)
        throw Error('Move catalog changed during catch-up.');
    };
    this.#updating = catalog;
    try {
      await activeManifest(this.db, expected);
      const changed = new Map<string, Entry>();
      const cursor = await catchUp(
        this.db,
        initial,
        initial.sequence,
        (entry) => changed.set(entry.id, entry),
        check,
      );
      await reconcile(catalog, changed.values(), new WorkSlice(check));
      const verified = await activeManifest(this.db, cursor);
      check();
      if (
        verified.sequence === cursor.sequence &&
        verified.items !== catalog.entries.size
      )
        throw Error('Move catalog count did not match the manifest.');
      catalog.cursor = cursor;
      return cursor;
    } catch (error) {
      if (this.#catalog === catalog) this.#catalog = undefined;
      throw error;
    } finally {
      if (this.#updating === catalog) this.#updating = undefined;
    }
  }

  // The reduced timing screen asks for a single live source. The editor
  // supplies the complete selection and allows moves between both scopes.
  capture(
    selection: string | readonly string[],
    revision?: number,
  ): MoveDestinations {
    const allScopes = typeof selection !== 'string';
    const ids = typeof selection === 'string' ? [selection] : [...selection];
    const catalog = this.#catalog;
    const source = catalog?.entries.get(ids[0]);
    if (
      !catalog ||
      this.#updating === catalog ||
      !source ||
      (!allScopes && !isLive(catalog, source.id))
    )
      throw Error('Move requires an exact live source.');
    if (revision !== undefined && catalog.cursor.sequence !== revision)
      throw Error('Move destinations belong to a different revision.');
    const { live, positions, entries, trash } = catalog;
    if (
      new Set(ids).size !== ids.length ||
      ids.some(
        (id) =>
          entries.get(id)?.parentId !== source.parentId ||
          trash.has(id) !== trash.has(source.id),
      )
    )
      throw Error('Select unique sibling notes from the same location.');
    // Retain stable live positions for existing pages. A moved entry may also
    // have a hidden live slot. Only its current scope can be selected.
    const deleted = allScopes ? ['trash', ...trash] : [];
    const offset = live.length;
    const upper = offset + deleted.length;
    const trashPositions = new Map(deleted.map((key, i) => [key, offset + i]));
    const positionOf = (key: string) =>
      trashPositions.get(key) ?? positions.get(key);
    const excluded = new Set(catalog.hidden);
    const omitted = new Set<string>(allScopes ? [] : ['trash', ...trash]);
    function omit(key: string) {
      omitted.add(key);
      const position = positionOf(key);
      if (position !== undefined) excluded.add(position);
    }
    for (const id of ids) for (const key of descendants(catalog, id)) omit(key);
    if (!allScopes) omit(source.parentId ?? root);
    const ordered = [...excluded].sort((a, b) => a - b);
    function eligible(key: string): number | undefined {
      const position = positionOf(key);
      if (position !== undefined && position < upper && !excluded.has(position))
        return position;
    }
    function row(position: number): MoveDestination {
      const key =
        position < offset ? live[position] : deleted[position - offset];
      const scope = position < offset ? 'live' : 'trash';
      const label = scope === 'live' ? 'Root' : 'Trash';
      if (key === scope)
        return { key, label, path: '', location: { scope, itemId: null } };
      const entry = entries.get(key);
      if (!entry) throw Error('Missing captured Move destination.');
      const parents: string[] = [];
      let parent = entry.parentId;
      while (parent !== null && parents.length < 2) {
        const node = entries.get(parent);
        if (!node) throw Error('Missing Move destination parent.');
        parents.unshift(node.title);
        parent = node.parentId;
      }
      const path = [label, ...(parent === null ? [] : ['…']), ...parents].join(
        ' / ',
      );
      return {
        key,
        label: entry.title,
        path,
        location: { scope, itemId: key },
      };
    }
    const captured: MoveDestinations = {
      length: upper - excluded.size,
      at: (index) =>
        row(index + lowerBound(ordered.length, (i) => ordered[i] - i <= index)),
      indexOf(key) {
        const position = eligible(key);
        return position === undefined
          ? -1
          : position - lowerBound(ordered.length, (i) => ordered[i] < position);
      },
      get(key) {
        const position = eligible(key);
        return position === undefined ? undefined : row(position);
      },
      matching(keys) {
        const matches: number[] = [];
        const ranks = new Map<string, number>();
        for (const key of keys) {
          const position = eligible(key);
          if (position === undefined || ranks.has(key)) continue;
          ranks.set(key, matches.length);
          matches.push(position);
        }
        return {
          length: matches.length,
          at: (index) => row(matches[index]),
          indexOf: (key) => ranks.get(key) ?? -1,
        };
      },
    };
    this.#captures.set(captured, {
      catalog,
      cursor: catalog.cursor,
      excluded: omitted,
    });
    return captured;
  }

  searchBinding(captured: MoveDestinations) {
    const snapshot = this.#captures.get(captured);
    if (
      !snapshot ||
      this.#catalog !== snapshot.catalog ||
      this.#updating === snapshot.catalog ||
      snapshot.catalog.cursor !== snapshot.cursor
    )
      throw Error('Move destinations changed after opening the dialog.');
    const excluded = [...snapshot.excluded];
    return { bound: snapshot.cursor, excluded };
  }
}
