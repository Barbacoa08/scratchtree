// Catalog backups carry tombstone times and recovery order. Test and
// release files stay separate from one another and from V8 exports.
import { catalogRelease } from './build-policy';
import type { Table } from 'dexie';
import { itemLabel } from '../domain/hierarchy';
import {
  matchesSource,
  exactKey,
  LIMITS,
  type CatalogDatabase,
  type Manifest,
  type Profile,
} from './database';
import {
  check,
  fields,
  integer,
  MAX_METADATA,
  owner,
  sameProfile,
  TransferValidation,
  type Counts,
  type Metadata,
  type Row,
} from './transfer-validation';

const FORMAT = catalogRelease
  ? 'scratchtree-catalog-v1'
  : 'scratchtree-synthetic-catalog-v1';
const PAGE = 256 * 1024;
const MAX_LINE = MAX_METADATA + 16384;
const MAX_STREAM = 8 * 1024 * 1024 * 1024;
const encoder = new TextEncoder();

// The writer and reader group complete lines identically, independent of I/O
// chunk boundaries. The terminal checksum detects damage, not authenticity.
class Blocks {
  private text = '';
  private digests: Uint8Array[] = [];
  private total = 0;
  append(line: string) {
    check(line.length <= MAX_LINE);
    this.text += line + '\n';
    return this.text.length >= PAGE;
  }
  async flush() {
    const bytes = encoder.encode(this.text);
    this.text = '';
    this.total += bytes.length;
    check(this.total <= MAX_STREAM);
    if (bytes.length)
      this.digests.push(
        new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      );
    return bytes;
  }
  async checksum() {
    const joined = new Uint8Array(this.digests.length * 32);
    this.digests.forEach((part, i) => joined.set(part, i * 32));
    return Array.from(
      new Uint8Array(await crypto.subtle.digest('SHA-256', joined)),
      (byte) => byte.toString(16).padStart(2, '0'),
    ).join('');
  }
}

async function* pages<T extends { epoch: string }>(
  table: Table<T, [string, string]>,
  epoch: string,
  key: (row: T) => string,
  limit = 256,
) {
  let last = '';
  while (true) {
    const page = await table
      .where(':id')
      .between([epoch, last], [epoch, '\uffff'], false, false)
      .limit(limit)
      .toArray();
    if (!page.length) return;
    last = key(page[page.length - 1]);
    yield page;
    if (page.length < limit) return;
  }
}

async function* records(
  db: CatalogDatabase,
  m: Manifest,
  includeDrafts: boolean,
  validation: TransferValidation,
): AsyncGenerator<Row> {
  const { epoch } = m;
  function validated(row: Row, storedBytes?: number) {
    const measuredBytes = validation.accept(row);
    check(storedBytes === undefined || measuredBytes === storedBytes);
    return row;
  }
  // Only the skeletal order is retained across pages. Verify the exact
  // owner and persistent rank while joining each header with its source.
  let orderCount = 0;
  const placements = new Map<string, { owner: string; position: number }>();
  for await (const page of pages(db.orders, epoch, (x) => x.owner)) {
    for (const order of page) {
      orderCount++;
      const { ids, positions } = order;
      check(
        order.epoch === epoch &&
          Array.isArray(ids) &&
          (positions === undefined ||
            (Array.isArray(positions) && positions.length === ids.length)),
      );
      let previous = -1;
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i],
          position = positions === undefined ? i : positions[i];
        check(
          integer(position) &&
            position > previous &&
            !placements.has(id) &&
            placements.size < LIMITS.items,
        );
        placements.set(id, { owner: order.owner, position });
        previous = position;
      }
    }
  }
  check((await db.orders.where('epoch').equals(epoch).count()) === orderCount);
  for await (const page of pages(db.headers, epoch, (h) => h.key)) {
    let start = 0;
    while (start < page.length) {
      let size = 0,
        end = start;
      while (end < page.length && size < 2 * 1024 * 1024) {
        check(integer(page[end].bytes));
        size += page[end++].bytes;
      }
      const headers = page.slice(start, end);
      // Preserve exact-key reads for backups. The frequent saved-only pass
      // can read the bounded range in one request because both tables share
      // the same key order. Check every pair and the final counts either way.
      const sources = includeDrafts
        ? await db.sources.bulkGet(headers.map((h) => [epoch, h.key]))
        : await db.sources
            .where(':id')
            .between(
              [epoch, headers[0].key],
              [epoch, headers.at(-1)!.key],
              true,
              true,
            )
            .limit(headers.length)
            .toArray();
      for (let i = 0; i < headers.length; i++) {
        const {
            epoch: stored,
            key,
            version,
            sourceVersion: _sourceVersion,
            title,
            bytes,
            ...meta
          } = headers[i],
          source = sources[i],
          place = placements.get(meta.id);
        check(
          stored === epoch &&
            integer(version) &&
            version <= m.revision &&
            key === exactKey(meta.id) &&
            place?.owner === owner(meta),
        );
        check(
          source &&
            source.epoch === epoch &&
            source.id === meta.id &&
            source.key === key &&
            matchesSource(headers[i], source.version) &&
            typeof source.markdown === 'string',
        );
        const item = {
          ...meta,
          position: place.position,
          markdown: source.markdown,
        };
        check(itemLabel(item) === title);
        placements.delete(item.id);
        yield validated(['item', item], bytes);
      }
      start = end;
    }
  }
  check(!placements.size);
  if (includeDrafts) {
    for await (const page of pages(db.drafts, epoch, (d) => d.key, 16)) {
      for (const { epoch: stored, ...draft } of page) {
        check(stored === epoch);
        yield validated(['draft', draft]);
      }
    }
  }
  for await (const page of pages(db.tombstones, epoch, (t) => t.key)) {
    for (const tombstone of page) {
      check(
        tombstone.epoch === epoch && tombstone.key === exactKey(tombstone.id),
      );
      yield validated(['purge', tombstone.id, tombstone.purgedAt]);
    }
  }
  const recovery = await db.recovery.where('epoch').equals(epoch).toArray();
  recovery.sort((a, b) => (a.index ?? -1) - (b.index ?? -1));
  for (const [i, r] of recovery.entries()) {
    check(r.id === r.record.id && r.index === i);
    yield validated(['recovery', r.record]);
  }
}

function* chunks(bytes: Uint8Array) {
  for (let i = 0; i < bytes.length; i += PAGE)
    yield bytes.subarray(i, i + PAGE);
}

// Both formats require every row, the complete graph, and matching counts.
// Consume rows to completion, then recheck the original generation before publishing.
export function validatedRecords(
  db: CatalogDatabase,
  m: Manifest,
  mode: 'complete' | 'saved' = 'complete',
) {
  const metadata = {
    ...(m.groups !== undefined && { groups: m.groups }),
    undoDeleteIds: m.undoDeleteIds,
  };
  const validation = new TransferValidation(metadata);
  const counts = validation.counts;
  return { metadata, counts, rows: rows() };

  async function* rows() {
    yield* records(db, m, mode === 'complete', validation);
    validation.finish(m.epoch);
    const { drafts, draftBytes, ...saved } = counts;
    for (const key of Object.keys(saved) as (keyof typeof saved)[])
      check(counts[key] === (key === 'recovery' ? (m.recovery ?? 0) : m[key]));
    for (const [table, expected] of [
      [db.headers, counts.items],
      [db.sources, counts.items],
      [db.tombstones, counts.purges],
    ] as const)
      check(
        (await table.where('epoch').equals(m.epoch).count()) === expected,
        'Incomplete catalog source.',
      );
    if (mode === 'complete')
      check(
        drafts === m.drafts &&
          draftBytes === m.draftBytes &&
          (await db.drafts.where('epoch').equals(m.epoch).count()) === drafts,
        'Incomplete catalog drafts.',
      );
  }
}

/** Commit a destination only after the generator completes successfully.
 * A concurrent mutation withholds the required final line. */
export async function* writeTransfer(
  db: CatalogDatabase,
  current: () => Promise<Manifest>,
  expectedChecksum?: string,
): AsyncGenerator<Uint8Array, string> {
  const m = await current();
  const { metadata, counts, rows } = validatedRecords(db, m);
  const blocks = new Blocks();
  blocks.append(JSON.stringify([FORMAT, m.profile, metadata]));
  for await (const row of rows) {
    if (blocks.append(JSON.stringify(row))) yield* chunks(await blocks.flush());
  }
  yield* chunks(await blocks.flush());
  const checksum = await blocks.checksum();
  check(
    expectedChecksum === undefined || checksum === expectedChecksum,
    'Changed retired catalog.',
  );
  check(
    JSON.stringify(await current()) === JSON.stringify(m),
    'Catalog changed.',
  );
  yield encoder.encode(JSON.stringify(['end', counts, checksum]) + '\n');
  return checksum;
}

async function* lines(input: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
  const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
  let pending = '',
    total = 0;
  for await (const part of input) {
    check(part instanceof Uint8Array && part.length <= 4 * PAGE);
    total += part.length;
    check(total <= MAX_STREAM + PAGE);
    const text = decoder.decode(part, { stream: true });
    let start = 0,
      end;
    while ((end = text.indexOf('\n', start)) !== -1) {
      const line = pending + text.slice(start, end);
      check(line.length > 0 && line.length <= MAX_LINE);
      yield line;
      start = end + 1;
      pending = '';
    }
    pending += text.slice(start);
    check(pending.length <= MAX_LINE);
  }
  decoder.decode();
  check(!pending, 'Truncated catalog.');
}

function frame(line: string) {
  const value: unknown = JSON.parse(line);
  check(
    Array.isArray(value) && JSON.stringify(value) === line,
    'Invalid catalog frame.',
  );
  return value;
}

export async function readTransfer(
  input: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  profile: Profile,
) {
  const it = lines(input);
  const close = () => it.return(undefined);
  const blocks = new Blocks();
  let footer: { counts: Counts; checksum: string } | undefined;
  async function* rows(): AsyncGenerator<Row> {
    for await (const line of it) {
      check(!footer, 'Data after catalog trailer.');
      const entry = frame(line);
      if (entry[0] === 'end') {
        await blocks.flush();
        check(
          entry.length === 3 &&
            fields(entry[1], [
              'items',
              'bytes',
              'drafts',
              'draftBytes',
              'purges',
              'recovery',
            ]) &&
            entry[2] === (await blocks.checksum()),
          'Invalid catalog checksum.',
        );
        footer = { counts: entry[1] as Counts, checksum: entry[2] };
      } else {
        if (blocks.append(line)) await blocks.flush();
        // The staging validator checks every field, reference, and counter.
        yield entry as Row;
      }
    }
    check(footer, 'Missing catalog trailer.');
  }
  try {
    const first = await it.next();
    check(!first.done);
    const header = frame(first.value);
    check(
      header.length === 3 &&
        header[0] === FORMAT &&
        sameProfile(header[1], profile),
    );
    blocks.append(first.value);
    return {
      metadata: header[2] as Metadata,
      rows: rows(),
      trailer: () => {
        check(footer);
        return footer;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
