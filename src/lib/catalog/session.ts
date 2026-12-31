import { DisplayCache } from './display-cache';
import {
  MAX_SOURCE,
  type Draft,
  type Item,
  type Location,
  type NavigationHeader,
  type SavedUsage,
} from '../domain/notes';
import { composeKey, composeOwner, itemLabel } from '../domain/hierarchy';
import { utf8Bytes } from '../domain/utf8';
import { canonicalJson, historyOperationId } from '../sync/intents';
import { checkStructuralIntent } from './structure-intent';
import { liveMoveRows } from './live-move';
import { receiptCommand } from './structure-receipt';
import {
  applyStructure,
  readStructureRows,
  type StructureIndex,
  type StructureRows,
} from './structure-writes';
import type {
  HistoryItemEvidence,
  TransitionLocation,
} from '../platform/workspace';
import { captureGroupHistory, type GroupCommand } from '../domain/groups';
import {
  validateCatalogMetadata,
  applyCatalogGroups,
  applyMetadata,
  checkMetadata,
  groupScopes,
  groupSnapshot,
  readNoteMetadata,
} from './metadata';
import {
  CatalogDatabase,
  LIMITS,
  matchesSource,
  exactKey,
  ownerKey,
  splitItem,
  type Change,
  type Command,
  type Header,
  type Source,
  type Manifest,
  type Order,
  type Profile,
  type Receipt,
  type SnapshotHeader,
} from './database';

// A page never represents the whole library. Its order is complete for
// one owner. Structural changes use the authoritative database, not the page.
export interface CatalogPage {
  bound: SnapshotHeader;
  location: Location;
  order: readonly string[];
  total: number;
  start: number;
  items: Item[];
  drafts: Draft[];
}
function valid(
  ok: unknown,
  message = 'The library changed. Reload before continuing.',
): asserts ok {
  if (!ok) throw Error(message);
}
const counter = (n: number) => Number.isSafeInteger(n) && n >= 0;
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
export function verifyManifest(
  m: Manifest | undefined,
  profile: Profile,
): asserts m is Manifest {
  valid(
    m &&
      m.key === 'active' &&
      same(profile, m.profile) &&
      (profile.kind === 'local' ||
        (profile.kind === 'offline' && !!profile.account)),
  );
  exactKey(m.epoch);
  valid(
    [
      m.items,
      m.drafts,
      m.bytes,
      m.draftBytes,
      m.purges,
      m.sequence,
      m.revision,
      m.pending,
    ].every(counter),
  );
  valid(
    m.items <= LIMITS.items &&
      m.drafts <= LIMITS.drafts &&
      m.purges <= LIMITS.purges &&
      m.bytes + m.draftBytes <= LIMITS.bytes &&
      m.sequence <= m.revision &&
      (m.incomingRevision === undefined ||
        (counter(m.incomingRevision) &&
          m.incomingRevision <= m.revision &&
          profile.kind === 'local')) &&
      m.pending <= m.sequence &&
      (profile.kind !== 'local' ||
        (m.pending === 0 && !Object.hasOwn(m, 'confirmed'))),
    'Invalid catalog accounting.',
  );
}
function headerOf(m: Manifest): SnapshotHeader {
  return {
    profile: structuredClone(m.profile),
    epoch: m.epoch,
    revision: m.revision,
    sequence: m.sequence,
  };
}
function textSize(text: string) {
  valid(typeof text === 'string');
  const size = utf8Bytes(text);
  valid(size <= MAX_SOURCE, 'Note source exceeds 1 MiB.');
  return size;
}
export function checkCommand(c: Command) {
  exactKey(c.id);
  valid(counter(c.at));
  const a = c.change;
  if (a.kind === 'structure') {
    checkStructuralIntent(a.intent);
    const id = historyOperationId(a.intent);
    valid(id === undefined || id === c.id);
    return;
  }
  if (a.kind === 'metadata') return checkMetadata(a);
  if (a.kind === 'groups') {
    if (a.attempt) valid(a.attempt.id === c.id);
    return;
  }
  if (a.kind === 'capture') {
    exactKey(a.request.id);
    textSize(a.request.markdown);
    valid(
      a.request.markdown.trim() &&
        a.request.draft.key === composeKey(a.request.location) &&
        counter(a.request.draft.revision),
      'Invalid submission.',
    );
  } else {
    exactKey(a.id);
    if (a.kind === 'edit') {
      textSize(a.markdown);
      valid(a.draft.key === a.id && counter(a.draft.revision));
    } else if (a.kind === 'done') valid(typeof a.done === 'boolean');
    else
      valid((a.kind === 'move' || a.kind === 'trash') && counter(a.position));
  }
}
async function checkedHeader(db: CatalogDatabase, epoch: string, id: string) {
  const key = exactKey(id);
  return requireHeader(await db.headers.get([epoch, key]), epoch, key, id);
}
function requireHeader(
  h: Header | undefined,
  epoch: string,
  key: string,
  id: string,
) {
  valid(
    h &&
      h.epoch === epoch &&
      h.key === key &&
      h.id === id &&
      counter(h.version),
  );
  return h;
}
// The caller pins the manifest and all exact ancestor headers in one transaction.
async function readBranch(
  db: CatalogDatabase,
  epoch: string,
  itemId: string,
  forbidden?: string,
  revision?: number,
) {
  let id: string | null = itemId;
  let owner: Header | undefined;
  const seen = new Set<string>();
  let ancestors: Map<string, Header> | undefined;
  let scope: Location['scope'] = 'live';
  while (id !== null) {
    valid(id !== forbidden && !seen.has(id), 'Cyclic destination.');
    valid(seen.size < LIMITS.items);
    seen.add(id);
    // Shallow branches use keyed reads. For a deep branch, prefetch a
    // bounded tree index once in the same transaction and check each exact
    // ancestor as usual.
    if (seen.size === 33) {
      const limit = 4096;
      const trees = db.headers
        .where('[epoch+kind]')
        .equals([epoch, 'tree'])
        .limit(limit + 1);
      if ((await trees.count()) <= limit)
        ancestors = new Map(
          (await trees.toArray()).map((tree) => [tree.key, tree]),
        );
    }
    const key = exactKey(id);
    const row: Header | undefined =
      ancestors?.get(key) ?? (await db.headers.get([epoch, key]));
    if (!row && !owner) return;
    const h: Header = requireHeader(row, epoch, key, id);
    if (revision !== undefined)
      valid(
        h.version <= revision && (h.deletedAt === null || counter(h.deletedAt)),
      );
    if (owner) valid(h.kind === 'tree');
    owner ??= h;
    if (h.deletedAt !== null) scope = 'trash';
    id = h.parentId;
  }
  if (owner) return { owner, scope };
}

// Inspect the same chain as part of the edit, including unmounted ancestors.
async function inspectBranch(
  db: CatalogDatabase,
  epoch: string,
  loc: Location,
  forbidden?: string,
) {
  valid(loc.scope === 'live' || loc.scope === 'trash');
  if (loc.itemId === null) return;
  const branch = await readBranch(db, epoch, loc.itemId, forbidden);
  valid(branch);
  valid(branch.scope === loc.scope, 'Changed location scope.');
  return branch.owner;
}
async function siblings(
  db: CatalogDatabase,
  epoch: string,
  loc: Location,
): Promise<Order> {
  const owner = ownerKey(loc);
  const row = await db.orders.get([epoch, owner]);
  if (!row) return { epoch, owner, ids: [] };
  valid(
    row.owner === owner &&
      row.epoch === epoch &&
      Array.isArray(row.ids) &&
      (!row.positions || row.positions.length === row.ids.length),
  );
  return row;
}
async function materialize(
  db: CatalogDatabase,
  h: Header,
  position: number,
): Promise<Item> {
  return joinSource(h, await db.sources.get([h.epoch, h.key]), position);
}
function joinSource(
  h: Header,
  source: Source | undefined,
  position: number,
): Item {
  const {
    key,
    epoch,
    title,
    bytes,
    sourceVersion: _sourceVersion,
    version: _version,
    ...meta
  } = h;
  valid(
    source &&
      source.key === key &&
      source.epoch === epoch &&
      source.id === meta.id &&
      matchesSource(h, source.version) &&
      textSize(source.markdown) === bytes,
  );
  const item = { ...meta, markdown: source.markdown, position };
  valid(title === itemLabel(item));
  return item;
}
async function putItem(
  db: CatalogDatabase,
  m: Manifest,
  item: Item,
  old?: Header,
) {
  valid(
    counter(item.updatedAt) &&
      counter(item.createdAt) &&
      item.updatedAt >= item.createdAt,
    'Invalid note time.',
  );
  const [header, body] = splitItem(m.epoch, item, m.revision + 1);
  m.bytes += header.bytes - (old?.bytes ?? 0);
  if (!old) {
    m.items++;
    await db.headers.add(header);
    await db.sources.add(body);
  } else {
    valid(old.id === item.id);
    await db.headers.put(header);
    await db.sources.put(body);
  }
}
async function promote(
  db: CatalogDatabase,
  m: Manifest,
  owner: Header | undefined,
  at: number,
) {
  if (!owner || owner.kind === 'tree') return;
  const item = await materialize(db, owner, 0);
  item.kind = 'tree';
  item.updatedAt = Math.max(at, owner.updatedAt + 1);
  await putItem(db, m, item, owner);
}
async function acknowledge(
  db: CatalogDatabase,
  m: Manifest,
  ack: { key: string; revision: number },
  source: string,
) {
  const draft = await db.drafts.get([m.epoch, ack.key]);
  if (!draft || draft.revision > ack.revision) return;
  valid(
    draft.revision < ack.revision || draft.markdown === source,
    'Stale draft.',
  );
  m.drafts--;
  m.draftBytes -= textSize(draft.markdown);
  await db.drafts.delete([m.epoch, ack.key]);
}
// Promotion and empty-tree exit need only the two checked branches. Do not
// materialize an entire catalog to switch between unrelated locations.
async function transition(
  db: CatalogDatabase,
  m: Manifest,
  r: TransitionLocation,
  at: number,
  touched: string[],
) {
  const { from, to, expectedChildId } = r;
  const [origin, destination, children, expected] = await Promise.all([
    inspectBranch(db, m.epoch, from),
    inspectBranch(db, m.epoch, to),
    from.itemId === null ? undefined : siblings(db, m.epoch, from),
    expectedChildId === undefined ? undefined : siblings(db, m.epoch, to),
  ]);
  valid(!origin || origin.kind === 'tree');
  valid(!destination || destination.kind === 'tree' || r.promoteDestination);
  if (expectedChildId !== undefined) {
    const h = await checkedHeader(db, m.epoch, expectedChildId);
    valid(
      expected?.ids.includes(expectedChildId) &&
        h.parentId === to.itemId &&
        (h.parentId !== null ||
          (h.deletedAt !== null) === (to.scope === 'trash')),
    );
  }
  if (origin && from.itemId !== to.itemId && !children?.ids.length) {
    const item = await materialize(db, origin, 0);
    await putItem(db, m, { ...item, kind: 'note' }, origin);
    touched.push(origin.id);
  }
  if (destination?.kind === 'note') {
    await promote(db, m, destination, at);
    touched.push(destination.id);
  }
  await validateCatalogMetadata(db, m);
}

interface WriteEffects {
  index?: StructureIndex;
  previous?: StructureRows;
  next?: StructureRows;
  touched: string[];
}
async function change(
  db: CatalogDatabase,
  m: Manifest,
  c: Command,
  effects: WriteEffects,
) {
  const changedOrders: Order[] = [];
  const a = c.change,
    e = m.epoch;
  if (
    a.kind === 'metadata' ||
    a.kind === 'groups' ||
    a.kind === 'structure' ||
    a.kind === 'trash' ||
    a.kind === 'move'
  )
    valid(
      !(await db.holds.where('epoch').equals(e).count()),
      'Resolve the protected submission before changing saved notes.',
    );
  if (a.kind === 'metadata') {
    effects.touched = await applyMetadata(db, m, a, c.at);
    return changedOrders;
  }
  if (a.kind === 'groups') {
    await applyCatalogGroups(db, m, a);
    return changedOrders;
  }
  if (a.kind === 'structure') {
    if (a.intent.kind === 'transitionLocation') {
      await transition(db, m, a.intent.request, c.at, effects.touched);
      return changedOrders;
    }
    const result = await applyStructure(
      db,
      m,
      a.intent,
      c.at,
      effects.previous,
      effects.index,
    );
    effects.next = result.next;
    effects.touched = result.touched;
    return result.orders;
  }
  if (a.kind === 'capture') {
    const r = a.request,
      loc = r.location;
    const key: [string, string] = [e, exactKey(r.id)];
    const [prior, purged, owner, order] = await Promise.all([
      db.headers.get(key),
      db.tombstones.get(key),
      inspectBranch(db, e, loc),
      siblings(db, e, loc),
    ]);
    valid(
      !prior && !purged && !order.ids.includes(r.id),
      'Creation identity already used.',
    );
    await promote(db, m, owner, c.at);
    if (owner?.kind === 'note') await validateCatalogMetadata(db, m);
    await putItem(db, m, {
      id: r.id,
      kind: 'note',
      parentId: loc.itemId,
      markdown: r.markdown,
      position: order.ids.length,
      createdAt: c.at,
      updatedAt: c.at,
      color: null,
      done: false,
      deletedAt: loc.itemId === null && loc.scope === 'trash' ? c.at : null,
      restoreParentId: null,
      restoreIndex: null,
    });
    order.ids.push(r.id);
    delete order.positions;
    await db.orders.put(order);
    await acknowledge(db, m, r.draft, r.markdown);
    return [order];
  }
  const header = await checkedHeader(db, e, a.id);
  const item = await materialize(db, header, 0);
  item.updatedAt = Math.max(c.at, item.updatedAt + 1);
  if (a.kind === 'edit' || a.kind === 'done') {
    valid(header.version === a.version, 'Newer saved source exists.');
    if (a.kind === 'edit') {
      item.markdown = a.markdown;
      await acknowledge(db, m, a.draft, a.markdown);
    } else item.done = a.done;
  } else {
    valid(
      a.location.scope === 'live' &&
        header.deletedAt === null &&
        header.parentId === a.location.itemId,
    );
    const destination: Location =
      a.kind === 'trash' ? { scope: 'trash', itemId: null } : a.destination;
    valid(
      a.kind === 'trash' || destination.scope === 'live',
      'Cross-area move requires a restore proof.',
    );
    valid(ownerKey(a.location) !== ownerKey(destination));
    const [from, to, owner] = await Promise.all([
      siblings(db, e, a.location),
      siblings(db, e, destination),
      inspectBranch(db, e, destination, a.id),
      inspectBranch(db, e, a.location),
    ]);
    valid(
      from.ids[a.position] === a.id && !to.ids.includes(a.id),
      'Stale ordinal.',
    );
    await promote(db, m, owner, c.at);
    from.ids.splice(a.position, 1);
    to.ids.push(a.id);
    delete from.positions;
    delete to.positions;
    if (from.ids.length) await db.orders.put(from);
    else await db.orders.delete([e, from.owner]);
    await db.orders.put(to);
    changedOrders.push(from, to);
    if (a.kind === 'trash') {
      item.restoreParentId = item.parentId;
      item.restoreIndex = a.position;
      item.deletedAt = item.updatedAt;
      m.undoDeleteIds = [item.id];
    }
    item.parentId = destination.itemId;
  }
  await putItem(db, m, item, header);
  if (a.kind === 'trash' || a.kind === 'move')
    await validateCatalogMetadata(db, m);
  return changedOrders;
}

export class CatalogSession {
  private constructor(
    readonly db: CatalogDatabase,
    private current: Manifest,
    private outstanding: number,
  ) {}
  get interrupted() {
    return this.outstanding;
  }
  get info() {
    return structuredClone(this.current);
  }
  get bound() {
    return headerOf(this.current);
  }
  static async open(db: CatalogDatabase, profile: Profile) {
    return db.transaction('r', [db.manifest, db.holds], async () => {
      const m = await db.manifest.get('active');
      verifyManifest(m, profile);
      return new CatalogSession(
        db,
        m,
        await db.holds.where('epoch').equals(m.epoch).count(),
      );
    });
  }
  private async verify(bound: SnapshotHeader) {
    const m = await this.db.manifest.get('active');
    verifyManifest(m, bound.profile);
    valid(
      m.epoch === bound.epoch &&
        m.revision === bound.revision &&
        m.sequence === bound.sequence,
    );
    return m;
  }
  // A draft checkpoint can advance the revision mid-scan without changing
  // any saved source, ownership, or deletion. Validate the saved sequence.
  private async verifySavedSequence(bound: SnapshotHeader) {
    const m = await this.db.manifest.get('active');
    verifyManifest(m, bound.profile);
    valid(
      m.epoch === bound.epoch &&
        m.sequence === bound.sequence &&
        m.revision >= bound.revision &&
        (m.incomingRevision ?? 0) <= bound.revision,
    );
    return m;
  }
  private savedTrash?: {
    epoch: string;
    sequence: number;
    bytes: Promise<number>;
  };
  async readSavedUsage(
    page: Pick<SnapshotHeader, 'epoch' | 'sequence'>,
    includeTrash: boolean,
  ): Promise<SavedUsage | undefined> {
    const { bound } = this;
    if (page.epoch !== bound.epoch || page.sequence !== bound.sequence) return;
    const m = await this.verifySavedSequence(bound);
    let trashBytes = 0;
    if (includeTrash) {
      let task = this.savedTrash;
      if (task?.sequence !== page.sequence || task.epoch !== page.epoch) {
        task = this.savedTrash = {
          sequence: page.sequence,
          epoch: page.epoch,
          bytes: this.measureTrash(m, bound),
        };
      }
      try {
        trashBytes = await task.bytes;
      } catch (error) {
        if (this.savedTrash === task) this.savedTrash = undefined;
        throw error;
      }
    }
    if (
      this.current.epoch !== page.epoch ||
      this.current.sequence !== page.sequence
    )
      return;
    return { localBytes: m.bytes, trashBytes };
  }

  private async measureTrash(
    { epoch, items, bytes }: Manifest,
    bound: SnapshotHeader,
  ) {
    const { db } = this;
    const root = await db.transaction(
      'r',
      [db.manifest, db.orders],
      async () => {
        await this.verifySavedSequence(bound);
        return siblings(db, epoch, { scope: 'trash', itemId: null });
      },
    );
    const seen = new Set<string>();
    const pending = [{ ids: root.ids, parentId: null as string | null }];
    let trashBytes = 0;
    while (pending.length) {
      const { ids, parentId } = pending.pop()!;
      valid(ids.length <= items - seen.size);
      for (let start = 0; start < ids.length; start += 512) {
        const batch = ids.slice(start, start + 512);
        const keys = batch.map((id): [string, string] => [epoch, exactKey(id)]);
        // Let writers run between batches, including on deep one-child chains.
        // Reject any mix of revisions rather than displaying a partial result.
        await db.transaction(
          'r',
          [db.manifest, db.headers, db.orders],
          async () => {
            await this.verifySavedSequence(bound);
            const rows = await db.headers.bulkGet(keys);
            const owners: [string, string][] = [];
            for (const [i, row] of rows.entries()) {
              const id = batch[i];
              const h = requireHeader(row, epoch, keys[i][1], id);
              valid(
                !seen.has(id) &&
                  h.parentId === parentId &&
                  (parentId !== null || counter(h.deletedAt ?? -1)) &&
                  counter(h.bytes) &&
                  h.bytes <= MAX_SOURCE,
              );
              seen.add(id);
              trashBytes += h.bytes;
              if (h.kind === 'tree') owners.push([epoch, id]);
            }
            const orders = owners.length ? await db.orders.bulkGet(owners) : [];
            for (const [i, order] of orders.entries()) {
              if (!order) continue;
              const owner = owners[i][1];
              valid(
                order.epoch === epoch &&
                  order.owner === owner &&
                  Array.isArray(order.ids),
              );
              if (order.ids.length)
                pending.push({ ids: order.ids, parentId: owner });
            }
          },
        );
      }
    }
    valid(trashBytes <= bytes);
    return trashBytes;
  }

  command(change: Change): Command {
    return {
      id: crypto.randomUUID(),
      bound: this.bound,
      change: structuredClone(change),
      at: Date.now(),
    };
  }
  private structureIndex?: StructureIndex;
  useStructureIndex(index: StructureIndex) {
    this.structureIndex = index;
  }
  private structure?: StructureRows;
  async readStructure(expectedGeneration = this.bound.revision) {
    const { bound, db } = this;
    valid(expectedGeneration === bound.revision);
    const { snapshot, rows } = await db.transaction(
      'r',
      [db.manifest, db.headers, db.orders],
      async () => {
        const m = await this.verify(bound);
        return readStructureRows(db, m, this.structure, this.structureIndex);
      },
    );
    valid(same(this.bound, bound));
    this.structure = rows;
    return snapshot;
  }
  async readLiveMove(
    source: Location,
    destination: Location,
    generation: number,
  ) {
    const { db, bound } = this;
    const from = { ...source },
      to = { ...destination };
    valid(generation === bound.revision);
    const result = await db.transaction(
      'r',
      [db.manifest, db.headers, db.orders],
      async () => {
        const m = await this.verify(bound);
        return (await liveMoveRows(db, m, from, to)).snapshot;
      },
    );
    valid(same(this.bound, bound));
    return result;
  }
  async readHistoryItem(
    id: string,
    expectedGeneration: number,
    includeLocation: boolean,
  ): Promise<HistoryItemEvidence | undefined> {
    const { bound, db } = this;
    valid(expectedGeneration === bound.revision);
    const evidence = await db.transaction(
      'r',
      [db.manifest, db.headers],
      async () => {
        const { epoch, revision } = await this.verify(bound);
        if (includeLocation) {
          const branch = await readBranch(db, epoch, id, undefined, revision);
          if (!branch) return;
          const { owner, scope } = branch;
          valid(owner.kind === 'note' || owner.kind === 'tree');
          return {
            kind: owner.kind,
            location: { itemId: owner.parentId, scope },
          };
        }
        const key = exactKey(id);
        const row = await db.headers.get([epoch, key]);
        if (!row) return;
        const { kind, version } = requireHeader(row, epoch, key, id);
        valid((kind === 'note' || kind === 'tree') && version <= revision);
        return { kind };
      },
    );
    valid(same(this.bound, bound));
    return evidence;
  }
  // Structural Undo can change the scope of an open descendant. Resolve the
  // effective location from its entire parent chain, even off the current page.
  resolveLocation(location: Location): Promise<Location> {
    const { bound, db } = this;
    const { itemId } = location;
    if (itemId === null) return Promise.resolve({ ...location });
    return db.transaction('r', [db.manifest, db.headers], async () => {
      const { epoch, revision } = await this.verify(bound);
      const branch = await readBranch(db, epoch, itemId, undefined, revision);
      valid(branch);
      const { owner, scope } = branch;
      valid(owner.kind === 'note' || owner.kind === 'tree');
      return { itemId: owner.kind === 'tree' ? itemId : owner.parentId, scope };
    });
  }
  header(id: string) {
    const bound = this.bound,
      db = this.db;
    return db.transaction('r', [db.manifest, db.headers], async () => {
      await this.verify(bound);
      return checkedHeader(db, bound.epoch, id);
    });
  }
  metadata(ids: readonly string[]) {
    const { bound, db } = this;
    const exactIds = [...ids];
    return db.transaction('r', [db.manifest, db.headers], async () => {
      await this.verify(bound);
      return readNoteMetadata(db, bound.epoch, exactIds);
    });
  }
  captureGroupHistory(input: GroupCommand, expectedGeneration?: number) {
    const { bound, db } = this;
    const command = structuredClone(input);
    valid(
      expectedGeneration === undefined || expectedGeneration === bound.revision,
    );
    return db.transaction('r', [db.manifest, db.headers], async () => {
      const m = await this.verify(bound);
      const scopes = await groupScopes(db, m.epoch, command);
      return captureGroupHistory(groupSnapshot(m), command, scopes);
    });
  }
  // A window asks for the full sibling identity list independently of its
  // visible subset. Drafts and content are read once in the outer transaction.
  displayOrder(location: Location) {
    const bound = this.bound,
      db = this.db,
      loc = { ...location };
    return db.transaction(
      'r',
      [db.manifest, db.headers, db.orders],
      async () => {
        const { epoch } = await this.verify(bound);
        const [owner, order] = await Promise.all([
          inspectBranch(db, epoch, loc),
          this.lookupOrder(epoch, loc),
        ]);
        valid(!owner || owner.kind === 'tree');
        return {
          bound,
          order: order.ids.slice(),
          ordinal: (id: string) => this.ordinal(order, id),
        };
      },
    );
  }
  read(
    location: Location,
    start: number,
    limit: number,
    near?: string,
  ): Promise<CatalogPage> {
    const bound = this.bound,
      db = this.db,
      loc = { ...location };
    valid(counter(start) && counter(limit) && limit > 0 && limit <= 128);
    return db.transaction(
      'r',
      [db.manifest, db.headers, db.sources, db.orders, db.drafts],
      async () => {
        const { epoch } = await this.verify(bound);
        const [owner, order] = await Promise.all([
          inspectBranch(db, epoch, loc),
          this.lookupOrder(epoch, loc),
        ]);
        valid(!owner || owner.kind === 'tree');
        if (near) {
          const target =
            near === 'tail' ? order.ids.length - 1 : order.ids.indexOf(near);
          start = Math.max(
            0,
            Math.min(target - Math.floor(limit / 2), order.ids.length - limit),
          );
        }
        valid(start <= order.ids.length);
        const ids = order.ids.slice(start, start + limit);
        const work = ids.map(async (id, n) => {
          const h = await checkedHeader(db, epoch, id);
          valid(
            h.parentId === loc.itemId &&
              (loc.itemId !== null ||
                (h.deletedAt !== null) === (loc.scope === 'trash')),
          );
          return materialize(db, h, order.positions?.[start + n] ?? start + n);
        });
        const [items, rows] = await Promise.all([
          Promise.all(work),
          db.drafts.bulkGet(
            [composeKey(loc), ...ids].map((key) => [epoch, key]),
          ),
        ]);
        const drafts = rows.flatMap((row) =>
          row
            ? [
                {
                  key: row.key,
                  markdown: row.markdown,
                  revision: row.revision,
                  updatedAt: row.updatedAt,
                },
              ]
            : [],
        );
        return {
          bound,
          location: loc,
          order: order.ids.slice(),
          total: order.ids.length,
          start,
          items,
          drafts,
        };
      },
    );
  }
  // Immutable for this session until an acknowledged write changes the owner.
  // A different writer changes the revision, so verify() fails before cache use.
  private orders = new Map<string, Order>();
  private ordinals = new WeakMap<Order, Map<string, number>>();
  private ordinal(row: Order, id: string) {
    if (row.ids.length < 256) return row.ids.indexOf(id);
    let positions = this.ordinals.get(row);
    if (!positions) {
      positions = new Map();
      row.ids.forEach((id, i) => positions!.set(id, i));
      valid(
        positions.size === row.ids.length,
        'Duplicate entry in sibling order.',
      );
      this.ordinals.set(row, positions);
    }
    return positions.get(id) ?? -1;
  }
  private async lookupOrder(epoch: string, location: Location) {
    const key = ownerKey(location);
    const cached = this.orders.get(key);
    if (cached) return cached;
    const order = await siblings(this.db, epoch, location);
    this.cacheOrder(order);
    return order;
  }
  private cacheOrder(order: Order) {
    // Each identity occurs in one sibling group. Retain only a bounded
    // number of groups even when almost every note lives in its own tree.
    this.orders.delete(order.owner);
    if (this.orders.size >= 128)
      this.orders.delete(this.orders.keys().next().value!);
    this.orders.set(order.owner, order);
  }

  private noDraft = new Set<string>();
  async displayDrafts(keys: string[]) {
    const { db, bound } = this;
    return db.transaction('r', [db.manifest, db.drafts], async () => {
      const { epoch } = await this.verify(bound);
      const read = keys.filter((key) => !this.noDraft.has(key));
      if (!read.length) return [];
      const rows = await db.drafts.bulkGet(read.map((key) => [epoch, key]));
      const drafts: Draft[] = [];
      for (const [i, row] of rows.entries()) {
        const key = read[i];
        if (row) {
          const { epoch: stored, ...draft } = row;
          valid(
            stored === epoch && draft.key === key,
            'Changed draft binding.',
          );
          drafts.push(draft);
        } else {
          if (this.noDraft.size >= 512)
            this.noDraft.delete(this.noDraft.keys().next().value!);
          this.noDraft.add(key);
        }
      }
      return drafts;
    });
  }
  // Project the sidebar without hydrating any Markdown. This shares the
  // caller's window transaction and the verified owner order used by cards.
  async navigation(maxPinned: number): Promise<NavigationHeader[]> {
    const { db, bound } = this;
    return db.transaction(
      'r',
      [db.manifest, db.headers, db.orders],
      async () => {
        const { epoch, groups } = await this.verify(bound);
        const trees = await db.headers
          .where('[epoch+kind]')
          .equals([epoch, 'tree'])
          .limit(maxPinned + 1)
          .toArray();
        const rows = new Map(trees.map((h) => [h.id, h]));
        const extra = new Set<string>();
        for (const group of groups ?? [])
          for (const id of group.itemIds) if (!rows.has(id)) extra.add(id);
        valid(
          rows.size === trees.length && rows.size + extra.size <= maxPinned,
          'Invalid or oversized sidebar.',
        );
        const ids = [...extra];
        const batchSize = 512;
        for (let start = 0; start < ids.length; start += batchSize) {
          const batch = ids.slice(start, start + batchSize);
          const other = await db.headers.bulkGet(
            batch.map((id) => [epoch, exactKey(id)]),
          );
          for (const [i, h] of other.entries()) {
            const id = batch[i];
            rows.set(id, requireHeader(h, epoch, exactKey(id), id));
          }
        }
        // A deep library can have a separate order for each tree. Keep
        // the number of in-flight order reads bounded in the same snapshot.
        const orders = new Map<string, Promise<Order>>();
        const navigationHeader = async ([id, h]: [string, Header]) => {
          requireHeader(h, epoch, exactKey(id), id);
          const {
            key: _,
            epoch: _epoch,
            bytes: _bytes,
            version: _version,
            sourceVersion: _sourceVersion,
            title,
            ...meta
          } = h;
          valid(
            typeof title === 'string' &&
              title.length <= 64 &&
              Array.from(title).length <= 32 &&
              !/[\r\n]/.test(title),
          );
          const at: Location = {
            itemId: h.parentId,
            scope: h.deletedAt === null ? 'live' : 'trash',
          };
          const key = ownerKey(at);
          let read = orders.get(key);
          if (!read) orders.set(key, (read = this.lookupOrder(epoch, at)));
          const order = await read;
          const i = this.ordinal(order, id);
          valid(i >= 0);
          return {
            ...meta,
            label: title,
            position: order.positions?.[i] ?? i,
          };
        };
        const result: NavigationHeader[] = [];
        const entries = [...rows];
        for (let start = 0; start < entries.length; start += batchSize) {
          const batch = entries.slice(start, start + batchSize);
          const projected = await Promise.all(batch.map(navigationHeader));
          result.push(...projected);
        }
        return result;
      },
    );
  }
  // Hydrate only exact result identities in the same confirmed revision.
  // Resolve their real positions from the full owner sequences.
  private display = new DisplayCache();
  lookup(ids: readonly string[], use: 'stored' | 'display' = 'stored') {
    const bound = this.bound,
      db = this.db,
      keys = [...ids];
    valid(keys.length <= 128);
    return db.transaction(
      'r',
      [db.manifest, db.headers, db.sources, db.orders],
      async () => {
        const { epoch } = await this.verify(bound);
        // The exact ID and epoch are known for both halves. Queue all
        // reads together, then check their versions under this transaction.
        const cache = use === 'display' ? this.display : undefined;
        const rows = keys.map((id) => cache?.get(id));
        const missing = keys.filter((_, i) => !rows[i]);
        const tuples = missing.map((id): [string, string] => [
          epoch,
          exactKey(id),
        ]);
        const [headers, sources] = await Promise.all([
          db.headers.bulkGet(tuples),
          db.sources.bulkGet(tuples),
        ]);
        const groups = new Map<string, Promise<Order>>();
        let next = 0;
        return Promise.all(
          rows.map(async (cached, i) => {
            let h = cached;
            if (!h) {
              const n = next++;
              const header = requireHeader(
                headers[n],
                epoch,
                tuples[n][1],
                keys[i],
              );
              h = joinSource(header, sources[n], 0);
              cache?.add(h, header.bytes);
            }
            const loc: Location = {
              itemId: h.parentId,
              scope: h.deletedAt === null ? 'live' : 'trash',
            };
            const key = ownerKey(loc);
            let order = groups.get(key);
            if (!order) groups.set(key, (order = this.lookupOrder(epoch, loc)));
            const row = await order;
            const ordinal = this.ordinal(row, h.id);
            valid(ordinal >= 0);
            h.position = row.positions?.[ordinal] ?? ordinal;
            return h;
          }),
        );
      },
    );
  }
  // A persisted hold protects input. It cannot grant a new editor authority
  // to advance an earlier queue after a crash or handoff.
  private reservedHere = new Set<string>();
  private acknowledgedHere = new WeakMap<Receipt, string>();
  ownsQueue(id: string, preceding: readonly Receipt[]) {
    return (
      this.reservedHere.has(exactKey(id)) &&
      preceding.every(
        (receipt) =>
          this.acknowledgedHere.get(receipt) === canonicalJson(receipt),
      )
    );
  }
  async reserve(command: Command) {
    const c = structuredClone(command),
      db = this.db,
      epoch = c.bound.epoch;
    checkCommand(c);
    valid(c.change.kind === 'capture' || c.change.kind === 'edit');
    valid(same(c.bound, this.bound));
    const created = await db.transaction(
      'rw',
      [db.manifest, db.holds, db.receipts],
      async () => {
        await this.verify(c.bound);
        const key: [string, string] = [epoch, exactKey(c.id)];
        const existing =
          (await db.receipts.get(key)) ?? (await db.holds.get(key));
        if (existing) {
          valid(same(existing.command, c));
          return false;
        }
        await db.holds.add({ epoch, id: key[1], command: c });
        return true;
      },
    );
    if (created) this.reservedHere.add(exactKey(c.id));
  }
  private returned = new Map<string, { command: Command; revision: number }>();

  // Returning text to the composer changes no durable data. Even an older
  // queued submission completing later must leave this source protected.
  returnToComposer(command: Command, revision: number) {
    const id = exactKey(command.id);
    valid(
      this.reservedHere.has(id) &&
        command.change.kind === 'capture' &&
        command.bound.epoch === this.current.epoch &&
        counter(revision) &&
        revision > command.change.request.draft.revision,
    );
    this.returned.set(id, { command: structuredClone(command), revision });
  }

  // Called inside the transaction that saves the corrected input.
  private async retireReturned(input: { key: string; revision: number }) {
    const retired: string[] = [];
    const epoch = this.current.epoch;
    for (const [id, { command, revision }] of this.returned) {
      valid(command.change.kind === 'capture');
      const request = command.change.request;
      if (request.draft.key !== input.key || input.revision < revision)
        continue;
      const key: [string, string] = [epoch, id];
      const hold = await this.db.holds.get(key);
      valid(
        this.reservedHere.has(id) &&
          hold &&
          same(command, hold.command) &&
          !(await this.db.receipts.get(key)) &&
          !(await this.db.headers.get([epoch, exactKey(request.id)])),
        'The returned submission changed. Keep the recovery copy.',
      );
      await this.db.holds.delete(key);
      retired.push(id);
    }
    return retired;
  }
  private forgetReturned(ids: readonly string[]) {
    for (const id of ids) {
      this.returned.delete(id);
      this.reservedHere.delete(id);
    }
  }
  commit(command: Command): Promise<Receipt> {
    return this.writeCommand(command, false);
  }
  // A lost response may precede publication of the local generation. Never
  // submit a missing command while looking for evidence of that response.
  recoverCommitted(command: Command) {
    const { kind } = command.change;
    valid(
      kind === 'structure' ||
        kind === 'trash' ||
        kind === 'metadata' ||
        kind === 'groups',
    );
    return this.writeCommand(command, true);
  }
  private async writeCommand(
    command: Command,
    receiptOnly: boolean,
  ): Promise<Receipt> {
    const c = structuredClone(command),
      db = this.db,
      epoch = c.bound.epoch;
    checkCommand(c);
    valid(
      epoch === this.current.epoch &&
        same(c.bound.profile, this.current.profile),
    );
    const recorded = await receiptCommand(c);
    const effects: WriteEffects = {
      previous: this.structure,
      index: this.structureIndex,
      touched: [],
    };
    const result = await db.transaction('rw', db.tables, async () => {
      const key: [string, string] = [epoch, exactKey(c.id)];
      const existing = await db.receipts.get(key);
      if (existing) {
        const active = await db.manifest.get('active');
        verifyManifest(active, c.bound.profile);
        valid(
          active.epoch === epoch &&
            same(existing.command, recorded) &&
            existing.result.revision >= (active.incomingRevision ?? 0) &&
            (c.change.kind !== 'structure' ||
              existing.sequence === active.sequence) &&
            existing.result.revision <= active.revision,
        );
        // A first response can be lost after the transaction commits. Only
        // adopt the exact successor proven by this receipt.
        if (
          (receiptOnly ||
            c.change.kind === 'metadata' ||
            c.change.kind === 'groups') &&
          same(c.bound, this.bound) &&
          active.revision === c.bound.revision + 1 &&
          active.revision === existing.result.revision &&
          active.sequence === c.bound.sequence + 1 &&
          active.sequence === existing.sequence
        )
          return { receipt: existing, m: active, retired: [], orders: [] };
        return { receipt: existing };
      }
      valid(!receiptOnly);
      const m = await this.verify(c.bound);
      const held = await db.holds.get(key);
      if (held) valid(this.reservedHere.has(key[1]) && same(held.command, c));
      const orders = await change(db, m, c, effects);
      const retired =
        c.change.kind === 'capture' && this.returned.size
          ? await this.retireReturned(c.change.request.draft)
          : [];
      m.revision++;
      m.sequence++;
      if (m.profile.kind === 'offline') m.pending++;
      verifyManifest(m, c.bound.profile);
      const receipt: Receipt = {
        epoch,
        id: key[1],
        sequence: m.sequence,
        command: recorded,
        result: { epoch, revision: m.revision },
        ...((c.change.kind === 'structure' || c.change.kind === 'metadata') && {
          touched: effects.touched,
        }),
      };
      await db.receipts.add(receipt);
      if (held) await db.holds.delete(key);
      await db.manifest.put(m);
      return { receipt, m, retired, orders };
    });
    if (result.retired) this.forgetReturned(result.retired);
    if (result.m && result.m.revision > this.current.revision) {
      const a = c.change;
      this.display.invalidate(a);
      if (receiptOnly) this.orders.clear();
      this.structure = effects.next;
      // Only publish the exact order written by the successful transaction.
      // A rollback or lost response must leave the previous map unchanged.
      for (const order of result.orders) this.cacheOrder(order);
      this.current = result.m;
    }
    if (this.reservedHere.delete(exactKey(c.id)))
      this.acknowledgedHere.set(result.receipt, canonicalJson(result.receipt));
    return result.receipt;
  }
  // Reverting an edit to its saved source acknowledges only local input.
  // Preserve the content sequence, item version, timestamp, and offline queue.
  async acknowledgeUnchanged(id: string, markdown: string, revision: number) {
    valid(counter(revision));
    const bound = this.bound,
      db = this.db;
    const changed = await db.transaction(
      'rw',
      [db.manifest, db.drafts, db.headers, db.sources],
      async () => {
        const m = await this.verify(bound);
        const header = await checkedHeader(db, m.epoch, id);
        const item = await materialize(db, header, 0);
        valid(item.markdown === markdown, 'The saved note has changed.');
        const stored = await db.drafts.get([m.epoch, id]);
        if (!stored) return m;
        valid(
          stored.revision < revision ||
            (stored.revision === revision && stored.markdown === markdown),
          'Stale draft.',
        );
        await acknowledge(db, m, { key: id, revision }, markdown);
        m.revision++;
        verifyManifest(m, bound.profile);
        await db.manifest.put(m);
        return m;
      },
    );
    if (changed.revision > this.current.revision) this.current = changed;
  }
  async checkpoint(input: Draft) {
    await this.writeDraft(input);
  }
  async discardDraft(key: string, expectedRevision?: number) {
    const { db, bound } = this;
    const owner = composeOwner(key);
    if (!owner) exactKey(key);
    else if (owner.ownerId !== null) exactKey(owner.ownerId);
    valid(expectedRevision === undefined || counter(expectedRevision));
    const result = await db.transaction(
      'rw',
      [db.manifest, db.drafts, db.holds],
      async () => {
        const m = await this.verify(bound);
        const draft = await db.drafts.get([m.epoch, key]);
        if (!draft) return { m, removed: null };
        valid(
          draft.epoch === m.epoch &&
            draft.key === key &&
            counter(draft.revision) &&
            (expectedRevision === undefined ||
              expectedRevision === draft.revision),
          'The draft changed. Review it before discarding.',
        );
        // Advancing the binding would invalidate a protected submission.
        valid(
          !(await db.holds.where('epoch').equals(m.epoch).count()),
          'Resolve the protected submission before discarding a draft.',
        );
        await db.drafts.delete([m.epoch, key]);
        m.drafts--;
        m.draftBytes -= textSize(draft.markdown);
        m.revision++;
        verifyManifest(m, bound.profile);
        await db.manifest.put(m);
        return { m, removed: draft.revision };
      },
    );
    this.noDraft.delete(key);
    if (result.m.revision > this.current.revision) this.current = result.m;
    return result.removed;
  }
  // Keep the submitted edit intact while protecting newer local typing.
  // Only the original session may advance its exact hold through this
  // single draft-only transaction. Never advance through an intervening write.
  async checkpointAfterEdit(original: Command, input: Draft) {
    const command = structuredClone(original);
    checkCommand(command);
    valid(
      command.change.kind === 'edit' &&
        command.change.id === input.key &&
        input.revision > command.change.draft.revision &&
        same(command.bound, this.bound) &&
        this.reservedHere.has(exactKey(command.id)),
    );
    await this.writeDraft(input, [command]);
    return command;
  }
  async checkpointAfterCaptures(waiting: readonly Command[], input: Draft) {
    const commands = structuredClone(waiting);
    const bound = this.bound;
    let previous = -1;
    for (const command of commands) {
      checkCommand(command);
      valid(
        command.change.kind === 'capture' &&
          same(command.bound, bound) &&
          this.reservedHere.has(exactKey(command.id)),
      );
      const draft = command.change.request.draft;
      valid(
        draft.key === input.key &&
          draft.revision > previous &&
          draft.revision < input.revision,
      );
      previous = draft.revision;
    }
    await this.writeDraft(input, commands);
    return commands;
  }
  private async writeDraft(input: Draft, retained: readonly Command[] = []) {
    const draft = { ...input },
      bound = this.bound,
      db = this.db;
    valid(counter(draft.revision) && counter(draft.updatedAt));
    const size = textSize(draft.markdown);
    const correcting = this.returned.size > 0;
    let retired: string[] = [];
    const changed = await db.transaction(
      'rw',
      [
        db.manifest,
        db.drafts,
        db.headers,
        ...(retained.length || correcting ? [db.holds, db.receipts] : []),
      ],
      async () => {
        const m = await this.verify(bound);
        const owner = composeOwner(draft.key);
        const id = owner ? owner.ownerId : draft.key;
        const header =
          id === null ? undefined : await checkedHeader(db, m.epoch, id);
        const holds = await Promise.all(
          retained.map(async (command) => {
            const key: [string, string] = [m.epoch, exactKey(command.id)];
            const hold = await db.holds.get(key);
            valid(
              (command.change.kind !== 'edit' ||
                header?.version === command.change.version) &&
                same(command.bound, bound) &&
                hold &&
                same(hold.command, command) &&
                !(await db.receipts.get(key)),
            );
            return hold;
          }),
        );
        const old = await db.drafts.get([m.epoch, draft.key]);
        if (old && old.revision >= draft.revision) {
          valid(
            old.revision === draft.revision && old.markdown === draft.markdown,
            'Stale draft.',
          );
          return m;
        }
        if (correcting) retired = await this.retireReturned(draft);
        await db.drafts.put({ ...draft, epoch: m.epoch });
        m.draftBytes += size - (old ? textSize(old.markdown) : 0);
        if (!old) m.drafts++;
        m.revision++;
        verifyManifest(m, bound.profile);
        for (const [i, command] of retained.entries()) {
          command.bound = headerOf(m);
          await db.holds.put({ ...holds[i], command });
        }
        await db.manifest.put(m);
        return m;
      },
    );
    this.noDraft.delete(draft.key);
    this.forgetReturned(retired);
    if (changed.revision > this.current.revision) this.current = changed;
  }
}
