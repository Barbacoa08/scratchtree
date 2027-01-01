import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import type { Item } from '../../../../src/lib/domain/notes';
import type { BlockJournal } from './transfer';

const sizes = [64, 256, 1024, 2048];
const kib = Number(process.argv[2]);
assert(
  process.argv.length === 3 && sizes.includes(kib),
  'Choose 64, 256, 1024, or 2048 KiB.',
);

const checkout = new URL('../../../../', import.meta.url).href;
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

const { item } = await import('../../../fixtures/items');
const { uuid } = await import('../../../performance/catalog/workload');
const { freeze, segment } =
  await import('../../../../src/lib/catalog/cloud-journal');
const { ordered } = await import('../../../../src/lib/catalog/cloud-local');
const { ALLOWANCE, validateShared } =
  await import('../../../../src/lib/catalog/cloud-protocol');
const { StagingAuthority } = await import('./authority');
const { createStage, readBlocks, uploadStage } = await import('./transfer');

const account = 'synthetic-migration';
const library = uuid(999990);
const namespace = uuid(999991);
const generation = uuid(999992);
const now = 1800000000000;
const noteCount = 12000;
const targetBytes = ALLOWANCE - 100000;
const sample = '# Notes \r\n🌲雪\t"quoted"\\escaped\u0001\n';
function source(size: number) {
  const unit = Buffer.byteLength(sample);
  return sample.repeat(Math.floor(size / unit)) + 'x'.repeat(size % unit);
}

const root = item({ id: uuid(1), kind: 'tree', markdown: 'Synthetic tree' });
const trash = item({
  id: uuid(2),
  markdown: 'Synthetic Trash',
  deletedAt: now,
  restoreParentId: root.id,
  restoreIndex: 4,
});
const large = item({
  id: uuid(3),
  parentId: root.id,
  markdown: source(1024 * 1024),
});
const ordinaryBudget =
  targetBytes -
  Buffer.byteLength(root.markdown + trash.markdown + large.markdown);
const enoughForEach = Math.floor(ordinaryBudget / (noteCount - 3));
const extra = ordinaryBudget % (noteCount - 3);
const items: Item[] = [root, trash, large];
for (let index = 0; index < noteCount - 3; index++) {
  items.push(
    item({
      id: uuid(index + 4),
      markdown: source(enoughForEach + Number(index < extra)),
      parentId: root.id,
      position: (index + 1) * 2,
      done: index % 3 === 0,
      createdAt: now,
      updatedAt: now + index,
    }),
  );
}

const data = {
  generation,
  items,
  purges: Array.from({ length: 6000 }, (_, index) => ({
    id: uuid(noteCount + 10 + index),
    purgedAt: now - index,
  })),
  groups: [
    {
      id: 'favorites',
      name: 'Favorites',
      itemIds: items.slice(3, 1003).map(({ id }) => id),
    },
    { id: uuid(999993), name: 'Synthetic group', itemIds: [root.id, trash.id] },
  ],
};
assert.equal(validateShared(data, library), targetBytes);
const { proposal, bytes } = await freeze(account, library, 22, data);
const head = { ...proposal, revision: 23, bytes: targetBytes };
const journal: BlockJournal = {
  head,
  get: async (index) => segment(bytes, index, head).slice(),
};
const authority = await StagingAuthority.open(account, journal);
const old = authority.active();
const started = performance.now();
let plan = await createStage(account, journal, namespace, kib * 1024);
const prepared = performance.now();
const { manifest } = plan;
const prefix = Math.ceil(manifest.chunks.length / 4);

await assert.rejects(
  uploadStage(plan, {
    ...authority.upload,
    put: async (target, index, body) => {
      await authority.upload.put(target, index, body);
      if (index === prefix - 1) throw Error('Synthetic lost acknowledgment.');
    },
  }),
  /Synthetic lost acknowledgment/,
);
assert.equal(await authority.upload.progress(namespace), prefix);
assert.deepEqual(authority.active(), old);

const interrupted = performance.now();
plan = await createStage(account, journal, namespace, kib * 1024);
const resumed = await uploadStage(plan, authority.upload);
assert.equal(resumed.reused, prefix);
assert.equal(resumed.sent + resumed.reused, manifest.chunks.length);
const uploaded = performance.now();

const fence = authority.fence(old, namespace);
const verified = await authority.verify(fence);
assert.equal(verified.data.generation, generation);
assert.deepEqual(verified.data, ordered(data));
const cutover = await authority.activate(fence);
const afterActivation = performance.now();
const readback = await authority.readRecords();
assert.deepEqual(readback.data, ordered(data));
assert.deepEqual(authority.rollback(cutover).head, old.head);
assert.deepEqual(
  (await readBlocks(account, authority.retainedBlocks())).bytes,
  bytes,
);
const finished = performance.now();
const recordBodyBytes = manifest.chunks.reduce(
  (sum, chunk) => sum + chunk.bytes,
  0,
);
const manifestBytes = Buffer.byteLength(JSON.stringify(manifest));
console.log(
  JSON.stringify({
    chunkKiB: kib,
    savedSourceBytes: targetBytes,
    oldBlockBodyBytes: bytes.length,
    recordBodyBytes,
    rowCount: manifest.rows,
    chunkCount: manifest.chunks.length,
    manifestBytes,
    initialTransferBytes: recordBodyBytes + manifestBytes,
    verifiedPrefixChunks: prefix,
    recheckedPrefixBytes: manifest.chunks
      .slice(0, prefix)
      .reduce((sum, chunk) => sum + chunk.bytes, 0),
    largestChunkBytes: Math.max(...manifest.chunks.map(({ bytes }) => bytes)),
    planMs: Math.round(prepared - started),
    initialQuarterUploadMs: Math.round(interrupted - prepared),
    resumeIncludingReplanMs: Math.round(uploaded - interrupted),
    fencedVerificationAndActivationMs: Math.round(afterActivation - uploaded),
    freshReadAndRollbackMs: Math.round(finished - afterActivation),
    maxRssBytes: process.resourceUsage().maxRSS * 1024,
  }),
);
