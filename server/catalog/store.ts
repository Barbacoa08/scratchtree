import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { validatePublication } from './validate';
import {
  ALLOWANCE,
  CHUNK_BYTES,
  MAX_WIRE_BYTES,
  chunkDigest,
  validCatalogAccount,
  validateHead,
  validateProposal,
  type CatalogPort,
  type Head,
  type Proposal,
  type PublishResult,
  type SharedCatalog,
} from '../../src/lib/catalog/cloud-protocol';

const MAX_UPLOADS = 2;
const MAX_ACTIVE_PUBLISHES = 4;
const UPLOAD_IDLE_MS = 15 * 60 * 1000;
const RECLAIM_BATCH = 4;

const schema = `
CREATE TABLE IF NOT EXISTS catalog_heads (
  account TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  library TEXT NOT NULL,
  revision INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  manifest TEXT NOT NULL,
  proof TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS catalog_receipts (
  account TEXT NOT NULL,
  id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  revision INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (account, id)
) STRICT;
CREATE TABLE IF NOT EXISTS catalog_uploads (
  account TEXT NOT NULL,
  id TEXT NOT NULL,
  manifest TEXT NOT NULL,
  lease TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (account, id)
) STRICT;
CREATE INDEX IF NOT EXISTS catalog_upload_expiry ON catalog_uploads (expires, account);
CREATE TABLE IF NOT EXISTS catalog_refs (
  account TEXT NOT NULL,
  id TEXT NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY (account, id, digest)
) STRICT;
CREATE INDEX IF NOT EXISTS catalog_refs_digest ON catalog_refs (account, digest);
CREATE TABLE IF NOT EXISTS catalog_chunks (
  account TEXT NOT NULL,
  digest TEXT NOT NULL,
  body BLOB NOT NULL,
  PRIMARY KEY (account, digest)
) STRICT;
CREATE TABLE IF NOT EXISTS catalog_garbage (
  account TEXT NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY (account, digest)
) STRICT;
`;

class PayloadReadError extends Error {}

type Binding = { proposal: Proposal; manifest: string; fingerprint: string };
type Stage = { manifest: string; lease: string; expires: number };
type Proof = { items: string[]; purges: SharedCatalog['purges'] };
type ProofRead = {
  status: 'validate';
  first: Uint8Array;
  previous: string | undefined;
  lease: string;
};

function bind(value: Proposal, account: string): Binding {
  validateProposal(value, account);
  if (value.ends) throw Error('Expected fixed-size blocks.');
  const { library, id, base, size, chunks } = value;
  const proposal = { account, library, id, base, chunks: [...chunks], size };
  const manifest = JSON.stringify(proposal);
  const fingerprint = createHash('sha256').update(manifest).digest('hex');
  return { proposal, manifest, fingerprint };
}

function chunkLength(proposal: Proposal, index: number) {
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= proposal.chunks.length
  )
    throw Error('Invalid catalog chunk index.');
  return Math.min(CHUNK_BYTES, proposal.size - index * CHUNK_BYTES);
}

function nextProof(data: Proof, previous: string | undefined): string {
  const { items, purges } = data;
  const current: Proof = { items, purges };
  if (previous !== undefined) {
    const prior = JSON.parse(previous) as Proof;
    const surviving = new Set(current.items);
    const facts = new Map(purges.map(({ id, purgedAt }) => [id, purgedAt]));
    for (const { id, purgedAt } of prior.purges) {
      if (facts.get(id) !== purgedAt)
        throw Error('Catalog changed a previously accepted purge fact.');
    }
    for (const id of prior.items) {
      if (!surviving.has(id) && !facts.has(id))
        throw Error('Catalog omitted an item without an exact purge fact.');
    }
  }
  return JSON.stringify(current);
}

/** A service-owned database. Authentication and admission happen before forAccount. */
export class CatalogStore {
  private activePublishes = 0;
  private activeWireBytes = 0;

  constructor(private readonly db: DatabaseSync) {
    db.exec(
      'PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;',
    );
    db.exec(schema);
    this.maintenance();
  }

  forAccount(account: string): CatalogPort {
    if (!validCatalogAccount(account)) throw Error('Invalid catalog account.');
    return {
      head: async () => this.current(account),
      prepare: async (proposal) => this.prepare(bind(proposal, account)),
      put: async (proposal, index, bytes) =>
        this.put(bind(proposal, account), index, bytes),
      publish: async (proposal) => this.publish(bind(proposal, account)),
      get: async (head, index) => this.get(account, head, index),
    };
  }

  private transaction<T>(begin: 'BEGIN' | 'BEGIN IMMEDIATE', run: () => T): T {
    this.db.exec(begin);
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private current(account: string): Head | null {
    const row = this.db
      .prepare(
        'SELECT manifest, revision, bytes FROM catalog_heads WHERE account = ?',
      )
      .get(account) as
      { manifest: string; revision: number; bytes: number } | undefined;
    if (!row) return null;
    return {
      ...JSON.parse(row.manifest),
      revision: row.revision,
      bytes: row.bytes,
    };
  }

  private replay(binding: Binding): Head | null {
    const { account, id } = binding.proposal;
    const receipt = this.db
      .prepare(
        'SELECT fingerprint, revision, bytes FROM catalog_receipts WHERE account = ? AND id = ?',
      )
      .get(account, id) as
      { fingerprint: string; revision: number; bytes: number } | undefined;
    if (!receipt) return null;
    if (receipt.fingerprint !== binding.fingerprint)
      throw Error(
        'Catalog proposal ID has already been accepted with different contents.',
      );
    return {
      ...binding.proposal,
      revision: receipt.revision,
      bytes: receipt.bytes,
    };
  }

  private matchesBase(head: Head | null, proposal: Proposal): boolean {
    if ((head?.revision ?? 0) !== proposal.base) return false;
    if (head && head.library !== proposal.library)
      throw Error('Catalog library identity changed.');
    return true;
  }

  private stage({ proposal, manifest }: Binding): Stage | undefined {
    const row = this.db
      .prepare(
        'SELECT manifest, lease, expires FROM catalog_uploads WHERE account = ? AND id = ?',
      )
      .get(proposal.account, proposal.id) as Stage | undefined;
    if (row && row.manifest !== manifest)
      throw Error('Catalog proposal ID is staged with different contents.');
    return row;
  }

  private requireLiveStage(binding: Binding): Stage {
    const row = this.stage(binding);
    if (!row || row.expires <= Date.now())
      throw Error('Catalog upload is absent or expired. Prepare it again.');
    return row;
  }

  private touch({ account, id }: Proposal): void {
    this.db
      .prepare(
        'UPDATE catalog_uploads SET expires = ? WHERE account = ? AND id = ?',
      )
      .run(Date.now() + UPLOAD_IDLE_MS, account, id);
  }

  private queueUnreferencedChunks(account: string): void {
    // Only metadata changes in the head CAS. Large BLOB deletions use
    // separate bounded transactions and check again for newly added refs.
    const unused = `
      FROM catalog_refs AS r
      WHERE r.account = ?
        AND NOT EXISTS (SELECT 1 FROM catalog_uploads AS u WHERE u.account = r.account AND u.id = r.id)
        AND NOT EXISTS (SELECT 1 FROM catalog_heads AS h WHERE h.account = r.account AND h.id = r.id)
    `;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO catalog_garbage SELECT r.account, r.digest ${unused}
          AND EXISTS (SELECT 1 FROM catalog_chunks AS c WHERE c.account = r.account AND c.digest = r.digest)`,
      )
      .run(account);
    this.db.prepare(`DELETE ${unused}`).run(account);
  }

  private reclaim(account: string): void {
    const next = this.db.prepare(
      'SELECT digest FROM catalog_garbage WHERE account = ? ORDER BY digest LIMIT ?',
    );
    if (!next.get(account, 1)) return;

    this.transaction('BEGIN IMMEDIATE', () => {
      const drop = this.db.prepare(`
        DELETE FROM catalog_chunks WHERE account = ? AND digest = ?
          AND NOT EXISTS (SELECT 1 FROM catalog_refs AS r WHERE r.account = catalog_chunks.account AND r.digest = catalog_chunks.digest)
      `);
      const dequeue = this.db.prepare(
        'DELETE FROM catalog_garbage WHERE account = ? AND digest = ?',
      );
      for (const { digest } of next.all(account, RECLAIM_BATCH)) {
        drop.run(account, digest);
        dequeue.run(account, digest);
      }
    });
  }

  private expire(account: string): void {
    const result = this.db
      .prepare('DELETE FROM catalog_uploads WHERE account = ? AND expires <= ?')
      .run(account, Date.now());
    if (result.changes) this.queueUnreferencedChunks(account);
  }

  // Maintenance may be retried after restart or another request. A failure
  // must not change an already committed result or prevent receipt lookup.
  private maintenance(account?: string) {
    try {
      if (account !== undefined) this.reclaim(account);
      else this.expireOtherUploads();
    } catch {
      console.warn('Catalog storage cleanup deferred.');
    }
  }

  private discard(proposal: Proposal, lease: string) {
    const { account, id } = proposal;
    const result = this.db
      .prepare(
        'DELETE FROM catalog_uploads WHERE account=? AND id=? AND lease=?',
      )
      .run(account, id, lease);
    if (result.changes) this.queueUnreferencedChunks(account);
  }

  private expireOtherUploads(): void {
    // Startup and prepare reclaim expired staging in bounded batches.
    const expired = this.db
      .prepare(
        'SELECT account FROM catalog_uploads WHERE expires <= ? ORDER BY expires LIMIT 1',
      )
      .get(Date.now()) as { account: string } | undefined;
    if (expired)
      this.transaction('BEGIN IMMEDIATE', () => this.expire(expired.account));
    const queued = this.db
      .prepare('SELECT account FROM catalog_garbage ORDER BY account LIMIT 1')
      .get() as { account: string } | undefined;
    if (queued) this.reclaim(queued.account);
  }

  private missingChunks(proposal: Proposal): number[] {
    const length = this.db.prepare(
      'SELECT length(body) AS length FROM catalog_chunks WHERE account = ? AND digest = ?',
    );
    const missing: number[] = [];
    for (const [index, digest] of proposal.chunks.entries()) {
      const saved = length.get(proposal.account, digest)?.length;
      if (saved === undefined) missing.push(index);
      else if (saved !== chunkLength(proposal, index))
        throw Error('Stored catalog chunk length differs from the proposal.');
    }
    return missing;
  }

  private prepare(binding: Binding): number[] {
    this.maintenance();
    return this.transaction('BEGIN IMMEDIATE', () => {
      const { proposal, manifest } = binding;
      const { account, id, chunks } = proposal;
      if (this.replay(binding)) return [];
      if (!this.matchesBase(this.current(account), proposal))
        throw Error('Catalog proposal base is stale.');
      this.expire(account);
      if (this.stage(binding)) {
        this.touch(proposal);
      } else {
        const count = this.db
          .prepare(
            'SELECT count(*) AS total FROM catalog_uploads WHERE account = ?',
          )
          .get(account)?.total as number;
        if (count >= MAX_UPLOADS)
          throw Error('Catalog has too many staged uploads.');
        this.db
          .prepare('INSERT INTO catalog_uploads VALUES (?, ?, ?, ?, ?)')
          .run(
            account,
            id,
            manifest,
            randomUUID(),
            Date.now() + UPLOAD_IDLE_MS,
          );
        const ref = this.db.prepare(
          'INSERT INTO catalog_refs VALUES (?, ?, ?)',
        );
        for (const digest of new Set(chunks)) ref.run(account, id, digest);
      }
      return this.missingChunks(proposal);
    });
  }

  private async put(
    binding: Binding,
    index: number,
    bytes: Uint8Array,
  ): Promise<void> {
    const { proposal } = binding;
    const { account, chunks } = proposal;
    const length = chunkLength(proposal, index);
    if (!(bytes instanceof Uint8Array) || bytes.length !== length)
      throw Error('Invalid catalog chunk length.');
    const body = Uint8Array.from(bytes);
    const digest = chunks[index];
    if ((await chunkDigest(body)) !== digest)
      throw Error('Catalog chunk digest differs.');

    this.transaction('BEGIN IMMEDIATE', () => {
      if (this.replay(binding)) return;
      if (!this.matchesBase(this.current(account), proposal))
        throw Error('Catalog proposal base is stale.');
      this.requireLiveStage(binding);
      this.db
        .prepare(
          'INSERT INTO catalog_chunks VALUES (?, ?, ?) ON CONFLICT (account, digest) DO NOTHING',
        )
        .run(account, digest, body);
      this.touch(proposal);
    });
    this.maintenance(account);
  }

  private publication(binding: Binding): PublishResult | ProofRead {
    return this.transaction('BEGIN', () => {
      const { proposal } = binding;
      const { account, size } = proposal;
      const receipt = this.replay(binding);
      if (receipt) return { status: 'accepted', head: receipt };
      const head = this.current(account);
      if (!this.matchesBase(head, proposal)) return { status: 'stale', head };
      const { lease } = this.requireLiveStage(binding);
      if (this.missingChunks(proposal).length)
        throw Error('Catalog upload is incomplete.');
      if (
        this.activePublishes >= MAX_ACTIVE_PUBLISHES ||
        this.activeWireBytes + size > MAX_WIRE_BYTES
      )
        throw Error('Catalog validation is busy. Try again.');
      const previous = this.db
        .prepare('SELECT proof FROM catalog_heads WHERE account = ?')
        .get(account)?.proof as string | undefined;
      return {
        status: 'validate',
        first: this.readChunk(proposal, 0),
        previous,
        lease,
      };
    });
  }

  private async publish(binding: Binding): Promise<PublishResult> {
    const pending = this.publication(binding);
    if (pending.status !== 'validate') return pending;
    this.activePublishes++;
    this.activeWireBytes += binding.proposal.size;
    try {
      return await this.validateAndCommit(binding, pending);
    } finally {
      this.activePublishes--;
      this.activeWireBytes -= binding.proposal.size;
    }
  }

  // Digest addresses are immutable. Read one block at a time outside the
  // write transaction. A concurrent expiry or publication must still pass
  // the exact lease and revision check before any pointer can change.
  private *payload(proposal: Proposal, first: Uint8Array) {
    yield first;
    for (let i = 1; i < proposal.chunks.length; i++) {
      let block: Uint8Array;
      try {
        block = this.readChunk(proposal, i);
      } catch (cause) {
        throw new PayloadReadError('Cannot read the staged block.', { cause });
      }
      if (
        createHash('sha256').update(block).digest('hex') !== proposal.chunks[i]
      )
        throw Error('Stored catalog chunk digest differs.');
      yield block;
    }
  }

  private async validateAndCommit(
    binding: Binding,
    pending: ProofRead,
  ): Promise<PublishResult> {
    const { proposal, manifest, fingerprint } = binding;
    const { account, id, library, base, chunks } = proposal;
    const { first, previous, lease } = pending;
    if ((await chunkDigest(first)) !== chunks[0])
      throw Error('Stored catalog chunk digest differs.');
    let bytes: number;
    let proof: string | undefined;
    try {
      const data = validatePublication(this.payload(proposal, first), library);
      bytes = data.bytes;
      if (bytes <= ALLOWANCE) proof = nextProof(data, previous);
    } catch (error) {
      // Invalid bytes cannot be repaired by retrying an immutable upload.
      const race = this.transaction<PublishResult | undefined>(
        'BEGIN IMMEDIATE',
        () => {
          const receipt = this.replay(binding);
          if (receipt) return { status: 'accepted', head: receipt };
          const head = this.current(account);
          if (!this.matchesBase(head, proposal))
            return { status: 'stale', head };
          if (!(error instanceof PayloadReadError))
            this.discard(proposal, lease);
        },
      );
      if (race) return race;
      this.maintenance(account);
      throw error;
    }
    const result = this.transaction<PublishResult>('BEGIN IMMEDIATE', () => {
      const replay = this.replay(binding);
      if (replay) return { status: 'accepted', head: replay };
      const current = this.current(account);
      if (!this.matchesBase(current, proposal))
        return { status: 'stale', head: current };
      if (this.requireLiveStage(binding).lease !== lease)
        throw Error(
          'Catalog upload changed while its contents were validated.',
        );
      if (proof === undefined) {
        this.discard(proposal, lease);
        return { status: 'full', head: current };
      }
      const revision = base + 1;
      if (!Number.isSafeInteger(revision))
        throw Error('Catalog revision limit exceeded.');
      const swapped = this.db
        .prepare(
          `
        INSERT INTO catalog_heads VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account) DO UPDATE SET
          id = excluded.id, revision = excluded.revision, bytes = excluded.bytes,
          manifest = excluded.manifest, proof = excluded.proof
        WHERE catalog_heads.revision = ? AND catalog_heads.library = excluded.library
      `,
        )
        .run(account, id, library, revision, bytes, manifest, proof, base);
      if (swapped.changes !== 1)
        throw Error('Catalog head changed before publication.');
      this.db
        .prepare('INSERT INTO catalog_receipts VALUES (?, ?, ?, ?, ?)')
        .run(account, id, fingerprint, revision, bytes);
      this.db
        .prepare('DELETE FROM catalog_uploads WHERE account = ?')
        .run(account);
      this.queueUnreferencedChunks(account);
      return { status: 'accepted', head: { ...proposal, revision, bytes } };
    });
    if (result.status !== 'stale') this.maintenance(account);
    return result;
  }

  private readChunk(proposal: Proposal, index: number): Uint8Array {
    const length = chunkLength(proposal, index);
    const chunk = this.db
      .prepare(
        'SELECT body FROM catalog_chunks WHERE account = ? AND digest = ?',
      )
      .get(proposal.account, proposal.chunks[index])?.body;
    if (!(chunk instanceof Uint8Array) || chunk.length !== length)
      throw Error('Catalog chunk is missing or has the wrong length.');
    return chunk;
  }

  private get(account: string, head: Head, index: number): Uint8Array {
    validateHead(head, account);
    const { revision, bytes, ...proposal } = head;
    const binding = bind(proposal, account);
    return this.transaction('BEGIN', () => {
      const current = this.current(account);
      if (!current || current.revision !== revision || current.bytes !== bytes)
        throw Error('Catalog head changed before download.');
      const {
        revision: _revision,
        bytes: _bytes,
        ...currentProposal
      } = current;
      if (JSON.stringify(currentProposal) !== binding.manifest)
        throw Error('Catalog download does not match the current head.');
      return this.readChunk(binding.proposal, index);
    });
  }
}
