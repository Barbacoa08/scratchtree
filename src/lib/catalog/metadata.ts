import {
  applyGroupWrite,
  GroupChangedError,
  groupStateMatches,
  type GroupCommand,
  type GroupWriteAttempt,
} from '../domain/groups';
import { itemLabel, scopeIndex } from '../domain/hierarchy';
import {
  COLORS,
  MAX_SOURCE,
  type ColorToken,
  type Location,
  type WorkspaceSnapshot,
} from '../domain/notes';
import { uuid } from '../domain/validation';
import { utf8Bytes } from '../domain/utf8';
import {
  advanceHeader,
  matchesSource,
  exactKey,
  LIMITS,
  type CatalogDatabase,
  type Header,
  type Manifest,
  type Source,
} from './database';
import { maxPinned } from './workspace-windows';
import { fields, MAX_METADATA } from './transfer-validation';

export type MetadataUpdate =
  { kind: 'done'; done: boolean } | { kind: 'color'; color: ColorToken | null };

export interface NoteMetadataChange {
  kind: 'metadata';
  targets: { id: string; version: number }[];
  update: MetadataUpdate;
}

export interface GroupCatalogChange {
  kind: 'groups';
  request: GroupCommand;
  attempt?: GroupWriteAttempt;
  outcome?: GroupCommand;
}

class MetadataChanged extends Error {
  constructor() {
    super('The saved notes changed. Review the action again.');
  }
}

function check(value: unknown): asserts value {
  if (!value) throw new MetadataChanged();
}

export function checkMetadataIds(ids: readonly string[]) {
  check(ids.length > 0 && ids.length <= LIMITS.items);
  check(new Set(ids.map(exactKey)).size === ids.length);
}

const counter = (value: number) => Number.isSafeInteger(value) && value >= 0;
const headerBatch = 512;

export function checkMetadata(change: NoteMetadataChange) {
  const { targets, update } = change;
  checkMetadataIds(targets.map(({ id }) => id));
  check(targets.every(({ version }) => counter(version)));
  check(
    update.kind === 'done'
      ? typeof update.done === 'boolean'
      : update.kind === 'color' &&
          (update.color === null || COLORS.includes(update.color)),
  );
}

async function metadataHeaders(
  db: CatalogDatabase,
  epoch: string,
  ids: readonly string[],
) {
  const keys = ids.map(exactKey);
  const rows = await db.headers.bulkGet(keys.map((key) => [epoch, key]));
  return rows.map((row, i) => {
    check(
      row?.epoch === epoch &&
        row.id === ids[i] &&
        row.key === keys[i] &&
        counter(row.version),
    );
    return row;
  });
}

export async function readNoteMetadata(
  db: CatalogDatabase,
  epoch: string,
  ids: readonly string[],
) {
  const selected: Pick<Header, 'id' | 'done' | 'color' | 'version'>[] = [];
  for (let start = 0; start < ids.length; start += headerBatch) {
    const headers = await metadataHeaders(
      db,
      epoch,
      ids.slice(start, start + headerBatch),
    );
    for (const { id, done, color, version } of headers)
      selected.push({ id, done, color, version });
  }
  return selected;
}

export function metadataMatches(
  header: Pick<Header, 'done' | 'color'>,
  update: MetadataUpdate,
) {
  return update.kind === 'done'
    ? header.done === update.done
    : header.color === update.color;
}

export async function applyMetadata(
  db: CatalogDatabase,
  manifest: Manifest,
  change: NoteMetadataChange,
  at: number,
) {
  const { epoch, revision } = manifest;
  const touched: string[] = [];
  for (let start = 0; start < change.targets.length; start += headerBatch) {
    const batch = change.targets.slice(start, start + headerBatch);
    const headers = await metadataHeaders(
      db,
      epoch,
      batch.map(({ id }) => id),
    );
    check(
      headers.every(
        ({ version }, i) => version === batch[i].version && version <= revision,
      ),
    );
    const changed = headers
      .filter((header) => !metadataMatches(header, change.update))
      .map((header) => {
        const updatedAt = Math.max(at, header.updatedAt + 1);
        check(counter(updatedAt) && updatedAt >= header.createdAt);
        return {
          ...header,
          updatedAt,
          ...(change.update.kind === 'done'
            ? { done: change.update.done }
            : { color: change.update.color }),
        };
      });
    await putVersionedHeaders(db, changed, revision + 1);
    for (const { id } of changed) touched.push(id);
  }
  return touched;
}

/** Check one bounded batch before changing or permanently removing its rows. */
export async function readVersionedSources(
  db: CatalogDatabase,
  headers: readonly Header[],
): Promise<Source[]> {
  const sources = await db.sources.bulkGet(
    headers.map(({ epoch, key }) => [epoch, key]),
  );
  return sources.map((source, i) => {
    const header = headers[i];
    check(
      source &&
        fields(source, ['epoch', 'key', 'id', 'version', 'markdown']) &&
        source.epoch === header.epoch &&
        source.key === header.key &&
        source.id === header.id &&
        matchesSource(header, source.version) &&
        typeof source.markdown === 'string' &&
        header.bytes <= MAX_SOURCE &&
        utf8Bytes(source.markdown) === header.bytes &&
        itemLabel({ ...header, markdown: source.markdown, position: 0 }) ===
          header.title,
    );
    return source;
  });
}

/** Recheck the exact pair when rejoining held text after cloud preparation. */
export async function readSavedMarkdown(
  db: CatalogDatabase,
  bound: Pick<Manifest, 'epoch' | 'revision'>,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  return db.transaction('r', db.headers, db.sources, async () => {
    const headers = await metadataHeaders(db, bound.epoch, ids);
    check(headers.every((header) => header.version <= bound.revision));
    return (await readVersionedSources(db, headers)).map(
      ({ markdown }) => markdown,
    );
  });
}

/** Validate every saved body before advancing its metadata in the same transaction. */
export async function putVersionedHeaders(
  db: CatalogDatabase,
  headers: readonly Header[],
  version: number,
) {
  const byteLimit = 8 * MAX_SOURCE;
  for (let start = 0; start < headers.length;) {
    let end = start;
    let bytes = 0;
    while (end < headers.length && end - start < headerBatch) {
      const size = headers[end].bytes;
      check(counter(size) && size <= MAX_SOURCE);
      if (bytes + size > byteLimit) break;
      bytes += size;
      end++;
    }
    const batch = headers.slice(start, end);
    await readVersionedSources(db, batch);
    await db.headers.bulkPut(batch.map((h) => advanceHeader(h, version)));
    start = end;
  }
}

function membershipIds(command: GroupCommand): string[] {
  switch (command.type) {
    case 'editGroupMemberships':
      return [
        ...(command.liveIds ?? []),
        ...command.edits.flatMap(({ after }) => after),
      ];
    case 'setGroupMembership':
      return [...command.itemIds];
    case 'createGroup':
    case 'restoreGroup':
      return command.group.itemIds;
    default:
      return [];
  }
}

export async function groupScopes(
  db: CatalogDatabase,
  epoch: string,
  command: GroupCommand,
): Promise<Map<string, Location['scope']>> {
  const headers = new Map<string, Header>();
  let remaining = [...new Set(membershipIds(command))];
  while (remaining.length) {
    if (!remaining.every(uuid)) throw new GroupChangedError();
    let rows: Header[];
    try {
      rows = await metadataHeaders(db, epoch, remaining);
    } catch (error) {
      if (error instanceof MetadataChanged) throw new GroupChangedError();
      throw error;
    }
    for (const row of rows) headers.set(row.id, row);
    remaining = [
      ...new Set(
        rows.flatMap(({ parentId }) =>
          parentId !== null && !headers.has(parentId) ? [parentId] : [],
        ),
      ),
    ];
  }
  try {
    return scopeIndex([...headers.values()]);
  } catch {
    throw new GroupChangedError();
  }
}

export function groupSnapshot(manifest: Manifest): WorkspaceSnapshot {
  return { items: [], drafts: [], undoDeleteIds: [], groups: manifest.groups };
}

export function groupOutcomeMatches(
  manifest: Manifest,
  change: GroupCatalogChange,
) {
  const command =
    change.outcome ??
    (change.attempt?.membership
      ? {
          type: 'editGroupMemberships' as const,
          edits: [change.attempt.membership],
        }
      : change.request);
  return groupStateMatches(manifest, command);
}

export async function validateCatalogMetadata(
  db: CatalogDatabase,
  manifest: Manifest,
) {
  const { groups, undoDeleteIds } = manifest;
  if (utf8Bytes(JSON.stringify({ groups, undoDeleteIds })) > MAX_METADATA)
    throw Error('The groups and memberships exceed the backup limit.');
  const trees = await db.headers
    .where('[epoch+kind]')
    .equals([manifest.epoch, 'tree'])
    .limit(maxPinned + 1)
    .primaryKeys();
  const pinned = new Set(trees.map(([, key]) => key));
  for (const group of manifest.groups ?? [])
    for (const id of group.itemIds) pinned.add(exactKey(id));
  if (pinned.size > maxPinned)
    throw Error(
      `The sidebar exceeds its limit of ${maxPinned} distinct trees and grouped notes. Reduce the number of trees or notes in Favorites and groups, then try again.`,
    );
}

export async function applyCatalogGroups(
  db: CatalogDatabase,
  manifest: Manifest,
  change: GroupCatalogChange,
) {
  const { request, attempt } = change;
  const snapshot = groupSnapshot(manifest);
  const scopes = await groupScopes(db, manifest.epoch, request);
  const changed = applyGroupWrite(snapshot, request, attempt, false, scopes);
  if (!changed) return;
  manifest.groups = snapshot.groups;
  if (
    (change.outcome && !groupStateMatches(manifest, change.outcome)) ||
    (attempt?.membership &&
      !groupStateMatches(manifest, {
        type: 'editGroupMemberships',
        edits: [attempt.membership],
      }))
  )
    throw new GroupChangedError();
  await validateCatalogMetadata(db, manifest);
}
