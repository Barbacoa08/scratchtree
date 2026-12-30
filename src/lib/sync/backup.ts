import {
  MAX_ENVELOPE,
  MAX_SOURCE,
  type AppError,
  type Draft,
  type Item,
  type NoteGroup,
  type WorkspaceSnapshot,
} from '../domain/notes';
import { fitsUtf8, utf8Bytes as bytes } from '../domain/utf8';
import { uuid, validateSnapshotStructure } from '../domain/validation';

type RecoveryFacts = {
  id: string;
  reason: 'rejected' | 'purged' | 'replaced' | 'detached-conflict' | 'unknown';
  originEpoch: string;
  recordedAt: number;
};
/** Portable device-only recovery; each variant retains exactly its own identity and content. */
export type RecoveryRecord = RecoveryFacts &
  (
    | { kind: 'source'; itemId: string; markdown: string }
    | { kind: 'draft'; draftKey: string; markdown: string }
    | { kind: 'library'; snapshot: WorkspaceSnapshot }
  );
/** Resolve the provisional checkpoint before an older archive with identical text. */
export function matchingSource(
  records: readonly RecoveryRecord[],
  epoch: string,
  source: { id: string; markdown: string },
) {
  let prior: RecoveryRecord | undefined;
  for (const record of records) {
    if (
      record.kind !== 'source' ||
      record.itemId !== source.id ||
      record.originEpoch !== epoch ||
      record.markdown !== source.markdown
    )
      continue;
    if (record.reason === 'unknown') return record;
    prior ??= record;
  }
  return prior;
}

export interface BackupV8 {
  format: 'scratchtree';
  version: 8;
  exportedAt: string;
  library: { items: Item[]; purgedIds: string[]; groups?: NoteGroup[] };
  device: {
    drafts: Draft[];
    undoDeleteIds: string[];
    recovery: RecoveryRecord[];
  };
}
type BackupContents = Omit<BackupV8, 'format' | 'version' | 'exportedAt'>;
const jsonBytes = (value: unknown) => bytes(JSON.stringify(value));
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const fields = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const invalid = (
  message = 'Invalid library fields or references.',
): AppError => ({ code: 'invalid_backup', message });
const markdown = (value: unknown): value is string =>
  typeof value === 'string' && fitsUtf8(value, MAX_SOURCE);
const draftKey = (value: unknown): value is string =>
  uuid(value) ||
  value === 'compose' ||
  value === 'compose:trash' ||
  (typeof value === 'string' &&
    value.startsWith('compose:') &&
    uuid(value.slice(8)));
function validRecovery(value: unknown): value is RecoveryRecord {
  if (
    !record(value) ||
    !uuid(value.id) ||
    ![
      'rejected',
      'purged',
      'replaced',
      'detached-conflict',
      'unknown',
    ].includes(value.reason as string) ||
    typeof value.originEpoch !== 'string' ||
    !value.originEpoch.length ||
    !fitsUtf8(value.originEpoch, 128) ||
    !Number.isSafeInteger(value.recordedAt) ||
    (value.recordedAt as number) < 0
  )
    return false;
  const common = ['id', 'reason', 'originEpoch', 'recordedAt', 'kind'];
  if (value.kind === 'source')
    return (
      fields(value, [...common, 'itemId', 'markdown']) &&
      uuid(value.itemId) &&
      markdown(value.markdown)
    );
  if (value.kind === 'draft')
    return (
      fields(value, [...common, 'draftKey', 'markdown']) &&
      draftKey(value.draftKey) &&
      markdown(value.markdown)
    );
  if (value.kind === 'library')
    return (
      fields(value, [...common, 'snapshot']) &&
      !('code' in validateSnapshotStructure(value.snapshot))
    );
  return false;
}
export function validateCloudBackup(text: string): BackupV8 | AppError {
  if (!fitsUtf8(text, MAX_ENVELOPE))
    return invalid('Backup exceeds the 10 MiB capacity.');
  const backup = decodeCloudBackup(text);
  if ('code' in backup) return backup;
  if (!fitsUtf8(JSON.stringify(backup), MAX_ENVELOPE))
    return invalid(
      'Backup exceeds the 10 MiB capacity. The original is retained.',
    );
  return backup;
}

/** Decode the exact JSON payload after the caller has checked its input size. */
function decodeCloudBackup(text: string): BackupV8 | AppError {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid('Backup must be valid JSON.');
  }
  return validateBackupValue(value);
}

function validateBackupValue(value: unknown): BackupV8 | AppError {
  if (
    !record(value) ||
    !fields(value, ['format', 'version', 'exportedAt', 'library', 'device']) ||
    value.format !== 'scratchtree' ||
    value.version !== 8 ||
    typeof value.exportedAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.exportedAt) ||
    !Number.isFinite(Date.parse(value.exportedAt)) ||
    new Date(value.exportedAt).toISOString() !== value.exportedAt
  )
    return invalid();
  const library = value.library,
    device = value.device;
  if (
    !record(library) ||
    !fields(library, [
      'items',
      'purgedIds',
      ...(Object.hasOwn(library, 'groups') ? ['groups'] : []),
    ]) ||
    !record(device) ||
    !fields(device, ['drafts', 'undoDeleteIds', 'recovery']) ||
    !Array.isArray(library.purgedIds) ||
    !Array.isArray(device.recovery)
  )
    return invalid();
  const snapshot = validateSnapshotStructure({
    items: library.items,
    drafts: device.drafts,
    undoDeleteIds: device.undoDeleteIds,
    ...(Object.hasOwn(library, 'groups') ? { groups: library.groups } : {}),
  });
  if ('code' in snapshot) return snapshot;
  const purged = new Set<string>();
  for (const id of library.purgedIds) {
    if (!uuid(id) || purged.has(id.toLowerCase())) return invalid();
    purged.add(id.toLowerCase());
  }
  if (
    purged.size &&
    snapshot.items.some(({ id }) => purged.has(id.toLowerCase()))
  )
    return invalid();
  const recovery = new Set<string>();
  for (const entry of device.recovery) {
    if (!validRecovery(entry) || recovery.has(entry.id.toLowerCase()))
      return invalid();
    recovery.add(entry.id.toLowerCase());
  }
  return value as unknown as BackupV8;
}
export class LibraryCapacityError extends Error {}
const envelope = (backup: BackupContents, exportedAt: string): BackupV8 => ({
  ...backup,
  format: 'scratchtree',
  version: 8,
  exportedAt,
});

function checkCapacity(byteLength: number) {
  if (byteLength > MAX_ENVELOPE)
    throw new LibraryCapacityError('Backup exceeds the 10 MiB capacity.');
}

// IndexedDB projects data properties, never accessors or proxies. After strict
// validation the leaves are finite numbers, booleans, strings, or null. Check
// every container for custom serialization before relying on that projection.
function hasCustomEncoding(backup: BackupV8) {
  const { library, device } = backup;
  const custom = (entry: object) => 'toJSON' in entry;
  const snapshot = (value: WorkspaceSnapshot) =>
    custom(value.items) ||
    value.items.some(custom) ||
    custom(value.drafts) ||
    value.drafts.some(custom) ||
    custom(value.undoDeleteIds) ||
    (value.groups &&
      (custom(value.groups) ||
        value.groups.some((g) => custom(g) || custom(g.itemIds))));
  return (
    custom(backup) ||
    custom(library) ||
    custom(device) ||
    custom(library.purgedIds) ||
    custom(device.recovery) ||
    snapshot({
      items: library.items,
      groups: library.groups,
      drafts: device.drafts,
      undoDeleteIds: device.undoDeleteIds,
    }) ||
    device.recovery.some(
      (entry) =>
        custom(entry) ||
        (entry.kind === 'library' &&
          (custom(entry.snapshot) || snapshot(entry.snapshot))),
    )
  );
}

function validStoreProjection(value: BackupV8) {
  try {
    const checked = validateBackupValue(value);
    return !('code' in checked) && !hasCustomEncoding(checked);
  } catch (error) {
    // Stored arrays can shadow built-in methods with properties JSON ignores.
    if (!(error instanceof TypeError)) throw error;
    return false;
  }
}

function serializeEnvelope(value: BackupV8, source: 'store' | 'export') {
  const text = JSON.stringify(value);
  const byteLength = bytes(text);
  checkCapacity(byteLength);
  // Always validate actual exports. Fall back to the same validation when
  // JSON can omit undefined properties or invoke a custom serializer.
  if (source === 'export' || !validStoreProjection(value)) {
    const checked = decodeCloudBackup(text);
    if ('code' in checked) throw new Error(checked.message);
  }
  return { text, byteLength };
}

/** Count a freshly projected, structured-cloneable store view. */
export function measureCloudBackup(backup: BackupContents) {
  return serializeEnvelope(envelope(backup, new Date().toISOString()), 'store')
    .byteLength;
}

export function serializeCloudBackup(
  backup: BackupContents,
  exportedAt = new Date().toISOString(),
) {
  return serializeEnvelope(envelope(backup, exportedAt), 'export');
}

export function encodeCloudBackup(backup: BackupContents, exportedAt?: string) {
  return serializeCloudBackup(backup, exportedAt).text;
}

/** The byte count must come from a freshly validated baseline. Compare the
 * envelope without its items, then account for each changed item and comma. */
export function validateIndexedBackup(
  before: BackupContents,
  beforeBytes: number,
  after: BackupContents,
  changes: readonly { before?: Item; after?: Item }[],
) {
  const commas = (items: Item[]) => Math.max(0, items.length - 1);
  // Valid export timestamps have a fixed serialized length.
  const exportedAt = new Date().toISOString();
  const withoutItems = (backup: BackupContents) =>
    jsonBytes(
      envelope(
        {
          ...backup,
          library: { ...backup.library, items: [] },
        },
        exportedAt,
      ),
    );
  let total =
    beforeBytes +
    commas(after.library.items) -
    commas(before.library.items) +
    withoutItems(after) -
    withoutItems(before);
  for (const change of changes) {
    if (change.before) total -= jsonBytes(change.before);
    if (change.after) total += jsonBytes(change.after);
  }
  checkCapacity(total);
  const checked = validateBackupValue(envelope(after, exportedAt));
  if ('code' in checked) throw new Error(checked.message);
  return total;
}
