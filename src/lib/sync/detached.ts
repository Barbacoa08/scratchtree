import { LOCAL_INPUT_PREFIX } from './local-capture';
import Dexie, { type Transaction } from 'dexie';
import { persistGroups, groupRowId } from './group-metadata';
import { structuralItems } from '../domain/items';
import { uuid } from '../domain/validation';
import { MAX_ENVELOPE } from '../domain/notes';
import { encodeCloudBackup, type BackupV8 } from './backup';
import type { ScratchtreeDatabase } from './database';
import {
  canonicalJson,
  libraryIdForUser,
  digest,
  readJournalMetadata,
  installJournalMetadata,
  sourceOfIntent,
  type JournalMetadata,
  type PendingIntent,
} from './intents';
import type { DexieRepository } from './repository';
import { orderRows, toSharedItem } from './representation';
export type Transfer = Awaited<ReturnType<DexieRepository['readTransfer']>>;
export interface Baseline {
  epoch: string;
  library: BackupV8['library'];
  pendingIds: string[];
}
export type Activation = {
  version: 1;
  mode: 'local' | 'attached' | 'detached';
  cleanupNeeded: boolean;
  account: string | null;
  baseline: Baseline | null;
};
export const activationKey = 'session-activation';
export const handoffKey = 'session-joining';
function checkHandoff(pending: unknown) {
  if (pending)
    throw Error(
      'Reopen Scratchtree to finish the interrupted sign-in. Your notes were retained.',
    );
}
const initial: Activation = {
  version: 1,
  mode: 'local',
  cleanupNeeded: false,
  account: null,
  baseline: null,
};
export async function readActivation(
  db: ScratchtreeDatabase,
): Promise<Activation> {
  const [row, pending] = await db.device.bulkGet([activationKey, handoffKey]);
  checkHandoff(pending);
  if (!row) return { ...initial };
  return validatedActivation(row.value);
}
export function validatedActivation(input: unknown) {
  const state = input as Activation;
  if (
    !state ||
    Object.keys(state).sort().join(',') !==
      'account,baseline,cleanupNeeded,mode,version' ||
    state.version !== 1 ||
    !['local', 'detached', 'attached'].includes(state.mode) ||
    typeof state.cleanupNeeded !== 'boolean' ||
    (state.mode === 'local'
      ? state.account !== null
      : typeof state.account !== 'string' ||
        !/^[a-f0-9]{64}$/.test(state.account)) ||
    (state.mode === 'detached') !== !!state.baseline ||
    (state.mode === 'attached' && state.cleanupNeeded)
  )
    throw Error('Invalid local session. The existing notes were retained.');
  if (state.baseline) {
    const b = state.baseline;
    if (
      Object.keys(b).sort().join(',') !== 'epoch,library,pendingIds' ||
      typeof b.epoch !== 'string' ||
      !b.epoch.length ||
      new TextEncoder().encode(b.epoch).length > 128 ||
      !Array.isArray(b.pendingIds) ||
      b.pendingIds.length > 1000 ||
      !b.pendingIds.every(uuid) ||
      new Set(b.pendingIds).size !== b.pendingIds.length
    )
      throw Error('Invalid detached baseline.');
    encodeCloudBackup({
      library: b.library,
      device: { drafts: [], undoDeleteIds: [], recovery: [] },
    });
  }
  return state;
}
export const setActivation = (
  db: ScratchtreeDatabase,
  state: Activation,
  expected?: Activation,
) =>
  db.transaction('rw', db.device, async () => {
    checkHandoff(await db.device.get(handoffKey));
    if (
      expected &&
      canonicalJson(await readActivation(db)) !== canonicalJson(expected)
    )
      throw Error('The active profile changed. Reopen Scratchtree.');
    if (
      state.mode === 'attached' &&
      (await db.device.where('key').startsWith(LOCAL_INPUT_PREFIX).count())
    )
      throw new Error('New local input arrived. Try signing in again.');
    if (!state.cleanupNeeded) await db.device.delete(candidateKey);
    return db.device.put({ key: activationKey, value: state });
  });
export const snapshotOf = (b: BackupV8) => ({
  items: b.library.items,
  ...(b.library.groups && { groups: b.library.groups }),
  drafts: b.device.drafts,
  undoDeleteIds: b.device.undoDeleteIds,
});
export interface ArchivedIntent {
  account: string;
  reason: 'detached-conflict' | 'replaced';
  intent: PendingIntent;
}
const archiveKey = 'detached-archive';
export function checkArchive(rows: ArchivedIntent[]) {
  if (
    !Array.isArray(rows) ||
    rows.length > 1000 ||
    new TextEncoder().encode(JSON.stringify(rows)).length > MAX_ENVELOPE
  )
    throw Error(
      'Detached recovery capacity reached. The original notes were retained.',
    );
  const ids = new Set<string>();
  for (const r of rows) {
    if (
      !r ||
      Object.keys(r).sort().join(',') !== 'account,intent,reason' ||
      !/^[a-f0-9]{64}$/.test(r.account) ||
      !['detached-conflict', 'replaced'].includes(r.reason) ||
      !r.intent ||
      !uuid(r.intent.id) ||
      !Number.isSafeInteger(r.intent.sequence) ||
      r.intent.sequence < 1 ||
      typeof r.intent.epoch !== 'string' ||
      !r.intent.epoch.length ||
      !/^([a-f0-9]{64})$/.test(r.intent.digest) ||
      ids.has(r.intent.id)
    )
      throw Error('Invalid detached recovery journal.');
    ids.add(r.intent.id);
  }
  return rows;
}
export async function readArchive(
  db: ScratchtreeDatabase,
): Promise<ArchivedIntent[]> {
  return checkArchive(
    ((await db.device.get(archiveKey))?.value ?? []) as ArchivedIntent[],
  );
}
export function combineArchive(...lists: ArchivedIntent[][]) {
  const rows = new Map<string, ArchivedIntent>();
  for (const list of lists)
    for (const r of list) {
      const prior = rows.get(r.intent.id);
      if (prior && canonicalJson(prior) !== canonicalJson(r))
        throw Error('Conflicting detached operation identity.');
      rows.set(r.intent.id, r);
    }
  return checkArchive([...rows.values()]);
}
export function journalFor(
  metadata: JournalMetadata,
  pending: PendingIntent[],
): JournalMetadata {
  const keys = new Set(
    pending.flatMap((p) => {
      const s = sourceOfIntent(p);
      return s ? [canonicalJson([p.epoch, s.id])] : [];
    }),
  );
  return {
    sequence: metadata.sequence,
    sources: metadata.sources.filter((h) =>
      keys.has(canonicalJson([h.epoch, h.itemId])),
    ),
  };
}
/** Only device-owned application tables and explicitly named keys take part. Never copy SDK state. */
export async function installDevice(
  db: ScratchtreeDatabase,
  transfer: Transfer,
) {
  await db.pending.clear();
  await db.pending.bulkPut(transfer.pending);
  await db.device.where('key').startsWith('source-head:').delete();
  await installJournalMetadata(db, transfer.journal);
  await db.device.put({
    key: archiveKey,
    value: checkArchive(transfer.archived),
  });
}
// Previous clients also retire this namespace in the atomic detachment
// transaction. Their per-draft keys always start with a JSON array.
export const retiredSourceKey = 'draft-recovery:retired-local-source';
export class LocalCopyConflict extends Error {}

// Every application row detach will replace, including retired epochs. Keep
// peer-owned buffers and held submissions separate from this comparison.
// Never enumerate unrecognized device settings or SDK tables.
export async function originalRows(plain: ScratchtreeDatabase) {
  const epoch = (await plain.libraries.get('local'))?.epoch;
  if (!epoch || plain.cloudEnabled)
    throw Error('The original local library is unavailable.');
  const libraries = await plain.libraries.toArray();
  const views = await plain.device
    .where('key')
    .startsWith('library-view:')
    .primaryKeys();
  if (
    views.some((key) => key !== 'library-view:local') ||
    libraries.some(
      (row) => row.id !== 'local' && row.id !== groupRowId(row.epoch),
    )
  )
    throw Error('The original local library could not be verified.');
  return {
    epoch,
    libraries,
    notes: await plain.notes.toArray(),
    orders: await plain.orders.toArray(),
    purges: await plain.purges.toArray(),
    witnesses: await plain.witnesses.toArray(),
    drafts: await plain.drafts.toArray(),
    undo: await plain.undo.toArray(),
    pending: await plain.pending.toArray(),
    recovery: await plain.recovery.toArray(),
    buffers: await plain.device
      .where('key')
      .startsWith('raw-buffer:')
      .toArray(),
    draftMarkers: await plain.device
      .where('key')
      .startsWith('draft-recovery:[')
      .toArray(),
    view: (await plain.device.get('library-view:local'))?.value ?? null,
    journal: await readJournalMetadata(plain),
    archived: await readArchive(plain),
  };
}
export async function localSource(plain: ScratchtreeDatabase) {
  return Dexie.waitFor(digest(await originalRows(plain)));
}

// Only application data participates in this check. No SDK credentials or
// transport records are read. Include every epoch because logout clears them.
export const cacheCleanupKey = 'session-detached-cache';
export class CacheChanged extends Error {
  constructor() {
    super(
      'The saved sync copy changed. Both copies are retained. Close other Scratchtree windows before retrying.',
    );
  }
}
export function cacheTables(db: ScratchtreeDatabase) {
  return [
    db.libraries,
    db.notes,
    db.orders,
    db.purges,
    db.witnesses,
    db.drafts,
    db.undo,
    db.pending,
    db.recovery,
    db.device,
  ];
}
export async function cacheSource(
  db: ScratchtreeDatabase,
  tx: Transaction,
  account: string,
  handoffId?: string,
) {
  return (await inspectCache(db, tx, account, handoffId)).source;
}

export async function inspectCache(
  db: ScratchtreeDatabase,
  tx: Transaction,
  account: string,
  handoffId?: string,
) {
  // Scratchtree only uses the signed-in user's private realm. Verify any
  // explicit SDK ownership before stripping it for export or allowing logout.
  // This also covers retired rows whose pointer has already been replaced.
  const shared = new Set([
    db.libraries.name,
    db.notes.name,
    db.orders.name,
    db.purges.name,
    db.witnesses.name,
  ]);
  // Undecorated rows require a pointer or last verified view for this
  // account. A tagless, unrelated epoch cannot be attributed on cleanup.
  const allowed = new Set<string>();
  const pointer = await tx.table(db.libraries.name).get(account);
  const view = await tx.table(db.device.name).get('library-view:' + account);
  for (const epoch of [pointer?.epoch, view?.value?.epoch])
    if (typeof epoch === 'string' && epoch) allowed.add(epoch);
  // During an interrupted first pull we may have only SDK-owned rows.
  // Without the pointer, unrelated device data cannot establish ownership.
  let hasSharedRows = false;
  let exclusivelyTagged = true;
  let subject: string | undefined;
  const hashes: string[] = [];
  for (const table of cacheTables(db)) {
    const rows = await tx.table(table.name).toArray();
    if (rows.length && !shared.has(table.name)) exclusivelyTagged = false;
    if (shared.has(table.name)) {
      if (rows.length) hasSharedRows = true;
      for (const row of rows) {
        if (
          table.name === db.libraries.name &&
          row.id !== account &&
          row.id !== groupRowId(row.epoch)
        )
          throw new CacheChanged();
        if (row.owner === undefined && row.realmId === undefined) {
          exclusivelyTagged = false;
          if (!allowed.has(row.epoch)) throw new CacheChanged();
        }
        for (const identity of [row.owner, row.realmId]) {
          if (identity === undefined) continue;
          if (
            typeof identity !== 'string' ||
            !identity ||
            (subject !== undefined && identity !== subject)
          )
            throw new CacheChanged();
          subject = identity;
        }
      }
    }
    if (
      table.name === db.device.name &&
      rows.some(
        (row) =>
          typeof row.key === 'string' &&
          row.key.startsWith('library-view:') &&
          row.key !== 'library-view:' + account,
      )
    )
      throw new CacheChanged();
    // The transfer itself creates one waiting receipt. Its identity and
    // state are verified separately inside the same adoption transaction.
    const included =
      handoffId && table.name === db.device.name
        ? rows.filter((row) => row.key !== handoffKey + ':' + handoffId)
        : rows;
    hashes.push(await Dexie.waitFor(digest([table.name, included])));
  }
  if (subject && (await Dexie.waitFor(libraryIdForUser(subject))) !== account)
    throw new CacheChanged();
  return {
    source: await Dexie.waitFor(digest(hashes)),
    partialPull: !pointer && hasSharedRows,
    verifiedCandidate: !!pointer || (exclusivelyTagged && !!subject),
  };
}

// A first login can fetch data before there is an attached profile. A
// separate binding survives interruption without changing the editor's owner.
const candidateKey = 'session-cache-candidate';
export async function copyAccount(
  plain: ScratchtreeDatabase,
  active: Activation,
) {
  if (active.mode !== 'local' || !active.cleanupNeeded) return active.account;
  const row = await plain.device.get(candidateKey);
  if (!row) return null;
  if (typeof row.value !== 'string' || !/^[a-f0-9]{64}$/.test(row.value))
    throw new CacheChanged();
  return row.value;
}
export function bindCandidate(plain: ScratchtreeDatabase, account: string) {
  return plain.transaction('rw', plain.device, async () => {
    const active = await readActivation(plain);
    if (active.mode !== 'local' || !active.cleanupNeeded)
      throw new CacheChanged();
    const current = await copyAccount(plain, active);
    if (current && current !== account) throw new CacheChanged();
    await plain.device.put({ key: candidateKey, value: account });
  });
}

export interface CacheCleanup {
  account: string;
  epoch: string | null;
  signedIn: boolean;
  source: string;
}
export function cleanupReceipt(
  plain: ScratchtreeDatabase,
  expected: Activation,
) {
  return plain.transaction('r', plain.device, async () => {
    const active = await readActivation(plain);
    if (
      canonicalJson(active) !== canonicalJson(expected) ||
      !active.cleanupNeeded
    )
      throw new CacheChanged();
    const row = await plain.device.get(cacheCleanupKey);
    if (!row) return null;
    const receipt = row.value as CacheCleanup;
    if (
      !receipt ||
      active.mode === 'attached' ||
      !receipt.account ||
      receipt.account !== (await copyAccount(plain, active)) ||
      !(
        receipt.epoch === null ||
        (typeof receipt.epoch === 'string' &&
          receipt.epoch.length > 0 &&
          new TextEncoder().encode(receipt.epoch).length <= 128)
      ) ||
      typeof receipt.signedIn !== 'boolean' ||
      typeof receipt.source !== 'string' ||
      !/^[a-f0-9]{64}$/.test(receipt.source)
    )
      throw new CacheChanged();
    return receipt;
  });
}

export async function detach(
  db: ScratchtreeDatabase,
  t: Transfer,
  account: string,
  guard?: { activation: Activation; receipt: CacheCleanup; check(): void },
) {
  if (db.cloudEnabled)
    throw Error('Detachment requires a local-only database.');
  const b = t.backup,
    s = snapshotOf(b);
  encodeCloudBackup(b);
  const epoch = t.epoch;
  const activation: Activation = {
    version: 1,
    mode: 'detached',
    account,
    cleanupNeeded: true,
    baseline: {
      epoch,
      library: b.library,
      pendingIds: t.pending.map((p) => p.id),
    },
  };
  // Replacing a plain staging copy and its activation is a single durable IDB commit.
  await db.transaction('rw', db.tables, async () => {
    guard?.check();
    const expected = guard?.activation;
    if (
      expected &&
      (expected.mode !== 'attached' ||
        expected.account !== account ||
        canonicalJson(await readActivation(db)) !== canonicalJson(expected))
    )
      throw Error('The active profile changed. Reopen Scratchtree.');
    const retired = await db.device.get(retiredSourceKey);
    // Already-attached profiles from before the source fence may still hold
    // acknowledged local work. A missing baseline cannot prove it is safe to
    // replace. Export and review the two copies just as for a late writer.
    if (!retired && expected && (await db.libraries.get('local'))) {
      const rows = await originalRows(db);
      if (
        rows.notes.length ||
        rows.drafts.length ||
        rows.pending.length ||
        rows.recovery.length ||
        rows.buffers.length ||
        rows.draftMarkers.length ||
        rows.archived.length ||
        rows.purges.length ||
        rows.libraries.length > 1 ||
        rows.witnesses.length ||
        rows.orders.length ||
        rows.undo.some((r) => r.ids.length) ||
        (await db.device.where('key').startsWith(LOCAL_INPUT_PREFIX).count())
      )
        throw new LocalCopyConflict(
          'The original local copy has no saved comparison. Review both copies in Details before signing out.',
        );
    }
    if (retired) {
      if (
        retired.value !== (await localSource(db)) ||
        (await db.device.where('key').startsWith(LOCAL_INPUT_PREFIX).count())
      )
        throw new LocalCopyConflict(
          'Sign-out paused because another window saved local changes. Review both copies in Details.',
        );
      await db.device.delete(retiredSourceKey);
    }
    for (const table of [
      db.notes,
      db.orders,
      db.purges,
      db.libraries,
      db.witnesses,
      db.drafts,
      db.undo,
      db.recovery,
    ])
      await table.clear();
    await db.device.where('key').startsWith('library-view:').delete();
    await db.device.where('key').startsWith('draft-recovery:').delete();
    await db.device.where('key').startsWith('raw-buffer:').delete();
    await db.libraries.add({ id: 'local', epoch });
    await persistGroups(db, epoch, {}, s);
    await db.notes.bulkAdd(s.items.map((i) => toSharedItem(i, epoch)));
    await db.orders.bulkAdd(orderRows(s, epoch));
    await db.purges.bulkAdd(t.purges);
    await db.drafts.bulkAdd(s.drafts.map((d) => ({ ...d, epoch })));
    const undo = new Set(s.undoDeleteIds);
    await db.undo.put({
      epoch,
      ids: s.undoDeleteIds,
      facts: structuralItems(s).filter((i) => undo.has(i.id)),
    });
    await db.recovery.bulkAdd(b.device.recovery);
    await installDevice(db, t);
    if (guard)
      await db.device.add({ key: cacheCleanupKey, value: guard.receipt });
    await setActivation(db, activation);
    guard?.check();
  });
  return activation;
}
