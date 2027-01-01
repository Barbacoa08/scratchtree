import {
  assemble,
  equal,
  segment,
} from '../../../../src/lib/catalog/cloud-journal';
import {
  encodeShared,
  validateHead,
  type Head,
} from '../../../../src/lib/catalog/cloud-protocol';
import {
  decodeRows,
  type RecordRows,
} from '../../../../src/lib/catalog/record-layout';
import {
  check,
  integer,
} from '../../../../src/lib/catalog/transfer-validation';
import {
  readBlocks,
  readStagedRows,
  validateStage,
  verifyChunk,
  verifyStage,
  type BlockJournal,
  type StageManifest,
  type StageUpload,
} from './transfer';

interface Route {
  layout: 'blocks' | 'records';
  namespace: string;
  version: number;
  head: Head;
}
interface Fence {
  target: string;
  version: number;
}
interface Dormant {
  manifest: StageManifest;
  chunks: Uint8Array[];
  records?: RecordRows;
}

async function archive(
  account: string,
  source: BlockJournal,
): Promise<BlockJournal> {
  const head = structuredClone(source.head);
  const { bytes } = await readBlocks(account, {
    head,
    get: (index) => source.get(index),
  });
  return { head, get: async (index) => segment(bytes, index, head).slice() };
}

// A single in-memory authority models one atomic account-wide barrier.
// Every writer must validate its ticket at commit, including in-flight writes.
// No account grant, SDK cache, provider table, or server uses this authority.
export class StagingAuthority {
  #route: Route;
  #old: BlockJournal;
  #stage?: Dormant;
  #fence?: Fence;
  #proof?: { fence: Fence; head: Head; records: RecordRows };
  #activation?: Route;
  #transition?: { from: Head; to: Head };
  #rollbackSource?: BlockJournal;
  #records?: RecordRows;

  private constructor(
    private readonly account: string,
    source: BlockJournal,
  ) {
    this.#old = source;
    this.#route = {
      layout: 'blocks',
      namespace: source.head.library,
      version: 0,
      head: source.head,
    };
  }

  static async open(account: string, source: BlockJournal) {
    return new StagingAuthority(account, await archive(account, source));
  }

  active(): Route {
    return structuredClone(this.#route);
  }

  // Only a verified cutover or its guarded rollback can issue this pair.
  // It remains the common ancestor even after a newer record publication.
  transition() {
    check(this.#transition && !this.#fence, 'No verified device transition.');
    return structuredClone(this.#transition);
  }

  retainedBlocks(): BlockJournal {
    return this.#reader(this.#old);
  }

  // A late device must restore the exact common baseline even after a
  // legacy peer resumes writing. Keep it until the next verified cutover.
  rollbackSource(): BlockJournal {
    check(this.#rollbackSource && this.#route.layout === 'blocks');
    return this.#reader(this.#rollbackSource);
  }

  #reader(source: BlockJournal): BlockJournal {
    return {
      head: structuredClone(source.head),
      get: (index) => source.get(index),
    };
  }

  #publish(layout: Route['layout'], namespace: string, head: Head) {
    this.#route = { layout, namespace, version: this.#route.version + 1, head };
    return this.active();
  }

  #candidate(target: string) {
    const stage = this.#stage;
    check(stage?.manifest.seed.id === target, 'Unknown dormant stage.');
    return stage;
  }

  #writable(expected: Route, layout: Route['layout']) {
    check(
      !this.#fence &&
        this.#route.layout === layout &&
        equal(this.#route, expected),
      'Writer ticket is stale or fenced.',
    );
  }

  upload: StageUpload = {
    begin: (manifest) => {
      validateStage(manifest, this.account);
      check(
        !this.#fence &&
          this.#route.layout === 'blocks' &&
          equal(this.#route.head, manifest.source),
        'The stage block baseline changed.',
      );
      if (this.#stage?.manifest.seed.id === manifest.seed.id) {
        check(
          equal(this.#stage.manifest, manifest),
          'The staged manifest changed.',
        );
        return;
      }
      this.#stage = { manifest: structuredClone(manifest), chunks: [] };
    },

    progress: (target) => this.#candidate(target).chunks.length,

    read: async (target, index) => {
      const block = this.#candidate(target).chunks[index];
      check(block, 'Missing staged chunk.');
      return block.slice();
    },

    put: async (target, index, bytes) => {
      const stage = this.#candidate(target);
      check(
        integer(index) && index <= stage.chunks.length,
        'Staged chunks arrived out of order.',
      );
      const copy = await verifyChunk(stage.manifest.chunks[index], bytes);
      check(
        this.#stage === stage &&
          !this.#fence &&
          this.#route.layout === 'blocks' &&
          equal(this.#route.head, stage.manifest.source),
        'Staged upload lost its block baseline.',
      );
      // An already committed index is an idempotent retry with the same bytes.
      if (index === stage.chunks.length) stage.chunks.push(copy);
    },
  };

  fence(expected: Route, target: string): Fence {
    this.#writable(expected, 'blocks');
    const stage = this.#candidate(target);
    check(
      equal(stage.manifest.source, this.#route.head),
      'The cutover baseline changed.',
    );
    check(
      stage.chunks.length === stage.manifest.chunks.length,
      'Staging is incomplete.',
    );
    const { namespace, head } = this.#route;
    const route = this.#publish('blocks', namespace, head);
    this.#fence = { target, version: route.version };
    return { ...this.#fence };
  }

  #fenced(ticket: Fence) {
    check(
      this.#fence && equal(ticket, this.#fence),
      'The write fence changed.',
    );
    return this.#fence;
  }

  release(ticket: Fence): Route {
    this.#fenced(ticket);
    this.#fence = undefined;
    this.#proof = undefined;
    const { namespace, head } = this.#route;
    return this.#publish('blocks', namespace, head);
  }

  async verify(ticket: Fence) {
    const fence = this.#fenced(ticket);
    const stage = this.#candidate(fence.target);
    // Decode a fresh copy of the received rows. This models a readback
    // in memory. A provider implementation must read persisted rows.
    const rows = await readStagedRows(stage.manifest, (index) =>
      this.upload.read(fence.target, index),
    );
    this.#fenced(fence);
    stage.records = rows;
    const result = await verifyStage(
      this.account,
      this.retainedBlocks(),
      stage.manifest,
      new Map(stage.records),
    );
    this.#fenced(fence);
    check(stage.records === rows, 'The dormant record view changed.');
    this.#proof = { fence, head: structuredClone(result.head), records: rows };
    return result;
  }

  async activate(ticket: Fence): Promise<Route> {
    const fence = this.#fenced(ticket);
    const stage = this.#candidate(fence.target);
    const proof = this.#proof;
    check(
      proof?.fence === fence && proof.records === stage.records,
      'The dormant records have not been verified.',
    );
    check(
      equal(this.#route.head, stage.manifest.source),
      'The activation baseline changed.',
    );
    this.#fence = undefined;
    this.#proof = undefined;
    this.#records = proof.records;
    this.#stage = undefined;
    this.#rollbackSource = undefined;
    this.#transition = { from: this.#old.head, to: proof.head };
    this.#activation = this.#publish('records', fence.target, proof.head);
    return this.active();
  }

  rollback(expected: Route): Route {
    this.#writable(expected, 'records');
    check(
      equal(this.#route, this.#activation),
      'Rollback would discard newer work.',
    );
    this.#rollbackSource = this.#old;
    this.#transition = { from: this.#route.head, to: this.#old.head };
    this.#activation = undefined;
    this.#records = undefined;
    return this.#publish('blocks', this.#old.head.library, this.#old.head);
  }

  #next(expected: Route, head: Head) {
    validateHead(head, this.account);
    check(
      head.library === expected.head.library &&
        head.base === expected.head.revision &&
        head.id !== expected.head.id,
      'The proposed publication does not extend the current route.',
    );
  }

  async writeBlocks(expected: Route, source: BlockJournal) {
    expected = structuredClone(expected);
    this.#writable(expected, 'blocks');
    const snapshot = await archive(this.account, source);
    this.#next(expected, snapshot.head);
    this.#writable(expected, 'blocks');
    this.#old = snapshot;
    return this.#publish('blocks', expected.namespace, snapshot.head);
  }

  async writeRecords(expected: Route, head: Head, input: RecordRows) {
    expected = structuredClone(expected);
    this.#writable(expected, 'records');
    head = structuredClone(head);
    this.#next(expected, head);
    const rows = new Map(input);
    const bytes = encodeShared(decodeRows(head.library, rows));
    await assemble(head, async (index) => segment(bytes, index, head));
    this.#writable(expected, 'records');
    this.#records = rows;
    return this.#publish('records', expected.namespace, head);
  }

  async readRecords() {
    const route = this.active();
    check(route.layout === 'records' && this.#records, 'Records are inactive.');
    const bytes = encodeShared(decodeRows(route.head.library, this.#records));
    return assemble(route.head, async (index) =>
      segment(bytes, index, route.head),
    );
  }
}
