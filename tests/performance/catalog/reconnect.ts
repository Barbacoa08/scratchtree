// Synthetic outbound experiment. A second disposable catalog stands in for
// an independent device. There is no network or Dexie Cloud acknowledgement.
import { canonicalJson } from '../../../src/lib/sync/intents';
import {
  CatalogDatabase,
  exactKey,
  matchesSource,
  type Manifest,
  type Profile,
  type Receipt,
} from '../../../src/lib/catalog/database';
import { executable } from '../../../src/lib/catalog/structure-receipt';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { stageLibrary, type LibraryInput } from './transfer';
import { completion, verifyJournal, verifyWitness } from './transfer-journal';
import { params, profile, uuid, workload } from './workload';

export interface Link {
  localEpoch: string;
  peerEpoch: string;
  profile: Profile;
  // Synthetic last common checkpoint, supplied independently of receipt times.
  historyAt: number;
}
interface Options {
  batch?: number;
  afterAdmission?: (through: number) => Promise<void>;
}
const historyWindow = 90 * 86_400_000;
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
function safeHistory(link: Link) {
  const age = Date.now() - link.historyAt;
  check(
    Number.isSafeInteger(age) && age >= 0 && age <= historyWindow,
    'Unsafe history. Retain the queue for a full comparison.',
  );
}
async function bound(db: CatalogDatabase, link: Link, epoch: string) {
  safeHistory(link);
  const session = await CatalogSession.open(db, link.profile);
  check(session.bound.epoch === epoch, 'Changed catalog epoch.');
  check(!session.interrupted, 'Interrupted capture or edit needs recovery.');
  return session;
}

async function readBatch(
  db: CatalogDatabase,
  link: Link,
  snapshot: Manifest,
  count: number,
) {
  const { epoch, sequence, pending } = snapshot;
  return db.transaction(
    'r',
    [db.manifest, db.receipts, db.holds, db.headers],
    async () => {
      const m = (await bound(db, link, epoch)).info;
      check(
        m.revision === snapshot.revision &&
          m.pending === pending &&
          m.sequence === sequence &&
          canonicalJson(m.confirmed) === canonicalJson(snapshot.confirmed),
        'Local catalog changed.',
      );
      const first = sequence - pending + 1;
      const receipts = await db.receipts
        .where('[epoch+sequence]')
        .between([epoch, first], [epoch, first + count - 1], true, true)
        .toArray();
      check(receipts.length === count, 'Incomplete pending sequence.');
      const changes = receipts.map((r, i) => completion(r, m, first + i));
      const headers = await db.headers.bulkGet(
        changes.map((c) => [epoch, exactKey(c.id)]),
      );
      for (const [i, change] of changes.entries()) {
        const h = headers[i];
        check(
          h &&
            h.id === change.id &&
            h.done === change.done &&
            h.version === receipts[i].result.revision,
          'Local outcome changed.',
        );
      }
      return receipts;
    },
  );
}

// Commit through the real catalog writer, preserving operation ID and time.
// Rebind the command to the peer generation only within the pinned pair.
// A lost reply is resolved against the original peer receipt on retry.
async function admit(peer: CatalogDatabase, link: Link, rows: Receipt[]) {
  await peer.transaction('rw', peer.tables, async () => {
    const session = await bound(peer, link, link.peerEpoch);
    const prior = await peer.receipts.bulkGet(
      rows.map((r) => [link.peerEpoch, r.id]),
    );
    for (const [i, row] of rows.entries()) {
      if (prior[i]) {
        verifyWitness(session.bound, row, prior[i]);
        continue;
      }
      check(
        executable(row.command),
        'Local proof cannot be replayed on a peer.',
      );
      await session.commit({ ...row.command, bound: session.bound });
    }
  });
}

async function verifyPeer(peer: CatalogDatabase, link: Link, rows: Receipt[]) {
  return peer.transaction(
    'r',
    [
      peer.manifest,
      peer.holds,
      peer.receipts,
      peer.headers,
      peer.sources,
      peer.tombstones,
    ],
    async () => {
      const epoch = link.peerEpoch;
      const session = await bound(peer, link, epoch);
      const keys = rows.map(({ command }): [string, string] => {
        check(command.change.kind === 'done', 'Expected completion.');
        return [epoch, exactKey(command.change.id)];
      });
      const [witnesses, headers, sources, purged] = await Promise.all([
        peer.receipts.bulkGet(rows.map((r) => [epoch, r.id])),
        peer.headers.bulkGet(keys),
        peer.sources.bulkGet(keys),
        peer.tombstones.bulkGet(keys),
      ]);
      return rows.map((row, i) => {
        const witness = witnesses[i],
          h = headers[i],
          source = sources[i];
        verifyWitness(session.bound, row, witness);
        const change = row.command.change;
        check(
          change.kind === 'done' &&
            !purged[i] &&
            h &&
            h.id === change.id &&
            h.done === change.done &&
            h.version >= witness.result.revision &&
            h.version <= session.bound.revision &&
            source &&
            source.id === change.id &&
            matchesSource(h, source.version),
          'Peer outcome changed.',
        );
        return {
          witness,
          observedRevision: session.bound.revision,
          outcomeVersion: h.version,
          done: h.done,
        };
      });
    },
  );
}

async function acknowledge(
  db: CatalogDatabase,
  link: Link,
  before: Manifest,
  rows: Receipt[],
  proofs: NonNullable<Receipt['confirmation']>[],
) {
  return db.transaction(
    'rw',
    [db.manifest, db.receipts, db.holds],
    async () => {
      const m = (await bound(db, link, link.localEpoch)).info;
      check(
        m.revision === before.revision &&
          m.pending === before.pending &&
          canonicalJson(m.confirmed) === canonicalJson(before.confirmed) &&
          m.sequence === before.sequence,
        'Local catalog changed.',
      );
      const current = await db.receipts.bulkGet(
        rows.map((r) => [m.epoch, r.id]),
      );
      check(
        rows.every(
          (row, i) => canonicalJson(row) === canonicalJson(current[i]),
        ),
        'Pending operations changed.',
      );
      const previous = m.confirmed
        ? await db.receipts
            .where('[epoch+sequence]')
            .equals([m.epoch, m.confirmed.through])
            .first()
        : undefined;
      check(
        !m.confirmed || previous?.confirmation,
        'Missing prior confirmation.',
      );
      let last = previous?.confirmation?.witness.sequence ?? 0;
      for (const proof of proofs) {
        check(proof.witness.sequence > last, 'Out-of-order peer witness.');
        last = proof.witness.sequence;
      }
      await db.receipts.bulkPut(
        rows.map((row, i) => ({ ...row, confirmation: proofs[i] })),
      );
      m.pending -= rows.length;
      m.confirmed = {
        through: rows[rows.length - 1].sequence,
        peerEpoch: link.peerEpoch,
      };
      // Invalidate older open sessions, including their cached pending count.
      m.revision++;
      check(Number.isSafeInteger(m.revision), 'Invalid confirmation revision.');
      await db.manifest.put(m);
      return m;
    },
  );
}

export async function reconnect(
  local: CatalogDatabase,
  peer: CatalogDatabase,
  binding: Link,
  options: Options = {},
) {
  const link = structuredClone(binding),
    batch = options.batch ?? 64;
  check(
    local.name !== peer.name &&
      link.localEpoch !== link.peerEpoch &&
      link.profile.kind === 'offline',
    'Independent offline catalogs required.',
  );
  check(
    Number.isInteger(batch) && batch >= 1 && batch <= 128,
    'Invalid batch size.',
  );
  const start = performance.now();
  let m = await local.transaction(
    'r',
    [local.manifest, local.holds, local.receipts, local.headers],
    async () => {
      const active = (await bound(local, link, link.localEpoch)).info;
      check(
        !active.confirmed || active.confirmed.peerEpoch === link.peerEpoch,
        'Changed peer epoch.',
      );
      await verifyJournal(local, active);
      return active;
    },
  );
  await bound(peer, link, link.peerEpoch);
  const initial = m.pending;
  let longestBatchMs = 0,
    batches = 0;
  while (m.pending) {
    const t = performance.now();
    const rows = await readBatch(local, link, m, Math.min(batch, m.pending));
    await admit(peer, link, rows);
    await options.afterAdmission?.(rows[rows.length - 1].sequence);
    const proofs = await verifyPeer(peer, link, rows);
    m = await acknowledge(local, link, m, rows, proofs);
    longestBatchMs = Math.max(longestBatchMs, performance.now() - t);
    batches++;
    if (m.pending) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return {
    confirmed: initial,
    pending: m.pending,
    elapsedMs: performance.now() - start,
    batches,
    longestBatchMs,
  };
}

// Regenerate only the affected subtree from the independent pre-queue
// generator. Neither the edited rows nor their device-local drafts seed it.
async function* affected(scale: number, at: number) {
  const { Q } = params(scale);
  for await (const item of workload(scale, at).items) {
    if (item.id === uuid(0) || item.parentId === uuid(0)) yield item;
    if (item.id === uuid(499 + Q)) return;
  }
}
export async function trialReconnect(db: CatalogDatabase, scale: number) {
  const { Q, N } = params(scale);
  const m = (await CatalogSession.open(db, profile)).info;
  check(
    m.sequence === Q && m.pending === Q && m.items === N,
    'Expected a fresh trial.',
  );
  const first = await db.receipts
    .where('[epoch+sequence]')
    .equals([m.epoch, 1])
    .first();
  check(first, 'Missing first operation.');
  const at = first.command.at + N - 500;
  const peer = new CatalogDatabase(
    'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
  );
  try {
    const input: LibraryInput = {
      items: affected(scale, at),
      drafts: [],
      purgedIds: [],
      undoDeleteIds: [],
    };
    const started = performance.now();
    const baseline = await stageLibrary(peer, profile, input, null);
    const setupMs = performance.now() - started;
    const link = {
      profile,
      historyAt: at,
      localEpoch: m.epoch,
      peerEpoch: baseline.epoch,
    };
    let last = performance.now(),
      timerTicks = 0,
      largestTimerGapMs = 0;
    const observe = () => {
      const now = performance.now();
      largestTimerGapMs = Math.max(largestTimerGapMs, now - last);
      last = now;
    };
    const ticker = setInterval(() => {
      timerTicks++;
      observe();
    }, 16);
    const result = await reconnect(db, peer, link).finally(() => {
      clearInterval(ticker);
      observe();
    });
    const reopened = (await CatalogSession.open(db, profile)).info;
    check(
      !reopened.pending &&
        (await db.receipts.count()) === Q &&
        (await peer.receipts.count()) === Q,
      'Incomplete trial.',
    );
    return {
      ...result,
      setupMs,
      peerNotes: baseline.items,
      timerTicks,
      largestTimerGapMs,
    };
  } finally {
    await peer.delete();
  }
}
