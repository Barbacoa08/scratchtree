import Dexie from 'dexie';
import { visitIndexHeaders } from './index-headers';
import { MAX_SOURCE } from '../domain/notes';
import { utf8Bytes } from '../domain/utf8';
import {
  advanceIndex,
  CatalogDatabase,
  matchesSource,
  exactKey,
  indexHeader,
  indexManifest,
  sameCatalogEpoch,
  type Header,
  type Manifest,
  type Receipt,
  type SnapshotHeader,
} from './database';
import { CatalogSearchIndex, type SearchRow } from './search-index';
import { CatalogMoveIndex } from './catalog-move-index';
import type {
  SearchReply,
  SearchRequest,
  SearchResponse,
} from './search-protocol';

// A read transaction also holds the source store used by foreground saves.
const pageRows = 64;
const pageBytes = 4 * 1024 * 1024;
const receiptPage = 4;
const catchUpLimit = 2_000;

async function manifest(
  db: CatalogDatabase,
  bound: SnapshotHeader,
): Promise<Manifest> {
  return indexManifest(await db.manifest.get('active'), bound);
}

function checkHeader(header: Header, epoch: string): void {
  if (
    header.epoch !== epoch ||
    header.key !== exactKey(header.id) ||
    !Number.isSafeInteger(header.version) ||
    header.version < 0 ||
    !Number.isSafeInteger(header.bytes) ||
    header.bytes < 0 ||
    header.bytes > MAX_SOURCE ||
    !Number.isFinite(header.updatedAt) ||
    (header.kind !== 'note' && header.kind !== 'tree')
  )
    throw Error('Invalid catalog search header.');
}

async function sourceRows(
  db: CatalogDatabase,
  headers: readonly Header[],
  contiguous = false,
): Promise<SearchRow[]> {
  if (!headers.length) return [];
  // A full scan owns a consecutive range in the same read transaction.
  // Receipt catch-up can reference arbitrary keys, including distant rows.
  const first = headers[0];
  const last = headers[headers.length - 1];
  const sources = contiguous
    ? await db.sources
        .where('[epoch+key]')
        .between([first.epoch, first.key], [last.epoch, last.key], true, true)
        .limit(headers.length + 1)
        .toArray()
    : await db.sources.bulkGet(headers.map(({ epoch, key }) => [epoch, key]));
  if (sources.length !== headers.length)
    throw Error('Catalog search source did not match its header.');
  return headers.map((header, index) => {
    const source = sources[index];
    if (
      !source ||
      source.epoch !== header.epoch ||
      source.key !== header.key ||
      source.id !== header.id ||
      !matchesSource(header, source.version) ||
      typeof source.markdown !== 'string' ||
      utf8Bytes(source.markdown) !== header.bytes
    )
      throw Error('Catalog search source did not match its header.');
    return { header, markdown: source.markdown };
  });
}

async function readPage(
  db: CatalogDatabase,
  bound: SnapshotHeader,
  after: string,
) {
  return db.transaction('r', db.manifest, db.headers, db.sources, async () => {
    await manifest(db, bound);
    const probed = await db.headers
      .where('[epoch+key]')
      .between([bound.epoch, after], [bound.epoch, Dexie.maxKey], false, true)
      .limit(pageRows)
      .toArray();
    const selected: Header[] = [];
    let bytes = 0;
    for (const header of probed) {
      checkHeader(header, bound.epoch);
      if (bytes + header.bytes > pageBytes) break;
      selected.push(header);
      bytes += header.bytes;
    }
    return sourceRows(db, selected, true);
  });
}

async function changedRows(
  db: CatalogDatabase,
  epoch: string,
  receipts: readonly Receipt[],
): Promise<SearchRow[]> {
  const metadata: SearchRow[] = [];
  const changed: Header[] = [];
  await visitIndexHeaders(db, epoch, receipts, (header, needsSource) => {
    checkHeader(header, epoch);
    if (needsSource) changed.push(header);
    else metadata.push({ header });
  });
  return [...metadata, ...(await sourceRows(db, changed))];
}

function sameReceiptBinding(a: Receipt, b: Receipt): boolean {
  return (
    a.epoch === b.epoch &&
    a.id === b.id &&
    a.sequence === b.sequence &&
    a.result.epoch === b.result.epoch &&
    a.result.revision === b.result.revision &&
    a.command.id === b.command.id &&
    a.command.at === b.command.at &&
    a.command.bound.revision === b.command.bound.revision &&
    a.command.bound.sequence === b.command.bound.sequence &&
    sameCatalogEpoch(a.command.bound, b.command.bound)
  );
}

async function catchUpPage(
  db: CatalogDatabase,
  bound: SnapshotHeader,
  startSequence: number,
) {
  return db.transaction(
    'r',
    db.manifest,
    db.headers,
    db.sources,
    db.receipts,
    async () => {
      const active = await manifest(db, bound);
      if (active.sequence - startSequence > catchUpLimit)
        throw Error('Catalog added too many changes during search build.');
      const { sequence } = bound;
      const through = Math.min(active.sequence, sequence + receiptPage);
      if (through === sequence)
        return { rows: [], bound: indexHeader(active), done: true };
      const receipts = await db.receipts
        .where('[epoch+sequence]')
        .between([bound.epoch, sequence], [bound.epoch, through], false, true)
        .toArray();
      if (receipts.length !== through - sequence)
        throw Error('Catalog search receipts have a gap.');
      const next = receipts.reduce(advanceIndex, bound);
      indexManifest(active, next);
      return {
        rows: await changedRows(db, bound.epoch, receipts),
        bound: next,
        done: false,
      };
    },
  );
}

interface Published {
  db: CatalogDatabase;
  index: CatalogSearchIndex;
  move: CatalogMoveIndex;
  bound: SnapshotHeader;
  buildStart: number;
  buildEnd: number;
}

async function build(
  database: string,
  bound: SnapshotHeader,
): Promise<Published> {
  const db = new CatalogDatabase(database);
  try {
    const initial = await manifest(db, bound);
    if (initial.sequence - bound.sequence > catchUpLimit)
      throw Error('Catalog added too many changes during search build.');
    const index = new CatalogSearchIndex();
    const move = new CatalogMoveIndex();
    let after = '';
    while (true) {
      const rows = await readPage(db, bound, after);
      if (!rows.length) break;
      index.load(rows);
      move.update(rows);
      after = rows[rows.length - 1].header.key;
    }
    let current = bound;
    while (true) {
      const next = await catchUpPage(db, current, bound.sequence);
      current = next.bound;
      if (next.done) {
        index.finish();
        const verified = await manifest(db, current);
        if (verified.sequence === current.sequence) {
          if (index.size !== verified.items)
            throw Error('Search catalog count did not match the manifest.');
          return {
            db,
            index,
            move,
            bound: indexHeader(verified),
            buildStart: bound.sequence,
            buildEnd: verified.sequence,
          };
        }
      } else {
        index.load(next.rows);
        move.update(next.rows);
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
}

async function update(state: Published, submitted: Receipt): Promise<void> {
  const { db, bound } = state;
  const exact = await db.transaction(
    'r',
    db.manifest,
    db.headers,
    db.sources,
    db.receipts,
    async () => {
      const active = await manifest(db, bound);
      const receipt = await db.receipts.get([bound.epoch, submitted.id]);
      if (
        !receipt ||
        !sameReceiptBinding(receipt, submitted) ||
        !sameCatalogEpoch(receipt.command.bound, bound)
      )
        throw Error('Unverified catalog search receipt.');
      if (
        receipt.sequence > state.buildStart &&
        receipt.sequence <= state.buildEnd
      ) {
        advanceIndex(receipt.command.bound, receipt);
        return;
      }
      const next = advanceIndex(bound, receipt);
      if (active.sequence !== next.sequence)
        throw Error('Catalog search receipt has been superseded.');
      indexManifest(active, next);
      return {
        bound: indexHeader(active),
        rows: await changedRows(db, bound.epoch, [receipt]),
      };
    },
  );
  if (!exact) return;
  try {
    state.index.update(exact.rows);
    state.move.update(exact.rows);
  } catch (error) {
    state.db.close();
    published = undefined;
    throw error;
  }
  state.bound = exact.bound;
}

// Catch-up handles multiple ordered writes that landed after a worker build
// or while a single-receipt update was in flight. Index source in bounded
// pages, and publish scope/ranking only after the whole receipt chain.
async function catchUp(
  state: Published,
  expected: SnapshotHeader,
): Promise<SnapshotHeader> {
  const { db, bound } = state;
  if (!sameCatalogEpoch(bound, expected))
    throw Error('Catalog search catch-up changed its binding.');
  await manifest(db, expected);
  let cursor = bound;
  try {
    while (true) {
      const next = await catchUpPage(db, cursor, bound.sequence);
      cursor = next.bound;
      if (!next.done) {
        state.index.load(next.rows);
        state.move.update(next.rows);
        continue;
      }
      if (cursor.sequence !== bound.sequence) state.index.finish();
      const verified = await manifest(db, cursor);
      if (verified.sequence !== cursor.sequence) continue;
      if (state.index.size !== verified.items)
        throw Error('Search catalog count did not match the manifest.');
      state.bound = indexHeader(verified);
      return state.bound;
    }
  } catch (error) {
    db.close();
    published = undefined;
    throw error;
  }
}

let published: Published | undefined;
const worker = globalThis as unknown as {
  onmessage: (event: MessageEvent<SearchRequest>) => void;
  postMessage(response: SearchResponse): void;
};

async function handle(
  request: Exclude<SearchRequest, { kind: 'cancel-move' }>,
  cancelled: () => boolean,
): Promise<SearchReply | undefined> {
  if (request.kind === 'build') {
    published?.db.close();
    published = undefined;
    published = await build(request.database, request.bound);
    return;
  }
  const state = published;
  if (!state) throw Error('Catalog search has no verified snapshot.');
  if (request.kind === 'update') {
    await update(state, request.receipt);
    return;
  }
  if (request.kind === 'catch-up') return catchUp(state, request.bound);
  if (request.kind === 'move-query') {
    const before = await manifest(state.db, state.bound);
    if (cancelled()) return;
    if (
      !sameCatalogEpoch(state.bound, request.bound) ||
      state.bound.sequence !== request.bound.sequence ||
      before.sequence !== state.bound.sequence
    )
      throw Error('Move destinations changed after opening the dialog.');
    const ids = state.move.query(request.text, request.excluded);
    const after = await manifest(state.db, state.bound);
    if (after.sequence !== state.bound.sequence)
      throw Error('Move destinations changed after opening the dialog.');
    state.bound = indexHeader(after);
    return ids;
  }
  const result = state.index.query(request.text, request.scope);
  const active = await manifest(state.db, state.bound);
  if (active.sequence !== state.bound.sequence)
    throw Error('Catalog search needs committed updates.');
  state.bound = indexHeader(active);
  return result;
}

// Async reads yield to the worker event loop. Serialize all requests so a
// query can never observe an incompletely applied receipt or build batch.
let queue = Promise.resolve();
const pendingMoves = new Map<number, { cancelled: boolean }>();
worker.onmessage = ({ data }) => {
  if (data.kind === 'cancel-move') {
    const request = pendingMoves.get(data.id);
    if (request) request.cancelled = true;
    return;
  }
  const move = data.kind === 'move-query' ? { cancelled: false } : undefined;
  if (move) pendingMoves.set(data.id, move);
  queue = queue.then(async () => {
    try {
      if (move?.cancelled) return;
      const result = await handle(data, () => move?.cancelled ?? false);
      if (!move?.cancelled) worker.postMessage({ id: data.id, result });
    } catch (error) {
      if (!move?.cancelled)
        worker.postMessage({
          id: data.id,
          error: error instanceof Error ? error.message : String(error),
        });
    } finally {
      if (move) pendingMoves.delete(data.id);
    }
  });
};
