import type { CatalogDatabase, Manifest } from './database';
import { check, fields, integer } from './transfer-validation';
import { canonicalJson } from '../sync/intents';
import { verifyManifest } from './session';
import { rememberAbandonedUpload } from './cloud-abandoned';
import {
  CHUNK_BYTES,
  partStart,
  partEnd,
  chunkDigest,
  decodeSnapshot,
  encodeShared,
  validateHead,
  validateProposal,
  validateShared,
  type Head,
  type Proposal,
  type SharedCatalog,
} from './cloud-protocol';

// This ledger never leaves the device. The active catalog remains editable
// while a frozen upload is pending, including through sign-out and restart.
const key = 'catalog-account-v1';
export interface Ledger {
  key: typeof key;
  account: string;
  epoch: string;
  stamp: string;
  baseline: Head | null;
  pending: Proposal | null;
  replacing?: true;
  // A local restore may have superseded a still-unresolved publication.
  priorUpload?: true;
  // A cleanup proposal was never written into the local notes. Its accepted
  // result must still arrive through a normal incoming reconciliation.
  maintenanceRevision?: number;
  retireOnCancellation?: true;
}
export interface Frozen {
  proposal: Proposal;
  bytes: Uint8Array;
}
const ledgers = (db: CatalogDatabase) => db.table<Ledger, string>('manifest');
const blocks = (db: CatalogDatabase) =>
  db.table<{ key: string; bytes: Uint8Array }, string>('manifest');
const part = (p: Proposal, i: number) => key + ':' + p.id + ':' + i;
export const equal = (a: unknown, b: unknown) =>
  canonicalJson(a) === canonicalJson(b);

// Local commands advance sequence. Incoming writes advance incomingRevision.
// Check the other manifest fields as well, allowing only draft accounting
// to move without either saved-content marker.
export function sameSavedCatalog(expected: Manifest, active: Manifest) {
  return active.revision > expected.revision
    ? equal(active, {
        ...expected,
        revision: active.revision,
        drafts: active.drafts,
        draftBytes: active.draftBytes,
      })
    : equal(active, expected);
}

export class MaintenanceDraftChanged extends Error {}

export function segment(bytes: Uint8Array, index: number, p?: Proposal) {
  return p
    ? bytes.subarray(partStart(p, index), partEnd(p, index))
    : bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
}

// Preserve existing complete blocks on either side of an edit. A changed
// length then shifts offsets without invalidating the untouched suffix.
export function layout(bytes: Uint8Array, prior: Frozen): number[] {
  const { bytes: old, proposal: p } = prior;
  const n = bytes.length,
    limit = Math.min(n, old.length),
    delta = n - old.length;
  let prefix = 0,
    suffix = 0;
  while (prefix < limit && bytes[prefix] === old[prefix]) prefix++;
  while (
    suffix < limit - prefix &&
    bytes[n - 1 - suffix] === old[old.length - 1 - suffix]
  )
    suffix++;
  const ends: number[] = [];
  let first = 0,
    last = p.chunks.length;
  while (first < last && partEnd(p, first) <= prefix)
    ends.push(partEnd(p, first++));
  while (last > first && partStart(p, last - 1) >= old.length - suffix) last--;
  // The old final fragment cannot become a short interior block on append.
  if (
    first &&
    first === p.chunks.length &&
    n > old.length &&
    old.length - partStart(p, first - 1) < CHUNK_BYTES / 2
  )
    ends.pop();
  const start = ends.at(-1) ?? 0;
  let end = last === p.chunks.length ? n : partStart(p, last) + delta;
  if (end > start && end - start < CHUNK_BYTES / 2 && end < n)
    end = partEnd(p, last++) + delta;
  const count = Math.ceil((end - start) / CHUNK_BYTES);
  for (let i = 1; i <= count; i++)
    ends.push(start + Math.floor(((end - start) * i) / count));
  for (let i = last; i < p.chunks.length; i++) ends.push(partEnd(p, i) + delta);
  return ends;
}

export async function freeze(
  account: string,
  library: string,
  base: number,
  data: SharedCatalog,
  prior?: Frozen,
): Promise<Frozen & { sourceBytes: number }> {
  return freezeValidated(
    account,
    library,
    base,
    data,
    validateShared(data, library),
    prior,
  );
}

// For a direct saved snapshot, readLocal already checked every source,
// purge, group, and ordering constraint through TransferValidation.
// Never use this for a merge, replacement, or reduction projection.
export async function freezeValidated(
  account: string,
  library: string,
  base: number,
  data: SharedCatalog,
  sourceBytes: number,
  prior?: Frozen,
) {
  const bytes = encodeShared(data),
    chunks: string[] = [];
  const ends = prior ? layout(bytes, prior) : undefined;
  const proposal: Proposal = {
    ...(ends &&
    ends.some((end, i) => end !== Math.min((i + 1) * CHUNK_BYTES, bytes.length))
      ? { ends }
      : {}),
    account,
    library,
    base,
    id: crypto.randomUUID(),
    size: bytes.length,
    chunks,
  };
  const count = ends?.length ?? Math.ceil(bytes.length / CHUNK_BYTES);
  for (let i = 0; i < count; i++)
    chunks.push(await chunkDigest(segment(bytes, i, proposal)));
  validateProposal(proposal, account);
  return { proposal, bytes, sourceBytes };
}

type BlockReader = (i: number) => Promise<Uint8Array>;

// With an already validated snapshot, a second read only has to establish
// that each block still matches its position in the exact same proposal.
export async function verifyBlocks(
  p: Proposal,
  read: BlockReader,
  bytes?: Uint8Array,
) {
  for (const [i, hash] of p.chunks.entries()) {
    const block = await read(i);
    check(
      block.length === partEnd(p, i) - partStart(p, i) &&
        (await chunkDigest(block)) === hash,
      'Invalid catalog block.',
    );
    bytes?.set(block, partStart(p, i));
  }
}

export async function assemble(p: Proposal, read: BlockReader) {
  const bytes = new Uint8Array(p.size);
  await verifyBlocks(p, read, bytes);
  const { data, sourceBytes } = decodeSnapshot(bytes, p.library);
  if ('bytes' in p)
    check(sourceBytes === p.bytes, 'Storage confirmation disagrees.');
  return { data, bytes, sourceBytes };
}

export function journalReader(db: CatalogDatabase, p: Proposal): BlockReader {
  return async (i) => {
    const row = await blocks(db).get(part(p, i));
    check(row?.bytes instanceof Uint8Array, 'Incomplete catalog journal.');
    return row.bytes;
  };
}

export function stored(db: CatalogDatabase, p: Proposal) {
  return assemble(p, journalReader(db, p));
}

export async function availableCatalog(db: CatalogDatabase) {
  const m = await db.manifest.get('active');
  verifyManifest(m, { kind: 'local' });
  if (await db.holds.where('epoch').equals(m.epoch).count()) return;
  return m;
}

export async function activeCatalog(db: CatalogDatabase) {
  const m = await availableCatalog(db);
  check(m, 'A note is still being saved.');
  return m;
}
export async function readLedger(
  db: CatalogDatabase,
  account: string,
  m: Manifest,
) {
  const l = await ledgers(db).get(key);
  if (!l) return;
  check(
    fields(l, [
      'key',
      'account',
      'epoch',
      'stamp',
      'baseline',
      'pending',
      ...(Object.hasOwn(l, 'maintenanceRevision')
        ? ['maintenanceRevision']
        : []),
      ...(Object.hasOwn(l, 'retireOnCancellation')
        ? ['retireOnCancellation']
        : []),
      ...(Object.hasOwn(l, 'priorUpload') ? ['priorUpload'] : []),
      ...(Object.hasOwn(l, 'replacing') ? ['replacing'] : []),
    ]) &&
      (!Object.hasOwn(l, 'maintenanceRevision') ||
        (integer(l.maintenanceRevision) &&
          l.maintenanceRevision! <= m.revision &&
          l.baseline &&
          l.pending &&
          !l.priorUpload &&
          !l.replacing)) &&
      (!Object.hasOwn(l, 'retireOnCancellation') ||
        (l.retireOnCancellation === true &&
          l.maintenanceRevision !== undefined)) &&
      (!Object.hasOwn(l, 'priorUpload') ||
        (l.priorUpload === true && l.pending !== null)) &&
      (!Object.hasOwn(l, 'replacing') || l.replacing === true) &&
      l.key === key &&
      l.account === account &&
      l.epoch === m.epoch &&
      typeof l.stamp === 'string' &&
      !!l.stamp,
    'The signed-in account or library has changed.',
  );
  if (l.baseline !== null) validateHead(l.baseline, account);
  if (l.pending !== null) {
    validateProposal(l.pending, account);
    check(
      l.pending.base === (l.baseline?.revision ?? 0) &&
        (!l.baseline ||
          (l.pending.library === l.baseline.library &&
            l.pending.id !== l.baseline.id)),
    );
  }
  return l;
}
export function updateLedger(
  account: string,
  m: Manifest,
  baseline: Head | null,
  pending: Proposal | null,
  replacing = false,
): Ledger {
  return {
    key,
    account,
    epoch: m.epoch,
    stamp: crypto.randomUUID(),
    baseline,
    pending,
    ...(replacing && { replacing: true as const }),
  };
}

// Called inside the generation activation transaction or a short independent
// local commit. Never wait on a network request while a Dexie transaction is open.
export async function replaceLedger(
  db: CatalogDatabase,
  before: Ledger | undefined,
  after: Ledger,
  signal: AbortSignal,
  write?: Frozen,
  cancellation?: { cancelledMaintenance: true },
) {
  signal.throwIfAborted();
  const current = await ledgers(db).get(key);
  check(
    before ? current && equal(current, before) : !current,
    'The sync session changed.',
  );
  if (write) {
    const { proposal: p, bytes } = write;
    check(
      integer(p.size) &&
        bytes.length === p.size &&
        (p.id === after.pending?.id || p.id === after.baseline?.id),
    );
    await blocks(db).bulkPut(
      p.chunks.map((_, i) => ({
        key: part(p, i),
        bytes: segment(bytes, i, p).slice(),
      })),
    );
  }
  if (cancellation && before?.retireOnCancellation && before.pending) {
    check(before.pending.id !== after.pending?.id);
    await rememberAbandonedUpload(db, before.pending);
  }
  for (const old of [before?.baseline, before?.pending]) {
    if (old && old.id !== after.baseline?.id && old.id !== after.pending?.id)
      await blocks(db).bulkDelete(old.chunks.map((_, i) => part(old, i)));
  }
  await ledgers(db).put(after);
  signal.throwIfAborted();
}

export function saveLedger(
  db: CatalogDatabase,
  expected: Manifest,
  before: Ledger | undefined,
  after: Ledger,
  signal: AbortSignal,
  write?: Frozen,
  cancellation?: { cancelledMaintenance: true },
) {
  return db.transaction('rw', [db.manifest, db.holds], async () => {
    const active = await activeCatalog(db);
    check(
      sameSavedCatalog(expected, active) && after.epoch === active.epoch,
      'Local notes changed.',
    );
    if (after.maintenanceRevision !== undefined && !equal(active, expected)) {
      check(
        equal(before, await readLedger(db, after.account, active)),
        'The sync session changed.',
      );
      signal.throwIfAborted();
      throw new MaintenanceDraftChanged();
    }
    await replaceLedger(db, before, after, signal, write, cancellation);
  });
}
