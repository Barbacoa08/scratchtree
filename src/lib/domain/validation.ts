import {
  MAX_SOURCE,
  MAX_V8_ITEMS,
  MAX_V8_DRAFTS,
  MAX_ENVELOPE,
  MAX_GROUP_NAME_LENGTH,
  FAVORITES_GROUP_ID,
  FAVORITES_GROUP_NAME,
  groupNameKey,
  COLORS,
  type WorkspaceSnapshot,
  type AppError,
  type Item,
  type NoteGroup,
} from './notes';
import { composeOwner, scopeIndex } from './hierarchy';
import { fitsUtf8 } from './utf8';
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const fields = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
const integer = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export const uuid = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const invalid = (
  message = 'Invalid library fields or references.',
): AppError => ({ code: 'invalid_backup', message });

export function validNoteGroup(
  value: unknown,
  items?: Pick<ReadonlySet<string>, 'has'>,
): value is NoteGroup {
  if (
    !record(value) ||
    !fields(value, ['id', 'name', 'itemIds']) ||
    (value.id !== FAVORITES_GROUP_ID && !uuid(value.id)) ||
    typeof value.name !== 'string' ||
    !value.name ||
    value.name !== value.name.trim() ||
    value.name.length > MAX_GROUP_NAME_LENGTH ||
    (value.id === FAVORITES_GROUP_ID && value.name !== FAVORITES_GROUP_NAME) ||
    !Array.isArray(value.itemIds)
  )
    return false;
  const members = new Set<string>();
  for (const id of value.itemIds) {
    if (!uuid(id) || (items && !items.has(id)) || members.has(id.toLowerCase()))
      return false;
    members.add(id.toLowerCase());
  }
  return true;
}

function validNoteGroups(value: unknown, items: ReadonlyMap<string, Item>) {
  if (!Array.isArray(value) || value[0]?.id !== FAVORITES_GROUP_ID)
    return false;
  const ids = new Set<string>(),
    names = new Set<string>();
  for (const group of value) {
    if (!validNoteGroup(group, items)) return false;
    const id = group.id.toLowerCase(),
      name = groupNameKey(group.name);
    if (ids.has(id) || names.has(name)) return false;
    ids.add(id);
    names.add(name);
  }
  return true;
}

/** Validate an in-memory snapshot independently of any backup file format. */
export function validateSnapshot(value: unknown): WorkspaceSnapshot | AppError {
  const snapshot = validateSnapshotStructure(value);
  if ('code' in snapshot) return snapshot;
  if (!fitsUtf8(JSON.stringify(snapshot), MAX_ENVELOPE))
    return invalid(
      'Backup exceeds the 10 MiB capacity. The original is retained.',
    );
  return snapshot;
}

/** Validate fields and references when the containing backup supplies the byte limit. */
export function validateSnapshotStructure(
  value: unknown,
): WorkspaceSnapshot | AppError {
  const s = value;
  if (
    !record(s) ||
    !fields(s, [
      'items',
      'drafts',
      'undoDeleteIds',
      ...(Object.hasOwn(s, 'groups') ? ['groups'] : []),
    ]) ||
    !Array.isArray(s.items) ||
    !Array.isArray(s.drafts) ||
    s.items.length > MAX_V8_ITEMS ||
    s.drafts.length > MAX_V8_DRAFTS
  )
    return invalid();
  const items = s.items as Item[];
  const ids = new Set<string>();
  const index = new Map<string, Item>();
  let hasParents = false;
  for (const x of items) {
    if (
      !record(x) ||
      !fields(x, [
        'id',
        'parentId',
        'kind',
        'markdown',
        'done',
        'color',
        'position',
        'createdAt',
        'updatedAt',
        'deletedAt',
        'restoreParentId',
        'restoreIndex',
      ]) ||
      !uuid(x.id) ||
      ids.has(x.id.toLowerCase()) ||
      (x.parentId !== null && !uuid(x.parentId)) ||
      !['note', 'tree'].includes(x.kind as string) ||
      typeof x.markdown !== 'string' ||
      !fitsUtf8(x.markdown, MAX_SOURCE) ||
      typeof x.done !== 'boolean' ||
      (x.color !== null &&
        !COLORS.includes(x.color as (typeof COLORS)[number])) ||
      !integer(x.position) ||
      !integer(x.createdAt) ||
      !integer(x.updatedAt) ||
      x.updatedAt < x.createdAt ||
      (x.deletedAt !== null && !integer(x.deletedAt)) ||
      (x.restoreParentId !== null && !uuid(x.restoreParentId)) ||
      (x.restoreIndex !== null && !integer(x.restoreIndex))
    )
      return invalid();
    ids.add(x.id.toLowerCase());
    index.set(x.id, x);
    if (x.parentId !== null) hasParents = true;
  }
  // scopeIndex already validates every parent edge and cycle. A root-only
  // library has no edges to check, and explicit deletions are all Trash roots.
  let scopes: ReturnType<typeof scopeIndex> | undefined;
  try {
    if (hasParents) scopes = scopeIndex(items);
  } catch {
    return invalid();
  }
  if (Object.hasOwn(s, 'groups') && !validNoteGroups(s.groups, index))
    return invalid();
  const ranks = new Map<string, Set<number>>();
  for (const x of items) {
    if (
      x.deletedAt !== null
        ? x.parentId !== null && scopes?.get(x.parentId) !== 'trash'
        : x.restoreParentId !== null || x.restoreIndex !== null
    )
      return invalid();
    if (
      x.restoreParentId !== null &&
      (x.restoreIndex === null || !index.has(x.restoreParentId))
    )
      return invalid();
    // Only roots split their sibling positions between live and Trash.
    // Neither name can collide with a parent UUID.
    const owner = x.parentId ?? (x.deletedAt === null ? 'live' : 'trash');
    const siblings = ranks.get(owner);
    if (siblings) {
      if (siblings.has(x.position)) return invalid();
      siblings.add(x.position);
    } else ranks.set(owner, new Set([x.position]));
  }
  const keys = new Set<string>();
  for (const d of s.drafts) {
    if (
      !record(d) ||
      !fields(d, ['key', 'markdown', 'revision', 'updatedAt']) ||
      typeof d.key !== 'string' ||
      keys.has(d.key.toLowerCase()) ||
      typeof d.markdown !== 'string' ||
      !fitsUtf8(d.markdown, MAX_SOURCE) ||
      !integer(d.revision) ||
      !integer(d.updatedAt)
    )
      return invalid();
    const owner = composeOwner(d.key);
    if (
      owner
        ? owner.ownerId !== null && !index.has(owner.ownerId)
        : !uuid(d.key) || !index.has(d.key)
    )
      return invalid();
    keys.add(d.key.toLowerCase());
  }
  if (!Array.isArray(s.undoDeleteIds) || s.undoDeleteIds.length > items.length)
    return invalid();
  // Visit sparse slots too. JSON would encode each hole as a null reference.
  const deleted = new Set<string>();
  for (const id of s.undoDeleteIds) {
    if (!uuid(id) || deleted.has(id) || index.get(id)?.deletedAt == null)
      return invalid();
    deleted.add(id);
  }
  return s as unknown as WorkspaceSnapshot;
}
