import type { CatalogDatabase } from './database';
import { fields, integer } from './transfer-validation';
import {
  validateProposal,
  type CatalogPort,
  type Proposal,
} from './cloud-protocol';

const key = 'catalog-abandoned-maintenance-v1';
const maxRecords = 8;
export const catalogCleanupBudget = 1500;

interface Abandoned {
  proposal: Proposal;
  retired: number;
}
interface Queue {
  key: typeof key;
  account: string;
  uploads: Abandoned[];
}
const queue = (db: CatalogDatabase) => db.table<Queue, string>('manifest');

async function readQueue(
  db: CatalogDatabase,
  account: string,
): Promise<Queue | undefined> {
  const row = await queue(db).get(key);
  if (!row) return { key, account, uploads: [] };
  if (
    !fields(row, ['key', 'account', 'uploads']) ||
    row.key !== key ||
    row.account !== account ||
    !Array.isArray(row.uploads) ||
    row.uploads.length > maxRecords
  )
    return;
  const seen = new Set<string>();
  for (const upload of row.uploads) {
    if (!fields(upload, ['proposal', 'retired'])) return;
    try {
      validateProposal(upload.proposal, account);
    } catch {
      return;
    }
    const { proposal, retired } = upload;
    if (
      !integer(retired) ||
      retired >= proposal.chunks.length ||
      seen.has(proposal.id)
    )
      return;
    seen.add(proposal.id);
  }
  return row;
}

// The one-time transfer never retires prior publications or assumes that
// a missing next slot settles an outstanding upload.
export async function verifyNoAbandonedUploads(
  db: CatalogDatabase,
  account: string,
) {
  if ((await readQueue(db, account))?.uploads.length !== 0)
    throw Error('Resolve pending sync before transferring notes.');
}

// This runs in the transaction that drops the pending ledger entry and its
// local blocks. The record contains only the proposal's transport metadata.
export async function rememberAbandonedUpload(
  db: CatalogDatabase,
  proposal: Proposal,
) {
  const row = await readQueue(db, proposal.account);
  // Keep the budget bounded without blocking a local replacement or evicting
  // unresolved records. Normal sync and maintenance can continue at capacity.
  if (!row || row.uploads.length === maxRecords) return;
  row.uploads.push({ proposal, retired: 0 });
  await queue(db).put(row);
}

export async function retireAbandonedUploads(
  db: CatalogDatabase,
  account: string,
  confirmedRevision: number,
  retire: NonNullable<CatalogPort['retireAbandoned']>,
  owner: AbortSignal,
) {
  try {
    const row = await readQueue(db, account);
    if (!row) return;
    const upload = row.uploads.find(
      ({ proposal }) => proposal.base < confirmedRevision,
    );
    if (!upload) return;
    const { proposal, retired } = upload;
    const signal = AbortSignal.any([
      owner,
      AbortSignal.timeout(catalogCleanupBudget),
    ]);
    const next = await retire(proposal, retired, signal).catch(() => retired);
    if (next === retired && row.uploads.length === 1) return;
    await db.transaction('rw', queue(db), async () => {
      owner.throwIfAborted();
      const current = await readQueue(db, account);
      if (!current) return;
      const i = current.uploads.findIndex(
        ({ proposal: p, retired: done }) =>
          p.id === proposal.id && done === retired,
      );
      if (i === -1) return;
      current.uploads.splice(i, 1);
      if (next !== null) current.uploads.push({ proposal, retired: next });
      if (current.uploads.length) await queue(db).put(current);
      else await queue(db).delete(key);
    });
  } catch {
    // Keep the record for another confirmed pass. An unavailable cleanup
    // request does not change the result of ordinary synchronization.
    owner.throwIfAborted();
  }
}
