import {
  assemble,
  equal,
  segment,
} from '../../../../src/lib/catalog/cloud-journal';
import { ordered } from '../../../../src/lib/catalog/cloud-local';
import {
  CHUNK_BYTES,
  partStart,
  partEnd,
  chunkDigest,
  encodeShared,
  validateHead,
  validateShared,
  type Head,
} from '../../../../src/lib/catalog/cloud-protocol';
import {
  decodeRows,
  encodeRows,
  type RecordRows,
} from '../../../../src/lib/catalog/record-layout';
import {
  check,
  fields,
  integer,
} from '../../../../src/lib/catalog/transfer-validation';
import {
  compact,
  reconstruct,
  validateReceipt,
} from '../../../../src/lib/catalog/records/receipt';

export interface BlockJournal {
  readonly head: Head;
  get(index: number): Promise<Uint8Array>;
}
interface Chunk {
  bytes: number;
  digest: string;
}
export interface StageManifest {
  source: Head;
  seed: Awaited<ReturnType<typeof compact>>;
  chunkBytes: number;
  chunks: Chunk[];
  rows: number;
}
interface StagePlan {
  manifest: StageManifest;
  batches(): Iterable<Uint8Array>;
}

export interface StageUpload {
  begin(manifest: StageManifest): void | Promise<void>;
  progress(target: string): number | Promise<number>;
  read(target: string, index: number): Promise<Uint8Array>;
  put(target: string, index: number, body: Uint8Array): Promise<void>;
}

const minimumChunk = 4 * 1024;
const maxTransferBytes = 512 * 1024 * 1024;
const maxManifestBytes = 256 * 1024;
const encoder = new TextEncoder();

export function readBlocks(account: string, source: BlockJournal) {
  const head = structuredClone(source.head);
  validateHead(head, account);
  return assemble(head, async (index) => {
    const bytes = await source.get(index);
    check(
      bytes instanceof Uint8Array &&
        bytes.length === partEnd(head, index) - partStart(head, index),
      'Invalid source block length.',
    );
    // The provider may recycle its buffer as soon as we yield for hashing.
    return new Uint8Array(bytes);
  });
}

function checkChunkSize(size: number) {
  check(
    integer(size) && size >= minimumChunk && size <= CHUNK_BYTES,
    'Invalid stage chunk size.',
  );
}

export function validateStage(manifest: StageManifest, account: string) {
  check(fields(manifest, ['source', 'seed', 'chunkBytes', 'chunks', 'rows']));
  validateHead(manifest.source, account);
  validateReceipt(manifest.seed, account, 1);
  check(
    manifest.seed.library === manifest.source.library &&
      manifest.seed.bytes === manifest.source.bytes &&
      manifest.seed.id !== manifest.source.id &&
      manifest.seed.id !== manifest.source.library,
    'Stage receipt disagrees with its source.',
  );
  checkChunkSize(manifest.chunkBytes);
  check(
    Array.isArray(manifest.chunks) &&
      manifest.chunks.length > 0 &&
      manifest.chunks.length <=
        Math.ceil(maxTransferBytes / manifest.chunkBytes) &&
      integer(manifest.rows) &&
      manifest.rows > 0,
  );
  let size = 0;
  for (const [index, chunk] of manifest.chunks.entries()) {
    check(
      fields(chunk, ['bytes', 'digest']) &&
        integer(chunk.bytes) &&
        chunk.bytes > 0 &&
        chunk.bytes <= manifest.chunkBytes &&
        (chunk.bytes === manifest.chunkBytes ||
          index === manifest.chunks.length - 1) &&
        typeof chunk.digest === 'string' &&
        /^[a-f0-9]{64}$/.test(chunk.digest),
    );
    size += chunk.bytes;
  }
  check(size <= maxTransferBytes && manifest.rows <= size);
  check(
    encoder.encode(JSON.stringify(manifest)).length <= maxManifestBytes,
    'Stage manifest exceeds its transfer limit.',
  );
}

export async function verifyChunk(chunk: Chunk | undefined, bytes: Uint8Array) {
  check(
    chunk && bytes instanceof Uint8Array && chunk.bytes === bytes.length,
    'Invalid staged chunk.',
  );
  const copy = new Uint8Array(bytes);
  check(chunk.digest === (await chunkDigest(copy)), 'Invalid staged chunk.');
  return copy;
}

// The record codec already emits compact JSON values. Keep those exact
// bytes after a tab-delimited key and split even large records across chunks.
function* rowBatches(rows: RecordRows, limit: number) {
  let buffer = new Uint8Array(limit);
  let used = 0;
  for (const [id, data] of rows) {
    check(!/[\t\r\n]/.test(id) && !/[\t\r\n]/.test(data));
    const line = encoder.encode(id + '\t' + data + '\n');
    for (let offset = 0; offset < line.length;) {
      const size = Math.min(line.length - offset, limit - used);
      buffer.set(line.subarray(offset, offset + size), used);
      used += size;
      offset += size;
      if (used === limit) {
        yield buffer;
        buffer = new Uint8Array(limit);
        used = 0;
      }
    }
  }
  if (used) yield buffer.slice(0, used);
}

export async function createStage(
  account: string,
  source: BlockJournal,
  target: string,
  chunkBytes: number,
): Promise<StagePlan> {
  checkChunkSize(chunkBytes);
  const baseline = structuredClone(source.head);
  const { data } = await readBlocks(account, {
    head: baseline,
    get: (index) => source.get(index),
  });
  const logical = ordered(data);
  const rows = encodeRows(baseline.library, logical);
  const bytes = encodeShared(logical);
  const head: Head = {
    account,
    library: baseline.library,
    id: target,
    revision: 1,
    base: 0,
    size: bytes.length,
    bytes: baseline.bytes,
    chunks: [],
  };
  for (let index = 0; index * CHUNK_BYTES < bytes.length; index++)
    head.chunks.push(await chunkDigest(segment(bytes, index)));

  const chunks: Chunk[] = [];
  let size = 0;
  const batches = () => rowBatches(rows, chunkBytes);
  for (const block of batches()) {
    size += block.length;
    check(
      size <= maxTransferBytes,
      'Record staging exceeds its transfer limit.',
    );
    chunks.push({ bytes: block.length, digest: await chunkDigest(block) });
  }
  const manifest = {
    source: baseline,
    seed: await compact(head),
    chunkBytes,
    chunks,
    rows: rows.size,
  };
  validateStage(manifest, account);
  return { manifest, batches };
}

export async function uploadStage(
  plan: StagePlan,
  provider: StageUpload,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const { manifest } = plan;
  const target = manifest.seed.id;
  await provider.begin(manifest);
  const reused = await provider.progress(target);
  check(
    integer(reused) && reused <= manifest.chunks.length,
    'Invalid stage progress.',
  );
  for (let index = 0; index < reused; index++) {
    signal?.throwIfAborted();
    await verifyChunk(
      manifest.chunks[index],
      await provider.read(target, index),
    );
  }
  let index = 0;
  for (const block of plan.batches()) {
    if (index >= reused) {
      signal?.throwIfAborted();
      await provider.put(target, index, block);
    }
    index++;
  }
  signal?.throwIfAborted();
  check(
    index === manifest.chunks.length &&
      (await provider.progress(target)) === index,
  );
  return { reused, sent: index - reused };
}

// Rows are generated from the stored chunks. The streaming decoder retains
// at most one partial record across boundaries, even if a UTF-8 scalar splits.
export async function readStagedRows(
  manifest: StageManifest,
  read: (index: number) => Promise<Uint8Array>,
) {
  const rows: RecordRows = new Map();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let parts: string[] = [];
  for (const [index, chunk] of manifest.chunks.entries()) {
    const bytes = await verifyChunk(chunk, await read(index));
    const text = decoder.decode(bytes, { stream: true });
    let start = 0;
    for (
      let end = text.indexOf('\n');
      end >= 0;
      end = text.indexOf('\n', start)
    ) {
      parts.push(text.slice(start, end));
      const row = parts.join('');
      const split = row.indexOf('\t');
      const id = row.slice(0, split);
      const value = row.slice(split + 1);
      check(
        split > 0 &&
          value.length > 0 &&
          !/[\t\r]/.test(value) &&
          rows.size < manifest.rows &&
          !rows.has(id),
        'Invalid staged row.',
      );
      rows.set(id, value);
      parts = [];
      start = end + 1;
    }
    if (start < text.length) parts.push(text.slice(start));
  }
  check(
    !decoder.decode() && parts.length === 0 && rows.size === manifest.rows,
    'Incomplete staged rows.',
  );
  return rows;
}

export async function verifyStage(
  account: string,
  source: BlockJournal,
  manifest: StageManifest,
  rows: RecordRows,
) {
  validateStage(manifest, account);
  check(equal(source.head, manifest.source), 'The block baseline changed.');
  const { data: old } = await readBlocks(account, source);
  const data = decodeRows(manifest.seed.library, rows);
  const { items, purges, ...header } = data;
  const {
    items: previousItems,
    purges: previousPurges,
    ...previousHeader
  } = ordered(old);
  check(
    equal(header, previousHeader) &&
      items.length === previousItems.length &&
      purges.length === previousPurges.length &&
      items.every((item, index) => equal(item, previousItems[index])) &&
      purges.every((purge, index) => equal(purge, previousPurges[index])),
    'Record readback disagrees with the block library.',
  );
  check(validateShared(data, manifest.seed.library) === manifest.seed.bytes);
  const head = await reconstruct(manifest.seed, encodeShared(data));
  return { data, head };
}
