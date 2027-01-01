import { composeOwner, scopeIndex } from '../domain/hierarchy';
import {
  COLORS,
  FAVORITES_GROUP_ID,
  MAX_SOURCE,
  groupNameKey,
  type Draft,
  type Item,
} from '../domain/notes';
import { utf8Bytes } from '../domain/utf8';
import { uuid, validNoteGroup } from '../domain/validation';
import { encodeCloudBackup, type RecoveryRecord } from '../sync/backup';
import { expiredTrashIds } from '../domain/trash-retention';
import {
  exactKey,
  LIMITS,
  ownerKey,
  type Manifest,
  type Order,
  type Profile,
} from './database';

export type Metadata = Pick<Manifest, 'groups' | 'undoDeleteIds'>;
export type Counts = Required<
  Pick<
    Manifest,
    'items' | 'bytes' | 'drafts' | 'draftBytes' | 'purges' | 'recovery'
  >
>;
export interface TransferSummary extends Counts {
  expiredTrash: boolean;
  checksum: string;
  trees: number;
  pinned: number;
  trash: number;
  groups: number;
}
export type Row =
  | ['item', Item]
  | ['draft', Draft]
  | ['purge', string, number]
  | ['recovery', RecoveryRecord];
export const MAX_METADATA = 32 * 1024 * 1024;
export function validateCatalogDraft(
  draft: Draft,
  has: (id: string) => boolean,
) {
  check(
    fields(draft, ['key', 'markdown', 'revision', 'updatedAt']) &&
      typeof draft.key === 'string' &&
      typeof draft.markdown === 'string' &&
      draft.markdown.length <= MAX_SOURCE &&
      integer(draft.revision) &&
      integer(draft.updatedAt),
  );
  const parent = composeOwner(draft.key);
  check(
    parent ? parent.ownerId === null || has(parent.ownerId) : has(draft.key),
  );
  const size = utf8Bytes(draft.markdown);
  check(size <= MAX_SOURCE);
  return size;
}

export function check(
  ok: unknown,
  message = 'Invalid catalog transfer.',
): asserts ok {
  if (!ok) throw Error(message);
}
export function fields(value: unknown, keys: string[]) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
export const integer = (v: unknown) =>
  Number.isSafeInteger(v) && (v as number) >= 0;
export function validateProfile(p: Profile) {
  check(
    p?.kind === 'local'
      ? fields(p, ['kind'])
      : p?.kind === 'offline' &&
          fields(p, ['kind', 'account']) &&
          typeof p.account === 'string' &&
          p.account.trim() !== '' &&
          p.account.length <= 1024,
  );
}
export function sameProfile(a: Profile, b: Profile) {
  validateProfile(a);
  validateProfile(b);
  return (
    a.kind === b.kind &&
    (a.kind === 'local' || (b.kind === 'offline' && a.account === b.account))
  );
}
type Edge = Pick<
  Item,
  | 'id'
  | 'parentId'
  | 'kind'
  | 'position'
  | 'deletedAt'
  | 'restoreParentId'
  | 'createdAt'
>;
export const owner = (x: Pick<Item, 'parentId' | 'deletedAt'>) =>
  ownerKey({
    itemId: x.parentId,
    scope: x.deletedAt === null ? 'live' : 'trash',
  });

function unique(keys: Set<string>, id: string) {
  const k = id.toLowerCase();
  check(!keys.has(k), 'Duplicate identity.');
  keys.add(k);
}

// The portable validator checks serialized recovery. Reject any additional
// in-memory properties or values that JSON would omit or silently coerce.
function portable(value: unknown): void {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    integer(value)
  )
    return;
  if (Array.isArray(value)) {
    check(Object.keys(value).length === value.length);
    for (const child of value) portable(child);
    return;
  }
  check(
    typeof value === 'object' &&
      Object.getPrototypeOf(value) === Object.prototype,
  );
  for (const child of Object.values(value)) portable(child);
}

// Account for every exact identity and portable record before deciding
// whether a reviewed batch can join the ordinary recovery archive.
export class RecoveryValidation {
  private ids = new Set<string>();
  private bytes = 0;

  accept(record: RecoveryRecord) {
    const text = encodeCloudBackup({
      library: { items: [], purgedIds: [] },
      device: { drafts: [], undoDeleteIds: [], recovery: [record] },
    });
    portable(record);
    unique(this.ids, record.id);
    const size = utf8Bytes(text);
    this.bytes += size;
    return size;
  }

  get fits() {
    return this.bytes <= MAX_METADATA;
  }
}

/** Keep the relationship graph and counters, never the note or draft text. */
export class TransferValidation {
  readonly counts: Counts = {
    items: 0,
    bytes: 0,
    drafts: 0,
    draftBytes: 0,
    purges: 0,
    recovery: 0,
  };
  private edges = new Map<string, Edge>();
  private identities = new Set<string>();
  private draftKeys = new Set<string>();
  private recovery = new RecoveryValidation();
  private phase = 0;
  constructor(readonly metadata: Metadata) {
    check(
      fields(
        metadata,
        Object.hasOwn(metadata, 'groups')
          ? ['groups', 'undoDeleteIds']
          : ['undoDeleteIds'],
      ),
    );
    check(
      Array.isArray(metadata.undoDeleteIds) &&
        metadata.undoDeleteIds.length <= LIMITS.items,
    );
    if (Object.hasOwn(metadata, 'groups'))
      check(Array.isArray(metadata.groups));
    check(utf8Bytes(JSON.stringify(metadata)) <= MAX_METADATA);
  }
  private note(x: Item) {
    check(
      fields(x, [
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
      ]) &&
        uuid(x.id) &&
        (x.parentId === null || uuid(x.parentId)) &&
        (x.kind === 'note' || x.kind === 'tree') &&
        typeof x.markdown === 'string' &&
        x.markdown.length <= MAX_SOURCE &&
        typeof x.done === 'boolean' &&
        (x.color === null || COLORS.includes(x.color)) &&
        integer(x.position) &&
        integer(x.createdAt) &&
        integer(x.updatedAt) &&
        x.createdAt <= x.updatedAt &&
        (x.deletedAt === null
          ? x.restoreParentId === null && x.restoreIndex === null
          : integer(x.deletedAt) &&
            (x.restoreParentId === null ||
              (uuid(x.restoreParentId) && x.restoreIndex !== null)) &&
            (x.restoreIndex === null || integer(x.restoreIndex))),
    );
    unique(this.identities, x.id);
    const { id, kind, parentId, position, deletedAt, restoreParentId } = x;
    this.edges.set(id, {
      createdAt: x.createdAt,
      id,
      kind,
      parentId,
      position,
      deletedAt,
      restoreParentId,
    });
    const size = utf8Bytes(x.markdown);
    this.counts.bytes += size;
    check(++this.counts.items <= LIMITS.items && size <= MAX_SOURCE);
    return size;
  }
  private draft(d: Draft) {
    const size = validateCatalogDraft(d, (id) => this.edges.has(id));
    unique(this.draftKeys, d.key);
    this.counts.draftBytes += size;
    check(++this.counts.drafts <= LIMITS.drafts);
    return size;
  }
  // Incoming pulls validate the saved graph before asking the editor for
  // permission. Complete that plan with the exact draft set at admission.
  // Ordered backup streams continue to use accept() for every row.
  async incomingDrafts(drafts: AsyncIterable<Draft>) {
    this.draftKeys.clear();
    this.counts.drafts = this.counts.draftBytes = 0;
    for await (const draft of drafts) {
      this.draft(draft);
      check(
        this.counts.bytes + this.counts.draftBytes <= LIMITS.bytes,
        'Catalog source capacity exceeded.',
      );
    }
  }
  accept(row: Row): number {
    const phase = ['item', 'draft', 'purge', 'recovery'].indexOf(row[0]);
    check(phase >= this.phase && row.length === (row[0] === 'purge' ? 3 : 2));
    this.phase = phase;
    let size = 0;
    switch (row[0]) {
      case 'item':
        size = this.note(row[1]);
        break;
      case 'draft':
        size = this.draft(row[1]);
        break;
      case 'purge':
        check(integer(row[2]) && ++this.counts.purges <= LIMITS.purges);
        unique(this.identities, exactKey(row[1]));
        break;
      case 'recovery':
        size = this.recovery.accept(row[1]);
        check(this.recovery.fits);
        this.counts.recovery++;
        break;
    }
    check(
      this.counts.bytes + this.counts.draftBytes <= LIMITS.bytes,
      'Catalog source capacity exceeded.',
    );
    return size;
  }
  finish(epoch: string): Order[] {
    return this.validateOrders(epoch).orders;
  }
  private validateOrders(epoch: string) {
    const { groups, undoDeleteIds } = this.metadata;
    if (groups) {
      check(groups[0]?.id === FAVORITES_GROUP_ID);
      const ids = new Set<string>(),
        names = new Set<string>();
      for (const g of groups) {
        check(validNoteGroup(g, this.edges));
        unique(ids, g.id);
        unique(names, groupNameKey(g.name));
      }
    }
    const deleted = new Set<string>();
    for (const id of undoDeleteIds) {
      check(this.edges.get(id)?.deletedAt != null && !deleted.has(id));
      deleted.add(id);
    }
    const scopes = scopeIndex(this.edges.values());
    const lists = new Map<string, Edge[]>();
    for (const edge of this.edges.values()) {
      if (edge.deletedAt !== null && edge.parentId !== null)
        check(scopes.get(edge.parentId) === 'trash');
      if (edge.restoreParentId !== null)
        check(this.edges.has(edge.restoreParentId));
      const key = owner(edge);
      const list = lists.get(key);
      if (list) list.push(edge);
      else lists.set(key, [edge]);
    }
    const orders: Order[] = [];
    for (const [owner, list] of lists) {
      list.sort((a, b) => a.position - b.position);
      const ids: string[] = [];
      let sparse = false;
      for (let i = 0; i < list.length; i++) {
        check(
          i === 0 || list[i - 1].position !== list[i].position,
          'Duplicate sibling position.',
        );
        ids.push(list[i].id);
        if (list[i].position !== i) sparse = true;
      }
      orders.push({
        epoch,
        owner,
        ids,
        ...(sparse && { positions: list.map((x) => x.position) }),
      });
    }
    return { orders, scopes };
  }
  validateTransfer(epoch: string) {
    const { orders, scopes } = this.validateOrders(epoch);
    const { groups } = this.metadata;
    let trees = 0,
      trash = 0;
    const pinned = new Set<string>();
    for (const group of groups ?? [])
      for (const id of group.itemIds) pinned.add(id);
    for (const edge of this.edges.values()) {
      if (edge.kind === 'tree') {
        pinned.add(edge.id);
        trees++;
      }
      if (scopes.get(edge.id) === 'trash') trash++;
    }
    return {
      orders,
      summary: {
        ...this.counts,
        trees,
        pinned: pinned.size,
        expiredTrash:
          trash > 0 &&
          expiredTrashIds([...this.edges.values()], Date.now()).length > 0,
        trash,
        groups: groups?.length ?? 0,
      },
    };
  }
}
