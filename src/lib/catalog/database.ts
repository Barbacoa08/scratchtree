import { catalogRelease, releaseLibrary } from './build-policy';
// Keep a fixed production name across releases. A published generation
// is immutable outside its writer.
import Dexie, { type Table } from 'dexie';
import {
  MAX_ENVELOPE,
  type Draft,
  type Item,
  type Location,
  type NoteGroup,
} from '../domain/notes';
import type { CaptureItem, DraftAck } from '../platform/workspace';
import type { RecoveryRecord } from '../sync/backup';
import { itemLabel } from '../domain/hierarchy';
import { utf8Bytes } from '../domain/utf8';
import { uuid } from '../domain/validation';
import type { GroupCatalogChange, NoteMetadataChange } from './metadata';
import {
  catalogRootIndex,
  logicalHeader,
  rootIndex,
  upgradeCatalogRootIndex,
} from './root-index';

export const LIMITS = {
  bytes: 1280 * 1024 * 1024,
  items: 260000,
  drafts: 110000,
  // Even a V8 containing only purge facts must fit. A quoted UUID plus
  // its delimiter costs 39 bytes, and the envelope covers the final comma.
  purges: Math.floor(MAX_ENVELOPE / 39),
};
export interface Binding {
  epoch: string;
  revision: number;
}
export type Profile = { kind: 'local' } | { kind: 'offline'; account: string };
export interface Manifest extends Binding {
  key: 'active';
  // A pull invalidates saved readers without creating a local command receipt.
  incomingRevision?: number;
  profile: Profile;
  items: number;
  bytes: number;
  drafts: number;
  draftBytes: number;
  purges: number;
  pending: number;
  confirmed?: { through: number; peerEpoch: string };
  recovery?: number;
  sequence: number;
  groups?: NoteGroup[];
  undoDeleteIds: string[];
}
// Ordering is represented once, in the owner's complete sibling sequence.
export interface Header extends Omit<Item, 'position' | 'markdown'> {
  epoch: string;
  key: string;
  title: string;
  bytes: number;
  version: number;
  // Absent when the body and header were written in the same revision.
  // A metadata-only change pins the earlier, validated body revision.
  sourceVersion?: number;
}

export function matchesSource(h: Header, version: number) {
  return (
    Number.isSafeInteger(h.version) &&
    Number.isSafeInteger(version) &&
    version >= 0 &&
    (h.sourceVersion === undefined
      ? version === h.version
      : version === h.sourceVersion && version < h.version)
  );
}

export function advanceHeader(h: Header, version: number): Header {
  if (!Number.isSafeInteger(version) || version <= h.version)
    throw Error('The new header must advance the note revision.');
  return { ...h, sourceVersion: h.sourceVersion ?? h.version, version };
}

export interface Source {
  epoch: string;
  key: string;
  id: string;
  markdown: string;
  version: number;
}
export interface Order {
  epoch: string;
  owner: string;
  ids: string[];
  positions?: number[];
}
export interface Checkpoint extends Draft {
  epoch: string;
}
export interface Tombstone {
  epoch: string;
  key: string;
  id: string;
  purgedAt: number;
}
export interface SnapshotHeader extends Binding {
  profile: Profile;
  sequence: number;
}
export type Change =
  | GroupCatalogChange
  | NoteMetadataChange
  | { kind: 'structure'; intent: import('./structure-intent').StructuralIntent }
  | { kind: 'capture'; request: CaptureItem }
  | {
      kind: 'edit';
      id: string;
      markdown: string;
      draft: DraftAck;
      version: number;
    }
  | { kind: 'trash'; id: string; location: Location; position: number }
  | {
      kind: 'move';
      id: string;
      location: Location;
      position: number;
      destination: Location;
    }
  | { kind: 'done'; id: string; done: boolean; version: number };
export interface Command {
  id: string;
  at: number;
  bound: SnapshotHeader;
  change: Change;
}
export interface Receipt {
  epoch: string;
  id: string;
  sequence: number;
  command: import('./structure-receipt').RecordedCommand;
  result: Binding;
  /** Exact changed headers for index maintenance. */
  touched?: string[];
  confirmation?: {
    witness: Omit<Receipt, 'confirmation'>;
    observedRevision: number;
    outcomeVersion: number;
    done: boolean;
  };
}
export interface Reservation {
  // Preserve the initial recording time when an append leaves the queue.
  queuedAt?: number;
  epoch: string;
  id: string;
  command: Command;
}
export function sameCatalogEpoch(
  a: SnapshotHeader,
  b: SnapshotHeader,
): boolean {
  return (
    a.epoch === b.epoch &&
    (a.profile.kind === 'local'
      ? b.profile.kind === 'local'
      : b.profile.kind === 'offline' && a.profile.account === b.profile.account)
  );
}

function counter(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function indexManifest(
  active: Manifest | undefined,
  floor: SnapshotHeader,
): Manifest {
  if (
    !active ||
    !sameCatalogEpoch(active, floor) ||
    !counter(floor.revision) ||
    !counter(floor.sequence) ||
    !counter(active.revision) ||
    !counter(active.sequence) ||
    active.revision < floor.revision ||
    (active.incomingRevision !== undefined &&
      (!counter(active.incomingRevision) ||
        active.incomingRevision > floor.revision)) ||
    active.sequence < floor.sequence
  ) {
    throw Error('Catalog index epoch, profile, revision, or sequence changed.');
  }
  return active;
}

export function indexHeader(manifest: Manifest): SnapshotHeader {
  const { epoch, profile, revision, sequence } = manifest;
  return { epoch, profile, revision, sequence };
}

export function advanceIndex(
  previous: SnapshotHeader,
  receipt: Receipt,
): SnapshotHeader {
  const { bound } = receipt.command;
  if (
    // IndexedDB uses a lowercase key. Keep the exact command spelling for replay.
    receipt.id !== receipt.command.id.toLowerCase() ||
    receipt.epoch !== previous.epoch ||
    receipt.result.epoch !== previous.epoch ||
    !sameCatalogEpoch(bound, previous) ||
    bound.sequence !== previous.sequence ||
    !counter(receipt.sequence) ||
    receipt.sequence !== previous.sequence + 1 ||
    !counter(bound.revision) ||
    bound.revision < previous.revision ||
    !counter(receipt.result.revision) ||
    receipt.result.revision !== bound.revision + 1
  ) {
    throw Error('Catalog index receipt is out of order.');
  }
  return {
    ...previous,
    revision: receipt.result.revision,
    sequence: receipt.sequence,
  };
}
export type Recovery = {
  index?: number;
  epoch: string;
  record: RecoveryRecord;
  id: string;
};
export function ownerKey(location: Location) {
  return location.itemId ?? 'root:' + location.scope;
}
export function exactKey(id: string) {
  if (!uuid(id)) throw Error('Invalid note identity.');
  return id.toLowerCase();
}
export function splitItem(
  epoch: string,
  item: Item,
  version: number,
): [Header, Source] {
  const { markdown, position: _, ...meta } = item;
  const key = exactKey(item.id);
  return [
    {
      ...meta,
      epoch,
      key,
      bytes: utf8Bytes(markdown),
      title: itemLabel(item),
      version,
    },
    { epoch, key, id: item.id, markdown, version },
  ];
}
const schema = 5;

// Dexie can retry VersionError without a version and repair missing stores
// before its ready event. Keep every open pinned, including that retry.
// A newer format must be left intact. Dexie stores versions in tenths.
function catalogFactory(factory: IDBFactory): IDBFactory {
  return {
    open(name, version) {
      if (version !== undefined && version !== schema * 10)
        throw Error(
          'An unexpected catalog format cannot be repaired automatically.',
        );
      return factory.open(name, schema * 10);
    },
    deleteDatabase: (name) => factory.deleteDatabase(name),
    cmp: (a, b) => factory.cmp(a, b),
    databases: () => factory.databases(),
  };
}

export class CatalogDatabase extends Dexie {
  manifest!: Table<Manifest, string>;
  headers!: Table<Header, [string, string]>;
  sources!: Table<Source, [string, string]>;
  orders!: Table<Order, [string, string]>;
  drafts!: Table<Checkpoint, [string, string]>;
  tombstones!: Table<Tombstone, [string, string]>;
  receipts!: Table<Receipt, [string, string]>;
  holds!: Table<Reservation, [string, string]>;
  recovery!: Table<Recovery, [string, string]>;
  constructor(name: string) {
    if (
      catalogRelease
        ? name !== releaseLibrary
        : !/^scratchtree-synthetic-catalog-[a-z0-9-]+$/.test(name)
    )
      throw Error(
        catalogRelease
          ? 'Unexpected Scratchtree library.'
          : 'Disposable catalog required.',
      );
    const factory = Dexie.dependencies.indexedDB;
    super(name, {
      addons: [],
      ...(factory && { indexedDB: catalogFactory(factory) }),
    });
    // Keep the root backfill on the v5 step when adding later schemas.
    this.version(5)
      .stores({
        manifest: 'key',
        headers:
          '[epoch+key],epoch,[epoch+kind],[epoch+deletedAt],[epoch+parentId],&' +
          rootIndex,
        sources: '[epoch+key],epoch',
        orders: '[epoch+owner],epoch',
        drafts: '[epoch+key],epoch',
        tombstones: '[epoch+key],epoch',
        receipts: '[epoch+id],&[epoch+sequence],epoch',
        holds: '[epoch+id],epoch',
        recovery: '[epoch+id],epoch',
      })
      .upgrade(upgradeCatalogRootIndex);
    this.use(catalogRootIndex);
    this.headers.hook('reading', logicalHeader);
  }
}
