import type { CatalogDatabase, Manifest } from './database';
import { check, fields, integer } from './transfer-validation';
import { canonicalJson } from '../sync/intents';
import { verifyManifest } from './session';
import {
  CHUNK_BYTES,
  chunkDigest,
  decodeShared,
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

export function segment(bytes: Uint8Array, index: number) {
  return bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
}

export async function freeze(
  account: string,
  library: string,
  base: number,
  data: SharedCatalog,
): Promise<Frozen> {
  validateShared(data, library);
  const bytes = encodeShared(data),
    chunks: string[] = [];
  for (let i = 0; i * CHUNK_BYTES < bytes.length; i++)
    chunks.push(await chunkDigest(segment(bytes, i)));
  const proposal = {
    account,
    library,
    base,
    id: crypto.randomUUID(),
    size: bytes.length,
    chunks,
  };
  validateProposal(proposal, account);
  return { proposal, bytes };
}

export async function assemble(
  p: Proposal,
  read: (i: number) => Promise<Uint8Array>,
) {
  const bytes = new Uint8Array(p.size);
  for (const [i, hash] of p.chunks.entries()) {
    const block = await read(i);
    check(
      block.length === segment(bytes, i).length &&
        (await chunkDigest(block)) === hash,
      'Invalid catalog block.',
    );
    bytes.set(block, i * CHUNK_BYTES);
  }
  const data = decodeShared(bytes, p.library);
  if ('bytes' in p)
    check(
      validateShared(data, p.library) === p.bytes,
      'Storage confirmation disagrees.',
    );
  return { data, bytes };
}

export async function stored(db: CatalogDatabase, p: Proposal) {
  return assemble(p, async (i) => {
    const row = await blocks(db).get(part(p, i));
    check(row?.bytes instanceof Uint8Array, 'Incomplete catalog journal.');
    return row.bytes;
  });
}

export async function activeCatalog(db: CatalogDatabase) {
  const m = await db.manifest.get('active');
  verifyManifest(m, { kind: 'local' });
  check(
    !(await db.holds.where('epoch').equals(m.epoch).count()),
    'A note is still being saved.',
  );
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
    fields(l, ['key', 'account', 'epoch', 'stamp', 'baseline', 'pending']) &&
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
): Ledger {
  return {
    key,
    account,
    epoch: m.epoch,
    stamp: crypto.randomUUID(),
    baseline,
    pending,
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
        bytes: segment(bytes, i).slice(),
      })),
    );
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
) {
  return db.transaction('rw', [db.manifest, db.holds], async () => {
    const active = await activeCatalog(db);
    check(
      equal(active, expected) && after.epoch === active.epoch,
      'Local notes changed.',
    );
    await replaceLedger(db, before, after, signal, write);
  });
}
