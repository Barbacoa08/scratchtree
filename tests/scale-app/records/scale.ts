// Run with Node 24, --experimental-transform-types, and --max-old-space-size=384.
// The encoder runs directly in Node. Each standalone window includes exact
// trees and prior siblings so the real encoder can validate it independently.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import type { Item } from '../../../src/lib/domain/notes';
import type { SharedCatalog } from '../../../src/lib/catalog/cloud-protocol';
import type {
  RecordChanges,
  RecordRows,
} from '../../../src/lib/catalog/record-layout';

const [mib] = process.argv.slice(2).map(Number);
if ((mib !== 100 && mib !== 1024) || process.argv.length !== 3)
  throw Error('Choose the 100 MiB or 1024 MiB synthetic workload.');

const checkout = new URL('../../../', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.startsWith('.') &&
      !extname(specifier) &&
      context.parentURL?.startsWith(checkout)
    ) {
      try {
        return next(specifier, context);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !('code' in error) ||
          error.code !== 'ERR_MODULE_NOT_FOUND'
        )
          throw error;
        return next(specifier + '.ts', context);
      }
    }
    return next(specifier, context);
  },
});

const { workload, params, uuid } =
  await import('../../performance/catalog/workload');
const { changedRows, decodeRows, encodeRows, recordPrefix } =
  await import('../../../src/lib/catalog/record-layout');
const { owner } = await import('../../../src/lib/catalog/transfer-validation');
const { ALLOWANCE } = await import('../../../src/lib/catalog/cloud-protocol');

const now = 1_800_000_000_000;
const { N, B, W, F, T } = params(mib);
const root = uuid(0);
const destination = uuid(2);
const library = uuid(5 * N);
const generation = uuid(5 * N + 1);
const prefix = recordPrefix(library);
const itemKey = (id: string) => prefix + 'item-' + id;
const textKey = (id: string) => prefix + 'text-' + id + '-';
const wireBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const maxWindowBytes = 2 * 1024 * 1024;
const maxWindowItems = 384;
const maxValidatedItems = 512;
const maxValidatedSourceBytes = 4 * 1024 * 1024;
const rssLimit = 1_000_000_000;
const started = performance.now();
let peakRss = 0;
let maxItemsPerWindow = 0;
let maxSourceBytesPerWindow = 0;
function memory() {
  peakRss = Math.max(peakRss, process.resourceUsage().maxRSS * 1024);
  assert(peakRss < rssLimit, 'Scale exchange exceeded the RAM budget.');
}

function catalog(
  items: Item[],
  purges: SharedCatalog['purges'] = [],
): SharedCatalog {
  const sourceBytes = items.reduce(
    (sum, item) => sum + Buffer.byteLength(item.markdown),
    0,
  );
  assert(
    items.length <= maxValidatedItems,
    'Window exceeded the item budget with its witnesses.',
  );
  assert(
    sourceBytes <= maxValidatedSourceBytes,
    'Window exceeded the source budget with its witnesses.',
  );
  maxItemsPerWindow = Math.max(maxItemsPerWindow, items.length);
  maxSourceBytesPerWindow = Math.max(maxSourceBytesPerWindow, sourceBytes);
  return { items, purges, generation };
}

function union(...lists: Item[][]) {
  return [...new Map(lists.flat().map((item) => [item.id, item])).values()];
}

function roundTrip(data: SharedCatalog, rows: RecordRows) {
  const decoded = decodeRows(library, rows);
  const byId = new Map(decoded.items.map((item) => [item.id, item]));
  assert.equal(byId.size, data.items.length);
  for (const item of data.items) assert.deepEqual(byId.get(item.id), item);
  assert.deepEqual(decoded.purges, data.purges);
  assert.equal(decoded.generation, data.generation);
  assert.deepEqual(decoded.groups, data.groups);
}

function recordDelta(
  before: SharedCatalog,
  after: SharedCatalog,
  prior = encodeRows(library, before),
) {
  const desired = encodeRows(library, after, prior);
  const delta = changedRows(prior, desired);
  const applied = new Map(prior);
  for (const id of delta.remove) assert(applied.delete(id));
  for (const { id, data } of delta.put) applied.set(id, data);
  assert.deepEqual(applied, desired);
  roundTrip(after, applied);
  memory();
  return { delta, prior, desired };
}

interface Sample {
  item: Item;
  prior?: Item;
}
const trees: Item[] = [];
const samples = new Map<string, Sample>();
const fixture = workload(mib, now);
const boundary: {
  destinationTail?: Sample;
  move?: ReturnType<typeof summarize>;
} = {};

function readSample(id: string) {
  const sample = samples.get(id);
  assert(sample);
  return sample;
}
const actualItem = (item: Item | undefined): item is Item => item !== undefined;

async function scan(
  input: AsyncIterable<Item> | Iterable<Item>,
  visit: (batch: Item[], previous: Item[]) => void,
  observe?: (item: Item, prior?: Item) => void,
) {
  const previous = new Map<string, Item>();
  const witnesses = new Map<string, Item | undefined>();
  let batch: Item[] = [],
    bytes = 0;
  function flush() {
    if (!batch.length) return;
    visit(batch, [...witnesses.values()].filter(actualItem));
    memory();
    batch = [];
    bytes = 0;
    witnesses.clear();
  }
  for await (const item of input) {
    const size = Buffer.byteLength(item.markdown);
    if (batch.length === maxWindowItems || bytes + size > maxWindowBytes)
      flush();
    const group = owner(item);
    if (!witnesses.has(group)) witnesses.set(group, previous.get(group));
    observe?.(item, previous.get(group));
    previous.set(group, item);
    batch.push(item);
    bytes += size;
  }
  flush();
}

const shape = {
  items: 0,
  sourceBytes: 0,
  sourceRows: 0,
  metadataRows: 0,
  purgeRows: 0,
  drafts: 0,
  coldRowJsonBytes: 0,
};
const checksum = createHash('sha256');
function addRow(id: string, data: string) {
  const row = JSON.stringify({ id, data });
  shape.coldRowJsonBytes += Buffer.byteLength(row);
  checksum.update(row).update('\n');
}

await scan(
  fixture.items,
  (batch, prior) => {
    const source = catalog(union(trees, prior, batch));
    const rows = encodeRows(library, source);
    roundTrip(source, rows);
    const ids = new Set(batch.map(({ id }) => id));
    for (const [id, data] of rows) {
      // The item ID is positioned identically in metadata and source page keys.
      if (!id.startsWith(prefix + 'item-') && !id.startsWith(prefix + 'text-'))
        continue;
      const itemId = id.slice(prefix.length + 5, prefix.length + 41);
      if (!ids.has(itemId)) continue;
      addRow(id, data);
      if (id.startsWith(prefix + 'item-')) shape.metadataRows++;
      else shape.sourceRows++;
    }
    for (const item of batch) {
      shape.items++;
      shape.sourceBytes += Buffer.byteLength(item.markdown);
    }
  },
  (item, prior) => {
    // Any sparse row in a window represents positions occupied by omitted
    // siblings. The unwindowed fixture has dense placement for each owner.
    assert.equal(item.position, (prior?.position ?? -1) + 1);
    if (item.kind === 'tree') trees.push(item);
    if (
      item.id === uuid(70) ||
      item.id === uuid(71) ||
      item.id === uuid(N - 1)
    ) {
      samples.set(item.id, { item, prior });
    }
    if (item.parentId === destination)
      boundary.destinationTail = { item, prior };
  },
);

assert.equal(trees.length, T);
assert.equal(shape.items, N);
assert.equal(shape.metadataRows, N);
assert.equal(shape.sourceBytes, B);
assert(shape.sourceRows >= shape.items);
assert(shape.sourceBytes > ALLOWANCE);
assert(fixture.drafts && fixture.purgedIds);
for await (const draft of fixture.drafts) {
  assert(draft.markdown);
  shape.drafts++;
}
assert.equal(shape.drafts, F);

function addPurges(input: SharedCatalog['purges']) {
  if (!input.length) return;
  const source = catalog([], input);
  const rows = encodeRows(library, source);
  roundTrip(source, rows);
  for (const { id } of input) {
    const key = prefix + 'purge-' + id;
    const data = rows.get(key);
    assert(data);
    addRow(key, data);
    shape.purgeRows++;
  }
  memory();
}
let purges: SharedCatalog['purges'] = [];
for await (const id of fixture.purgedIds) {
  purges.push({ id, purgedAt: 0 });
  if (purges.length === maxWindowItems) {
    addPurges(purges);
    purges = [];
  }
}
addPurges(purges);
assert.equal(shape.purgeRows, N);

const groups = fixture.groups;
assert(groups);
const header = {
  ...catalog(
    union(trees, [readSample(uuid(70)).item, readSample(uuid(71)).item]),
  ),
  groups,
};
const headerRows = encodeRows(library, header);
roundTrip(header, headerRows);
const headerKey = prefix + 'header';
assert(headerRows.has(headerKey) || headerRows.has(headerKey + '-0'));
for (const [key, row] of headerRows)
  if (key === headerKey || key.startsWith(headerKey + '-')) addRow(key, row);
// This is an evidence fingerprint of this traversal and its emitted order.
const streamingRowScanDigest = checksum.digest('hex');
const rowScanMs = Math.round(performance.now() - started);

function summarize(delta: RecordChanges) {
  return {
    put: delta.put.length,
    remove: delta.remove.length,
    metadataRows: delta.put.filter(({ id }) => id.startsWith(prefix + 'item-'))
      .length,
    sourceRows: delta.put.filter(({ id }) => id.startsWith(prefix + 'text-'))
      .length,
    deltaJsonBytes: wireBytes(delta),
  };
}

function edit(id: string, replace: (source: string) => string) {
  const { item, prior } = readSample(id);
  const support = prior ? union(trees, [prior]) : trees;
  const before = catalog(union(support, [item]));
  const markdown = replace(item.markdown);
  assert.notEqual(markdown, item.markdown);
  const after = catalog(
    union(support, [{ ...item, markdown, updatedAt: now + 1 }]),
  );
  const { delta, prior: old } = recordDelta(before, after);
  assert(
    delta.put.every(
      ({ id: key }) => key === itemKey(id) || key.startsWith(textKey(id)),
    ),
  );
  assert(delta.remove.every((key) => key.startsWith(textKey(id))));
  assert(old.has(textKey(id) + '0'));
  assert(wireBytes(delta) < 8000);
  return {
    beforeSourceBytes: Buffer.byteLength(item.markdown),
    afterSourceBytes: Buffer.byteLength(markdown),
    ...summarize(delta),
  };
}

const ordinary = edit(uuid(71), (text) => text + ' tiny');
const nearMiB = edit(uuid(N - 1), (text) => {
  const at = Math.floor(text.length / 2);
  const next = text.slice(0, at) + 'J' + text.slice(at + 1);
  assert.equal(Buffer.byteLength(text), 1048576);
  assert.equal(Buffer.byteLength(next), 1048576);
  return next;
});

const moveStarted = performance.now();
let children = 0;
const destinationTail = boundary.destinationTail;
assert(destinationTail);
const tail = destinationTail.item;
const tailSupport = [destinationTail.prior, tail].filter(actualItem);
async function* movingChildren() {
  for await (const item of workload(mib, now).items) {
    if (item.kind !== 'tree') {
      if (item.parentId !== root) break;
      yield item;
    }
  }
}

await scan(movingChildren(), (batch, prior) => {
  const before = catalog(union(trees, tailSupport, prior, batch));
  const after = catalog(
    before.items.map((item) =>
      item.id === root
        ? { ...item, parentId: destination, position: tail.position + 1 }
        : item.parentId === null
          ? { ...item, position: item.position - 1 }
          : item,
    ),
  );
  const { delta } = recordDelta(before, after);
  assert.deepEqual(
    new Set(delta.put.map(({ id }) => id)),
    new Set([itemKey(root), itemKey(uuid(1))]),
  );
  assert.deepEqual(delta.remove, []);
  const result = summarize(delta);
  if (boundary.move) assert.deepEqual(result, boundary.move);
  else boundary.move = result;
  children += batch.length;
});
assert.equal(children, W);
assert(boundary.move);
memory();

console.log(
  JSON.stringify(
    {
      mib,
      node: process.version,
      platform: process.platform,
      architecture: process.arch,
      paidCloudCapBytes: ALLOWANCE,
      hypotheticalAboveCap: true,
      shape: { ...shape, maxItemsPerWindow, maxSourceBytesPerWindow },
      streamingRowScanDigest,
      ordinary,
      nearMiB,
      move: {
        ...boundary.move,
        children,
        destinationPosition: tail.position + 1,
      },
      rowScanMs,
      moveMs: Math.round(performance.now() - moveStarted),
      totalMs: Math.round(performance.now() - started),
      peakRssBytes: peakRss,
    },
    null,
    2,
  ),
);
