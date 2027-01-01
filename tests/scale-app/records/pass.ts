import { compact } from './receipt';
import {
  withCatalogDatabase,
  type Attempt,
} from '../../../src/lib/catalog/cloud-publication';
import { type CatalogIdentity } from '../../../src/lib/catalog/cloud-identity';
import {
  type CatalogPort,
  type Head,
  type Proposal,
} from '../../../src/lib/catalog/cloud-protocol';
import {
  type PassRequest,
  type runCatalogPass,
  CatalogConflict,
} from '../../../src/lib/catalog/cloud-pass';
import { syncCatalog } from '../../../src/lib/catalog/cloud-sync';
import { CatalogDatabase } from '../../../src/lib/catalog/database';
import {
  activeCatalog,
  readLedger,
  equal,
  segment,
} from '../../../src/lib/catalog/cloud-journal';
import { check } from '../../../src/lib/catalog/transfer-validation';
import { mergeRecords } from './appends';
import { readProof, exactRows } from './proof';
import { records } from './replica';

type Snapshot = Awaited<
  ReturnType<Awaited<ReturnType<typeof records>>['read']>
>;

// Use separate SDK databases. An uncertain write cannot be the evidence
// that advances the editor's journal, even on an interrupted retry.
function recordPort(
  station: CatalogDatabase,
  scope: Attempt,
  base?: Head,
): CatalogPort {
  const { account, snapshots } = scope;
  check(snapshots);
  const writer = snapshots.metadata;
  const reader = snapshots.proof;
  check(writer !== reader);
  let snapshot: Pick<Snapshot, 'bytes' | 'head'> | undefined;
  let speculative = base;
  let published = false;
  async function inspect(pending?: Proposal) {
    // A normal incoming pull can advance the confirmed writer. A pending
    // proposal always needs a separate, read-only authority.
    const ledger = await readLedger(
      station,
      account,
      await activeCatalog(station),
    );
    const cursor =
      pending || ledger?.pending ? 'records-reader' : 'records-writer';
    return withCatalogDatabase(scope, cursor, async (db) => {
      const remote = await records(db, account);
      const view = await remote.read();
      const winner =
        pending && view.head && view.head.revision > pending.base
          ? await remote.receipt(pending.base + 1)
          : null;
      return { view, winner };
    });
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
      snapshot = (await inspect()).view;
      return snapshot.head;
    },
    async get(head, index) {
      if (!snapshot || !equal(snapshot.head, head))
        snapshot = (await inspect()).view;
      check(snapshot.bytes && equal(snapshot.head, head));
      return segment(snapshot.bytes, index, head);
    },
    async prepare() {
      return [];
    },
    async put() {
      throw Error('Records publish in one transaction.');
    },
    async publish(p, bytes, beforeInsert, frozen) {
      check(p.account === account && bytes !== undefined);
      const head: Head = { ...p, bytes, revision: p.base + 1 };
      check(frozen);
      const { data, prior } = frozen;
      const proven = await withCatalogDatabase(
        scope,
        base && !beforeInsert ? 'records-commit' : 'records-writer',
        async (db, signal, current, warm) => {
          const remote = await records(db, account);
          const active = await activeCatalog(station);
          const ledger = await readLedger(station, account, active);
          check(equal(ledger?.pending, p));
          let change;
          if (
            warm &&
            base &&
            prior &&
            !beforeInsert &&
            !snapshot &&
            equal(ledger?.baseline, base)
          ) {
            change = await remote.update(
              base,
              head,
              { ...frozen, prior },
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
              data,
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
          exactRows(rows, change.changes, account);
          current();
          return change.view;
        },
      );
      if (proven) {
        published = true;
        snapshot = proven;
        return { status: 'accepted', head };
      }
      // A large or initial commit uses an independent full read. Retain
      // the incremental writer only when the reader confirmed that exact
      // revision. A lost race, abort, or unreadable proof discards it.
      let retained = false;
      try {
        const { view, winner } = await inspect(p);
        check(winner && view.head);
        published = true;
        snapshot = view;
        if (winner.id !== head.id) return { status: 'stale', head: view.head };
        check(equal(winner, await compact(head)));
        scope.check();
        retained = equal(view.head, head);
        return { status: 'accepted', head };
      } finally {
        if (!retained) writer.clear();
      }
    },
  };
}

export async function runRecords(
  grant: () => void,
  request: PassRequest,
  signal: AbortSignal,
  identity: CatalogIdentity,
  adopt: Parameters<typeof runCatalogPass>[3],
  progress?: Parameters<typeof runCatalogPass>[4],
) {
  const { name, account, expectedEpoch, consent, sweepAt } = request;
  check(
    location.hostname === '127.0.0.1' &&
      import.meta.env.MODE === 'public-web-catalog' &&
      identity.withAttempt,
  );
  const station = new CatalogDatabase(name);
  try {
    await station.open();
    return await identity.withAttempt(account, signal, async (attempt) => {
      const scope = {
        ...attempt,
        check() {
          attempt.check();
          grant();
        },
      };
      scope.check();
      check(scope.issuer.origin === request.url);
      progress?.('discovery');
      return syncCatalog(
        station,
        account,
        recordPort(station, scope, request.batchBase ?? request.checked),
        {
          signal: scope.signal,
          checked: request.checked,
          mergeIncoming: mergeRecords,
          expectedEpoch,
          consent,
          sweepAt,
          adopt: async (commit) => {
            check(await adopt(commit));
          },
        },
      );
    });
  } catch (error) {
    if (
      error instanceof Error &&
      [
        'The saved catalogs contain incompatible changes.',
        'Review competing note changes.',
      ].includes(error.message)
    )
      throw new CatalogConflict();
    throw error;
  } finally {
    station.close();
  }
}

export async function checkRecordSnapshot(scope: Attempt, head: Head) {
  const id = 'n2-' + head.library + '-tip';
  const row = await readProof(scope, 'catalogParts/' + id, scope.signal);
  if (
    !row ||
    typeof row !== 'object' ||
    !('publication' in row) ||
    row.publication !== head.id
  )
    return null;
  exactRows([row], [{ id, publication: head.id }], scope.account);
  return head;
}
