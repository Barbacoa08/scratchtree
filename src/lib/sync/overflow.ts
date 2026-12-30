import { uuid } from '../domain/validation';
import {
  applicationFields,
  readRemoteEpoch,
  readRemoteEpochRows,
  readRemoteRow,
  type SharedEnvelope,
} from './confirmation';
import type { ScratchtreeDatabase } from './database';
import type { SyncEngineOptions } from './engine';
import { groupRowId } from './group-metadata';
import {
  canonicalJson,
  digest,
  libraryIdForUser,
  type PendingIntent,
} from './intents';
import { OverflowReviewError, type OverflowSelection } from './service-types';

const changed = () => new OverflowReviewError('stale');

/** Match unordered application rows. Compare potentially oversized Markdown
 * directly so checking the whole view does not serialize it twice. */
function checkRows(
  expected: { id: string }[],
  actual: unknown[],
  subset = false,
) {
  const remaining = new Map(expected.map((row) => [row.id, row]));
  for (const value of actual) {
    if (
      !value ||
      typeof value !== 'object' ||
      !('id' in value) ||
      typeof value.id !== 'string'
    )
      throw changed();
    const row = remaining.get(value.id);
    if (!row) {
      if (subset) continue;
      throw changed();
    }
    remaining.delete(row.id);
    if ('markdown' in row) {
      if (!('markdown' in value)) throw changed();
      const { markdown, ...metadata } = row;
      const { markdown: current, ...currentMetadata } = value;
      if (
        current !== markdown ||
        canonicalJson(currentMetadata) !== canonicalJson(metadata)
      )
        throw changed();
    } else if (canonicalJson(row) !== canonicalJson(value)) throw changed();
  }
  if (remaining.size) throw changed();
}

export function checkOverflowRows(
  selection: OverflowSelection,
  shared: SharedEnvelope,
) {
  if (selection.epoch !== shared.epoch) throw changed();
  const purged = new Set(shared.purges.map((row) => row.id));
  if (selection.rows.some((row) => purged.has(row.id))) throw changed();
  checkRows(selection.rows, shared.notes, true);
}

export function checkOverflowView(
  cached: SharedEnvelope,
  other: {
    notes: unknown[];
    orders: unknown[];
    purges: unknown[];
    groupRow?: unknown;
  },
) {
  checkRows(cached.notes, other.notes);
  checkRows(cached.orders, other.orders);
  checkRows(cached.purges, other.purges);
  if (canonicalJson(cached.groupRow) !== canonicalJson(other.groupRow))
    throw changed();
}

async function unwitnessed(db: ScratchtreeDatabase, rows: PendingIntent[]) {
  if (!rows.length) return [];
  const keys = rows.map((row) => row.id);
  const [witnesses, resolved] = await Promise.all([
    db.witnesses.bulkGet(keys),
    db.device.bulkGet(keys.map((id) => 'resolved-witness:' + id)),
  ]);
  return rows.filter((_, i) => !witnesses[i] && !resolved[i]);
}

/** Multiple old tabs could preserve the same ID-only selection in different
 * orders. Match membership, then verify each receipt in its original order. */
export async function priorCorrections(
  db: ScratchtreeDatabase,
  epoch: string,
  ids: string[],
) {
  const selected = new Set(ids);
  const candidates = await db.pending.where('epoch').equals(epoch).toArray();
  const matches: PendingIntent[] = [];
  for (const p of candidates) {
    const command = p.command;
    if (
      p.localApplied !== false ||
      !uuid(p.id) ||
      !Number.isSafeInteger(p.sequence) ||
      p.sequence < 1 ||
      !Number.isSafeInteger(p.recordedAt) ||
      p.recordedAt < 0 ||
      command?.kind !== 'correctivePurge' ||
      command.epoch !== epoch ||
      Object.keys(command).length !== 3 ||
      !Array.isArray(command.ids) ||
      command.ids.length !== selected.size ||
      new Set(command.ids).size !== selected.size ||
      !Array.from(command.ids).every((id) => selected.has(id))
    )
      continue;
    const expected = { items: [], orders: [], purgedIds: command.ids };
    if (
      canonicalJson(p.expected) === canonicalJson(expected) &&
      p.fingerprint === (await digest({ epoch, command })) &&
      p.digest === (await digest({ command, expected }))
    )
      matches.push(p);
  }
  return unwitnessed(db, matches);
}

export async function retirePriorCorrections(
  db: ScratchtreeDatabase,
  prior: PendingIntent[],
) {
  if (!prior.length) return;
  const current = await db.pending.bulkGet(prior.map((p) => p.id));
  const unchanged = prior.filter(
    (p, i) => current[i] && canonicalJson(current[i]) === canonicalJson(p),
  );
  const eligible = await unwitnessed(db, unchanged);
  await db.pending.bulkDelete(eligible.map((p) => p.id));
}

/** A complete server match proves the same overflow condition observed in
 * the cache. It cannot exclude a later edit while the SDK sends the purge. */
export async function preflightOverflow(
  cached: SharedEnvelope,
  prior: PendingIntent[],
  options: SyncEngineOptions,
  signal: AbortSignal,
) {
  const { epoch } = cached;
  const {
    db,
    fetch,
    repository: { libraryId },
  } = options;
  const endpoint = () =>
    options.overflowDatabaseUrl
      ? options.overflowDatabaseUrl()
      : db.cloud.options?.databaseUrl;
  const databaseUrl = endpoint();
  const { userId, accessToken: token } = db.cloud.currentUser.getValue();
  const check = () => {
    const user = db.cloud.currentUser.getValue();
    const expiry = user.accessTokenExpiration?.getTime();
    if (
      !db.isOpen() ||
      !user.isLoggedIn ||
      user.userId !== userId ||
      user.accessToken !== token ||
      !expiry ||
      !Number.isFinite(expiry) ||
      expiry <= (options.now?.() ?? Date.now()) ||
      endpoint() !== databaseUrl
    )
      throw new OverflowReviewError('access');
  };
  if (
    !databaseUrl ||
    !token ||
    !userId ||
    (await libraryIdForUser(userId)) !== libraryId
  )
    throw new OverflowReviewError('access');
  check();
  const read = { databaseUrl, token, fetch, signal };
  if ((await readRemoteEpoch(read, libraryId)) !== epoch) throw changed();
  check();
  const [notes, orders, purges, group] = await Promise.all([
    readRemoteEpochRows(read, 'notes', epoch),
    readRemoteEpochRows(read, 'orders', epoch),
    readRemoteEpochRows(read, 'purges', epoch),
    readRemoteRow(read, 'libraries', groupRowId(epoch)),
  ]);
  checkOverflowView(cached, {
    notes,
    orders,
    purges,
    groupRow: group === null ? undefined : applicationFields(group),
  });
  check();
  let eligible = prior;
  if (prior.length === 1) {
    if ((await readRemoteRow(read, 'witnesses', prior[0].id)) !== null)
      eligible = [];
  } else if (prior.length > 1) {
    const witnesses = await readRemoteEpochRows(read, 'witnesses', epoch);
    const witnessed = new Set(
      witnesses.map((row) => {
        if (!row || typeof row !== 'object' || !('id' in row) || !uuid(row.id))
          throw changed();
        return row.id;
      }),
    );
    eligible = prior.filter((p) => !witnessed.has(p.id));
  }
  if ((await readRemoteEpoch(read, libraryId)) !== epoch) throw changed();
  check();
  return { check, eligible };
}
