import { randomUUID } from 'node:crypto';
import { groupRowId } from '../../src/lib/sync/group-metadata';
import { libraryIdForUser } from '../../src/lib/sync/intents';
import {
  accountKey,
  cloudRetentionDuration,
  type StrongStore,
} from './service';

const tables = ['notes', 'orders', 'purges', 'witnesses', 'libraries'] as const;
const leaseDuration = 5 * 60_000;
const maxRowsPerRun = 100;
const maxManifestRows = 100_000;
type Table = (typeof tables)[number];

export interface RetirementTarget {
  database: string;
  subject: string;
  accountKey: string;
  libraryId: string;
}
export type ErasureRow = {
  owner: string;
  realmId: string;
  table: Table;
  epoch: string;
  id: string;
};
export interface RetentionEvidence {
  state:
    | 'expired'
    | 'paid'
    | 'trial'
    | 'grace'
    | 'lifetime'
    | 'checking-renewal'
    | 'setup';
  effectiveExpiry: number | null;
  observedAt: number;
  version: number;
  billing: 'closed' | 'none' | 'ambiguous';
}
interface Inventory {
  /** The adapter confirms all known replicas and all pages of all five tables were covered. */
  complete: boolean;
  rows: ErasureRow[];
}
interface Inspection {
  target: RetirementTarget;
  cloud: { inventory(target: RetirementTarget): Promise<Inventory> };
}
interface Receipt {
  accountKey: string;
  libraryId: string;
  cutoff: number;
  verifiedAt: number;
  generations: number;
  retiredEpochs: string[];
}
interface Retirement extends Inspection {
  store: StrongStore;
  authority: {
    evidence(target: RetirementTarget): Promise<RetentionEvidence>;
    /** Compare the exact entitlement version and serialize renewal, checkout, and retirement. */
    claim(
      target: RetirementTarget,
      version: number,
      jobId: string,
    ): Promise<boolean>;
    holds(target: RetirementTarget, jobId: string): Promise<boolean>;
    /** Record the receipt idempotently while keeping retired generations fenced. */
    finish(
      target: RetirementTarget,
      jobId: string,
      receipt: Receipt,
    ): Promise<boolean>;
  };
  cloud: Inspection['cloud'] & {
    /** Attest that this exact private realm and prior transport sessions are blocked throughout retirement. */
    verifyFence(target: RetirementTarget, jobId: string): Promise<boolean>;
    /** Remove the exact owner, realm, table, and primary key under the durable fence. */
    remove(
      target: RetirementTarget,
      row: ErasureRow,
      jobId: string,
    ): Promise<void>;
  };
  now?: () => number;
}
interface Job {
  id: string;
  manifest?: ErasureRow[];
  next: number;
  pendingReceipt?: Receipt;
  receipt?: Receipt;
  lease?: { owner: string; until: number };
}

async function validateTarget(target: RetirementTarget) {
  if (
    !/^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(target.database) ||
    target.database === 'https://z9hvfxrwq.dexie.cloud' ||
    !target.subject ||
    target.subject.length > 512 ||
    target.accountKey !== accountKey(target.database, target.subject) ||
    target.libraryId !== (await libraryIdForUser(target.subject))
  )
    throw Error(
      'Retention target does not match the exact disposable account.',
    );
}
const safeKey = (key: unknown, limit: number) =>
  typeof key === 'string' && key.length > 0 && Buffer.byteLength(key) <= limit;
const primary = (row: ErasureRow) =>
  JSON.stringify(
    row.table === 'libraries' || row.table === 'witnesses'
      ? [row.table, row.id]
      : [row.table, row.epoch, row.id],
  );
const signature = (row: ErasureRow) =>
  JSON.stringify([row.table, row.epoch, row.id]);

async function completeInventory(options: Inspection) {
  const { target } = options;
  const current = await options.cloud.inventory(target);
  if (!current.complete || current.rows.length > maxManifestRows)
    throw Error(
      'Retention inventory could not prove every private generation.',
    );
  const seen = new Set<string>();
  for (const row of current.rows) {
    if (
      row.owner !== target.subject ||
      row.realmId !== target.subject ||
      !tables.includes(row.table) ||
      !safeKey(row.id, 512) ||
      !safeKey(row.epoch, 128) ||
      (row.table === 'libraries' &&
        row.id !== target.libraryId &&
        row.id !== groupRowId(row.epoch))
    )
      throw Error('A row falls outside the exact private library.');
    const id = primary(row);
    if (seen.has(id))
      throw Error('Duplicate library row in the retention inventory.');
    seen.add(id);
  }
  return current.rows
    .map(({ table, epoch, id, owner, realmId }) => ({
      table,
      epoch,
      id,
      owner,
      realmId,
    }))
    .sort(
      (a, b) =>
        tables.indexOf(a.table) - tables.indexOf(b.table) ||
        Number(a.id === target.libraryId) - Number(b.id === target.libraryId) ||
        (a.epoch < b.epoch ? -1 : a.epoch > b.epoch ? 1 : 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}

/** Expose counts only. This read-only rehearsal does not claim or fence accounts. */
export async function inspectRetainedLibrary(options: Inspection) {
  await validateTarget(options.target);
  const inventory = await completeInventory(options);
  const rows = { notes: 0, orders: 0, purges: 0, witnesses: 0, libraries: 0 };
  for (const row of inventory) rows[row.table]++;
  return { generations: new Set(inventory.map((row) => row.epoch)).size, rows };
}

function validExpiry(evidence: RetentionEvidence, now: number) {
  const expiry = evidence.effectiveExpiry;
  return (
    evidence.state === 'expired' &&
    (evidence.billing === 'closed' || evidence.billing === 'none') &&
    expiry !== null &&
    Number.isFinite(expiry) &&
    expiry + cloudRetentionDuration <= now &&
    evidence.observedAt <= now &&
    evidence.observedAt >= now - 60_000
  );
}

/** The deployed account service has no destructive retention adapter. */
export async function retireCloudCopy(options: Retirement) {
  const { target, authority, cloud, store } = options;
  await validateTarget(target);
  const now = options.now ?? Date.now;
  const startedAt = now();
  const evidence = await authority.evidence(target);
  const expiry = evidence.effectiveExpiry;
  if (expiry === null || !Number.isFinite(expiry)) return 'held';
  const cutoff = expiry + cloudRetentionDuration;
  const path = `jobs/retention/${target.accountKey}/${cutoff}`;
  const saved = await store.read(path);
  let job = (saved?.value ?? { id: randomUUID(), next: 0 }) as Job;
  if (job.receipt) return 'erased';
  if (job.lease && job.lease.until > startedAt) return 'busy';
  if (
    !job.pendingReceipt &&
    (!validExpiry(evidence, startedAt) ||
      !(await cloud.verifyFence(target, job.id)))
  )
    return 'held';
  const lease = { owner: randomUUID(), until: startedAt + leaseDuration };
  job = { ...job, lease };
  if (!(await store.write(path, job, saved?.etag ?? null))) return 'busy';

  async function persist(next: Job) {
    const current = await store.read(path);
    if (!current || (current.value as Job).lease?.owner !== lease.owner)
      throw Error('The retention worker lease changed.');
    if (!(await store.write(path, next, current.etag)))
      throw Error('The retention worker checkpoint changed.');
    job = next;
  }
  async function mayErase() {
    if (now() >= lease.until - 15_000) return false;
    if (
      !(await authority.holds(target, job.id)) ||
      !(await cloud.verifyFence(target, job.id))
    )
      return false;
    const current = await store.read(path);
    return (
      now() < lease.until - 15_000 &&
      (current?.value as Job | undefined)?.lease?.owner === lease.owner
    );
  }
  async function finish(receipt: Receipt) {
    if (!(await authority.finish(target, job.id, receipt))) return 'held';
    await persist({ id: job.id, next: job.next, receipt });
    return 'erased';
  }

  try {
    if (job.pendingReceipt) return await finish(job.pendingReceipt);
    const fresh = await authority.evidence(target);
    if (
      !validExpiry(fresh, now()) ||
      fresh.effectiveExpiry !== expiry ||
      !(await authority.claim(target, fresh.version, job.id)) ||
      !(await mayErase())
    )
      return 'held';
    const actual = await completeInventory(options);
    // An absent pointer without a captured manifest has multiple meanings. Only
    // an interrupted job can continue with its retained original generation proof.
    if (
      !job.manifest &&
      !actual.some(
        (row) => row.table === 'libraries' && row.id === target.libraryId,
      )
    )
      return 'held';
    const manifest = job.manifest ?? actual;
    if (!job.manifest) await persist({ ...job, manifest });
    const remaining = new Set(manifest.slice(job.next).map(signature));
    const present = new Set(actual.map(signature));
    if ([...present].some((row) => !remaining.has(row)))
      throw Error('The private library changed after the erasure inventory.');
    const end = Math.min(job.next + maxRowsPerRun, manifest.length);
    for (let index = job.next; index < end; index++) {
      const row = manifest[index];
      if (!(await mayErase())) return 'held';
      if (present.has(signature(row))) await cloud.remove(target, row, job.id);
      await persist({ ...job, next: index + 1 });
    }
    if (job.next < manifest.length) return 'partial';
    if (!(await mayErase())) return 'held';
    if ((await completeInventory(options)).length !== 0)
      throw Error('Cloud erasure could not be verified.');
    if (!(await mayErase())) return 'held';
    const retiredEpochs = [...new Set(manifest.map((row) => row.epoch))].sort();
    const receipt = {
      accountKey: target.accountKey,
      libraryId: target.libraryId,
      cutoff,
      verifiedAt: now(),
      generations: retiredEpochs.length,
      retiredEpochs,
    };
    await persist({
      id: job.id,
      next: job.next,
      pendingReceipt: receipt,
      lease,
    });
    return await finish(receipt);
  } finally {
    if (job.lease?.owner === lease.owner)
      await persist({ ...job, lease: undefined });
  }
}
