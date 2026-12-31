import type { Draft } from '../domain/notes';
import { prepareIncoming } from './cloud-apply';
import { utf8Bytes } from '../domain/utf8';
import type { RecoveryRecord } from '../sync/backup';
import { draftStillApplies, mergeInitialLibraries } from '../sync/rejoin';
import { LIMITS, type CatalogDatabase, type Manifest } from './database';
import { reclaimInterruptedTransfers, stageLibrary } from './transfer';
import { validatedRecords } from './transfer-stream';
import { check, MAX_METADATA } from './transfer-validation';
import {
  activeCatalog,
  equal,
  replaceLedger,
  updateLedger,
  type Ledger,
} from './cloud-journal';
import {
  validateShared,
  type Head,
  type SharedCatalog,
} from './cloud-protocol';

interface LocalView {
  shared: SharedCatalog;
  draftKeys: string[];
  recovery: RecoveryRecord[];
  held: Set<string>;
}

export function ordered(data: SharedCatalog): SharedCatalog {
  function byKey(a: { id: string }, b: { id: string }) {
    const x = a.id.toLowerCase(),
      y = b.id.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return {
    ...data,
    items: [...data.items].sort(byKey),
    purges: [...data.purges].sort(byKey),
  };
}

// Read from the saved generation only. Local journal fields, edit buffers,
// draft checkpoints, recovery, and deletion history never enter a proposal.
export async function readLocal(
  db: CatalogDatabase,
  m: Manifest,
  reductions?: { base: SharedCatalog; current: SharedCatalog },
): Promise<LocalView> {
  const before = new Map(reductions?.base.items.map((i) => [i.id, i]));
  const current = new Map(reductions?.current.items.map((i) => [i.id, i]));
  const currentPurges = new Set(reductions?.current.purges.map((p) => p.id));
  const local: LocalView = {
    shared: { items: [], purges: [], ...(m.groups && { groups: m.groups }) },
    draftKeys: [],
    recovery: [],
    held: new Set(),
  };
  for await (const row of validatedRecords(db, m).rows) {
    switch (row[0]) {
      case 'item': {
        const item = row[1];
        const prior = before.get(item.id);
        // While over capacity, keep the baseline text in the reduction
        // projection for any growing source. The full local value stays in
        // its versioned source row and is rejoined only on local adoption.
        if (
          reductions &&
          (!prior || utf8Bytes(item.markdown) > utf8Bytes(prior.markdown))
        ) {
          const server = current.get(item.id);
          check(
            prior
              ? server?.markdown === prior.markdown ||
                  currentPurges.has(item.id)
              : !server,
            'Review competing note changes.',
          );
          local.held.add(item.id);
          local.shared.items.push({ ...item, markdown: prior?.markdown ?? '' });
        } else local.shared.items.push(item);
        break;
      }
      case 'purge':
        local.shared.purges.push({ id: row[1], purgedAt: row[2] });
        break;
      case 'draft':
        local.draftKeys.push(row[1].key);
        break;
      case 'recovery':
        local.recovery.push(row[1]);
        break;
    }
  }
  check(equal(await activeCatalog(db), m), 'Notes changed during sync.');
  return local;
}

async function savedSources(db: CatalogDatabase, m: Manifest, ids: string[]) {
  if (!ids.length) return [];
  const sources = await db.sources.bulkGet(
    ids.map((id) => [m.epoch, id.toLowerCase()]),
  );
  return ids.map((id, i) => {
    const source = sources[i];
    check(
      source?.id === id &&
        source.epoch === m.epoch &&
        source.version <= m.revision,
    );
    return source.markdown;
  });
}

async function* withHeldSources(
  db: CatalogDatabase,
  m: Manifest,
  merged: SharedCatalog,
  held: Set<string>,
) {
  if (!held.size) {
    yield* merged.items;
    return;
  }
  let read = 0;
  for (let start = 0; start < merged.items.length; start += 16) {
    const page = merged.items.slice(start, start + 16);
    const sources = await savedSources(
      db,
      m,
      page.filter((i) => held.has(i.id)).map((i) => i.id),
    );
    let index = 0;
    for (const item of page) {
      if (!held.has(item.id)) {
        yield item;
        continue;
      }
      read++;
      yield { ...item, markdown: sources[index++] };
    }
  }
  check(read === held.size, 'A held source would be lost.');
}

export function firstJoin(
  local: SharedCatalog,
  cloud: SharedCatalog,
  library: string,
) {
  function view({ items, purges, groups }: SharedCatalog) {
    return {
      items,
      purgedIds: purges.map((p) => p.id),
      ...(groups && { groups }),
    };
  }
  const merged = mergeInitialLibraries(
    view(local),
    view(cloud),
    library,
    LIMITS.items,
  );
  const times = new Map(
    [...local.purges, ...cloud.purges].map((p) => [p.id, p.purgedAt]),
  );
  const data = ordered({
    items: merged.items,
    purges: merged.purgedIds.map((id) => ({ id, purgedAt: times.get(id)! })),
    ...(merged.groups && { groups: merged.groups }),
  });
  validateShared(data, library);
  return data;
}

export type AdoptCatalog = (commit: () => Promise<Manifest>) => Promise<void>;
export async function adoptRemote(
  db: CatalogDatabase,
  m: Manifest,
  link: Ledger | undefined,
  local: LocalView,
  merged: SharedCatalog,
  head: Head,
  bytes: Uint8Array,
  signal: AbortSignal,
  adopt: AdoptCatalog,
  recoverySourceIds: ReadonlySet<string> = new Set(),
) {
  const before = new Map(local.shared.items.map((i) => [i.id, i]));
  const after = new Map(merged.items.map((i) => [i.id, i]));
  const recovery = [...local.recovery];
  let retainedBytes = 0;
  function retain(
    record: Extract<RecoveryRecord, { kind: 'source' | 'draft' }>,
  ) {
    retainedBytes += utf8Bytes(record.markdown);
    check(retainedBytes <= MAX_METADATA, 'Review competing note changes.');
    recovery.push(record);
  }
  const held = new Set(local.held);
  const recoverSources = [...recoverySourceIds];
  for (let start = 0; start < recoverSources.length; start += 16) {
    signal.throwIfAborted();
    const page = recoverSources.slice(start, start + 16);
    const heldSources = await savedSources(
      db,
      m,
      page.filter((id) => held.has(id)),
    );
    let index = 0;
    for (const id of page) {
      const item = before.get(id);
      check(item && !after.has(id));
      retain({
        kind: 'source',
        id: crypto.randomUUID(),
        itemId: id,
        markdown: held.delete(id) ? heldSources[index++] : item.markdown,
        originEpoch: m.epoch,
        recordedAt: Date.now(),
        reason: 'detached-conflict',
      });
    }
  }
  async function* drafts(): AsyncGenerator<Draft> {
    for (let start = 0; start < local.draftKeys.length; start += 16) {
      const keys = local.draftKeys.slice(start, start + 16);
      const checkpoints = await db.drafts.bulkGet(
        keys.map((key) => [m.epoch, key]),
      );
      for (const [i, row] of checkpoints.entries()) {
        check(row && row.epoch === m.epoch && row.key === keys[i]);
        const { epoch, ...draft } = row;
        if (draftStillApplies(draft.key, before, after)) yield draft;
        else {
          retain({
            kind: 'draft',
            id: crypto.randomUUID(),
            draftKey: draft.key,
            markdown: draft.markdown,
            originEpoch: epoch,
            recordedAt: Date.now(),
            reason: 'detached-conflict',
          });
        }
      }
    }
  }
  const undoDeleteIds = m.undoDeleteIds.filter((id) => {
    const previous = before.get(id),
      current = after.get(id);
    return (
      previous &&
      current &&
      current.deletedAt !== null &&
      previous.deletedAt === current.deletedAt &&
      previous.restoreParentId === current.restoreParentId &&
      previous.restoreIndex === current.restoreIndex
    );
  });
  let accepted: Ledger | undefined;
  const activate = async (next: Manifest) => {
    signal.throwIfAborted();
    check(!accepted);
    accepted = updateLedger(head.account, next, head, null);
    await replaceLedger(db, link, accepted, signal, {
      proposal: head,
      bytes,
    });
  };
  if (link?.baseline) {
    await adopt(
      await prepareIncoming(
        db,
        m,
        local.shared,
        {
          shared: merged,
          items: withHeldSources(db, m, merged, held),
          drafts: drafts(),
          recovery,
          undoDeleteIds,
        },
        activate,
      ),
    );
  } else {
    check(!local.held.size);
    // StageLibrary captures recovery before it begins reading. Finish the
    // draft partition first, without retaining every private draft body.
    const keep: string[] = [];
    for await (const d of drafts()) keep.push(d.key);
    async function* retained() {
      for (let start = 0; start < keep.length; start += 16) {
        const rows = await db.drafts.bulkGet(
          keep.slice(start, start + 16).map((key) => [m.epoch, key]),
        );
        for (const row of rows) {
          check(row && row.epoch === m.epoch);
          const { epoch: _, ...draft } = row;
          yield draft;
        }
      }
    }
    const profile = { kind: 'local' } as const;
    // This pass owns the catalog sync lock. The transfer lock and marker
    // checks also protect a live importer or an already published catalog.
    signal.throwIfAborted();
    await reclaimInterruptedTransfers(db, profile);
    signal.throwIfAborted();
    await stageLibrary(
      db,
      profile,
      { ...merged, drafts: retained(), recovery, undoDeleteIds },
      m,
      activate,
      adopt,
    );
  }
  check(accepted, 'Remote activation did not finish.');
  return accepted;
}
