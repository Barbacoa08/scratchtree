import {
  catalogSlotId,
  privateCatalogRow,
  validateCatalogSlot,
} from '../cloud-head';
import { libraryIdForUser } from '../../sync/intents';
import { guardMaintenance } from './maintenance';
import { compact, recordSlot, recordTipId } from './receipt';
import { withCatalogDatabase, type Attempt } from '../cloud-publication';
import { type Head, type Proposal } from '../cloud-protocol';
import { CatalogDatabase } from '../database';
import { activeCatalog, readLedger, equal, segment } from '../cloud-journal';
import { check } from '../transfer-validation';
import { uuid } from '../../domain/validation';
import { readProof, exactRows } from './proof';
import { records } from './replica';
import {
  serve,
  type Editor,
  type Journal,
  type Pages,
  type channel,
} from './control';

type Snapshot = Awaited<
  ReturnType<Awaited<ReturnType<typeof records>>['read']>
>;

// Use separate SDK databases. An uncertain write cannot be the evidence
// that advances the editor's journal, even on an interrupted retry.
export function recordPort(
  station: CatalogDatabase,
  scope: Attempt,
  journal: ReturnType<typeof channel<Journal>>,
  {
    base,
    prior,
  }: { base?: Head; prior?: never } | { prior: Head; base?: never },
): Editor {
  const { account, snapshots } = scope;
  check(snapshots);
  const writer = snapshots.metadata;
  const reader = snapshots.proof;
  check(writer !== reader);
  let snapshot: Pick<Snapshot, 'bytes' | 'data' | 'head'> | undefined;
  let speculative = base;
  let published = false;
  async function inspect(pending?: Proposal) {
    const anchor = pending ? undefined : prior;
    // A normal incoming pull can advance the confirmed writer. A pending
    // proposal always needs a separate, read-only authority.
    const ledger = await readLedger(
      station,
      account,
      await activeCatalog(station),
    );
    if (anchor)
      check(
        !ledger?.pending &&
          !ledger?.replacing &&
          equal(ledger?.baseline, anchor),
      );
    const cursor =
      pending || ledger?.pending ? 'records-reader' : 'records-writer';
    return withCatalogDatabase(
      scope,
      cursor,
      async (db, signal, current, warm, cache) => {
        const remote = await records(db, account, scope.issuer.origin);
        const view = await remote.read(
          pending ? pending.base + 1 : anchor?.revision,
          cache,
        );
        // A changed marker only signals a possible advance. Prove continuity
        // from the exact saved receipt in the freshly pulled history.
        if (anchor)
          check(
            view.head &&
              view.head.library === anchor.library &&
              view.head.revision > anchor.revision &&
              equal(view.winner, await compact(anchor)),
          );
        // Hold only what the worker can consume. Large record sets and
        // snapshots over the cache budget keep the chunked read path.
        return {
          head: view.head,
          bytes: view.bytes,
          winner: view.winner,
          data: anchor && cache?.after ? view.data : undefined,
        };
      },
    );
  }
  return {
    async head() {
      // The current proof and its blocks describe one consistent read.
      // A publication proof already includes the moving tip. Revalidate a
      // discovery before adopting it, keeping the downloaded bytes pinned.
      if (snapshot && published) return snapshot.head;
      if (snapshot?.head) return checkRecordSnapshot(scope, snapshot.head);
      if (speculative) {
        const known = speculative;
        speculative = undefined;
        return known;
      }
      snapshot = await inspect();
      return snapshot.head;
    },
    async verifiedIncoming(head) {
      if (!prior) return;
      scope.check();
      check(!published && snapshot?.bytes && equal(snapshot.head, head));
      if (snapshot.data) return { data: snapshot.data, bytes: snapshot.bytes };
    },
    async get(head, index) {
      if (!snapshot || !equal(snapshot.head, head)) snapshot = await inspect();
      check(snapshot.bytes && equal(snapshot.head, head));
      return segment(snapshot.bytes, index, head);
    },
    async publish(p, bytes, guarded, incremental) {
      check(p.account === account && bytes !== undefined);
      const head: Head = { ...p, bytes, revision: p.base + 1 };
      const beforeInsert = guarded
        ? () => guardMaintenance(station, p, () => journal('guard'))
        : undefined;
      const proven = await withCatalogDatabase(
        scope,
        base && !beforeInsert ? 'records-commit' : 'records-writer',
        async (db, signal, current, warm) => {
          const remote = await records(db, account, scope.issuer.origin);
          const active = await activeCatalog(station);
          const ledger = await readLedger(station, account, active);
          check(
            equal(ledger?.pending, p) &&
              guarded === (ledger?.maintenanceRevision !== undefined),
          );
          let change;
          if (
            warm &&
            base &&
            incremental &&
            !beforeInsert &&
            !snapshot &&
            equal(ledger?.baseline, base)
          ) {
            change = await remote.update(
              base,
              head,
              async (load) => {
                const { port1, port2 } = new MessageChannel();
                try {
                  serve<Pages>(port1, { load }, signal);
                  return await journal('delta', port2);
                } finally {
                  port1.close();
                }
              },
              current,
            );
          } else {
            let before = await remote.read();
            if (!equal(before.head, snapshot ? snapshot.head : base)) {
              await db.cloud.sync({ purpose: 'pull', wait: true });
              current();
              before = await remote.read();
            }
            if ((before.head?.revision ?? 0) > p.base) return;
            check(equal(before.head, snapshot ? snapshot.head : base));
            change = await remote.write(
              before,
              head,
              await journal('full'),
              current,
              beforeInsert,
            );
          }
          current();
          check(db.cloud.syncState.getValue().phase === 'in-sync');
          if (
            !base ||
            change.remove.length ||
            change.changes.length > 12 ||
            JSON.stringify(change.changes).length > 16000
          )
            return;
          // Read the immutable receipt, then verify the exact live rows and
          // the moving tip in one filtered response. A newer revision moves
          // the tip out of this result, even when other rows do not change.
          const slot = await readProof(
            scope,
            'catalogSlots/' + change.receipt.id,
            signal,
          );
          // A same-base competitor can win even when the SDK resolves push.
          // Resolve a different receipt using an independent full reader.
          if (
            slot &&
            typeof slot === 'object' &&
            'head' in slot &&
            slot.head &&
            typeof slot.head === 'object' &&
            'id' in slot.head &&
            slot.head.id !== head.id
          )
            return;
          exactRows([slot], [change.receipt], account);
          const rows = await readProof(
            scope,
            'catalogParts?publication=' + head.id,
            signal,
          );
          // A later commit removes the marker from the filtered response.
          // Prove our exact outcome and the new tip together before settling.
          if (
            Array.isArray(rows) &&
            !rows.some((row) => row?.id === recordTipId(head.library))
          )
            return;
          exactRows(rows, change.changes, account);
          current();
          return true;
        },
      );
      if (proven) {
        published = true;
        snapshot = { head };
        return { result: { status: 'accepted', head }, reused: true };
      }
      // A large or initial commit uses an independent full read. Retain
      // the incremental writer only when the reader confirmed that exact
      // revision. A lost race, abort, or unreadable proof discards it.
      let retained = false;
      try {
        const view = await inspect(p);
        const { winner } = view;
        check(winner && view.head);
        published = true;
        snapshot = view;
        if (winner.id !== head.id)
          return { result: { status: 'stale', head: view.head } };
        check(equal(winner, 'chunks' in winner ? head : await compact(head)));
        scope.check();
        retained = equal(view.head, head);
        return { result: { status: 'accepted', head } };
      } finally {
        if (!retained) writer.clear();
      }
    },
  };
}

export async function checkRecordSnapshot(scope: Attempt, head: Head) {
  const id = recordTipId(head.library);
  const row = await readProof(scope, 'catalogParts/' + id, scope.signal);
  const { publication } = privateCatalogRow(row, id, scope.account);
  check(uuid(publication) && publication === publication.toLowerCase());
  exactRows([row], [{ id, publication }], scope.account);
  return publication === head.id ? head : null;
}

// Check the contiguous slot boundary on restart.
// A valid successor races the earlier tip and requires a new discovery.
// An old-format successor is never legal after the first record receipt.
export async function hasSuccessor(scope: Attempt, head: Head) {
  const next = head.revision + 1;
  const id = catalogSlotId(await libraryIdForUser(scope.account), next);
  const slot = await readProof(scope, 'catalogSlots/' + id, scope.signal, true);
  if (slot === undefined) return false;
  const successor = recordSlot(
    privateCatalogRow(slot, id, scope.account),
    scope.account,
    next,
  );
  check(
    successor.id === id &&
      successor.head.library === head.library &&
      successor.head.id !== head.id,
  );
  return true;
}

// A restart loses the in-memory cursor. Match the durable baseline against
// its immutable receipt and the moving marker, in that order. syncCatalog
// still assembles and validates the local journal and reads the saved notes.
// A newer marker sends us through full discovery before adoption.
export async function resumeBaseline(
  station: CatalogDatabase,
  scope: Attempt,
  epoch: string,
) {
  const active = await activeCatalog(station);
  check(active.epoch === epoch);
  const ledger = await readLedger(station, scope.account, active);
  if (!ledger?.baseline || ledger.pending || ledger.replacing) return;
  const head = ledger.baseline;
  const id = catalogSlotId(
    await libraryIdForUser(scope.account),
    head.revision,
  );
  const slot = await readProof(scope, 'catalogSlots/' + id, scope.signal);
  const payload = privateCatalogRow(slot, id, scope.account);
  if (!Object.hasOwn(payload, 'format')) {
    // The same journal can end at the exact pre-upgrade block slot. Force
    // a complete read of its successor before ordinary reconciliation.
    validateCatalogSlot(payload, id, head.revision, scope.account);
    check(equal(payload.head, head));
    return;
  }
  const expected = { id, format: 4, head: await compact(head) };
  exactRows([slot], [expected], scope.account);
  return (await checkRecordSnapshot(scope, head)) ?? undefined;
}
