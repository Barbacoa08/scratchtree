import type {
  WorkspaceSnapshot,
  Location,
  ColorToken,
  Item,
} from '../domain/notes';
import type { HistoryRequest } from '../domain/workspace-history';
export interface RestorePreview {
  token: string;
  notes: number;
  drafts: number;
  trees: number;
  warning: string;
}
export interface DraftAck {
  key: string;
  revision: number;
}
export interface CaptureItem {
  id: string;
  location: Location;
  markdown: string;
  draft: DraftAck;
}
export interface CreateChildTree {
  id: string;
  parent: Location;
  leave?: Location;
}
export interface ReorderItem {
  id: string;
  group: Location;
  toIndex: number;
  attempt?: { id: string; before: string[] };
}
export interface DeleteAttempt {
  id: string;
  from: Location;
  before: string[];
  trash: string[];
  descendants: Pick<StructuralItem, 'id' | 'parentId' | 'deletedAt'>[];
  deletedAt: number;
}
export interface PurgeItem {
  id: string;
  location: Location;
  expectedSubtreeIds: string[];
}
export type PurgeRequest =
  | PurgeItem
  | { ids: string[]; location: Location; expectedSubtreeIds: string[] };
export interface PurgeResult {
  workspace: WorkspaceSnapshot;
  removedIds: string[];
}
export interface TransitionLocation {
  from: Location;
  to: Location;
  promoteDestination: boolean;
  /** Require this Search result to remain in the destination through the transition. */
  expectedChildId?: string;
  /** Optional page hint. Unlike a result reveal, it may be stale. */
  windowFocus?: string;
}
export type StructuralItem = Pick<
  import('../domain/notes').Item,
  | 'id'
  | 'parentId'
  | 'kind'
  | 'position'
  | 'deletedAt'
  | 'restoreParentId'
  | 'restoreIndex'
>;
export interface StructuralProof {
  before: StructuralItem[];
  after: StructuralItem[];
}
export interface UndoDeleteRequest {
  ids: string[];
  proof: StructuralProof;
}
export interface MoveItems {
  /** Both live sibling groups and their ancestry, bound to one catalog. */
  liveEpoch?: string;
  operationId?: string;
  proof?: StructuralProof;
  deletedAt?: number;
  ids: string[];
  from: Location;
  to: Location;
  beforeFrom: string[];
  beforeTo: string[];
  afterFrom: string[];
  afterTo: string[];
}
/** Captured dirty input; origin fences repeats after a remote epoch was adopted. */
export interface RemoteBuffer {
  captureId?: string;
  key: string;
  markdown: string;
  revision: number;
  originEpoch?: string;
}
/** A verified transport switch retired this queued read before any I/O. */
export class RefreshRebound extends Error {}
export interface RemoteRefresh {
  workspace: WorkspaceSnapshot;
  replaced: boolean;
  removedIds: string[];
  originEpoch: string;
}
/** Retain one indexed result and its draft without moving the composer. */
export interface WindowEdit {
  id: string;
  parentId: string | null;
}
export interface WindowHydration {
  snapshot: WorkspaceSnapshot;
  /** Publish the presentation synchronously after confirming view ownership. */
  accept(): void;
}
export type BackupExport = 'backup' | 'previous' | 'v8';

export interface HistoryItemEvidence {
  kind: Item['kind'];
  location?: Location;
}

export interface Repository {
  readonly structuralPolicy?: import('../domain/items').StructuralPolicy;
  readonly workspaceIndex?: import('../workspace/workspace-index').WorkspaceIndex;
  /** Read authoritative structural evidence at the captured generation. */
  readLiveMove?(
    from: Location,
    to: Location,
    expectedGeneration: number,
  ): Promise<WorkspaceSnapshot>;
  readStructure?(expectedGeneration?: number): Promise<WorkspaceSnapshot>;
  /** Return undefined for an absent target and reject a stale generation.
   * The containing location, when requested, includes inherited Trash scope. */
  readHistoryItem?(
    id: string,
    expectedGeneration: number,
    includeLocation: boolean,
  ): Promise<HistoryItemEvidence | undefined>;
  /** Read exact visible rows without changing the accepted window. */
  hydrateWindow?(
    snapshot: WorkspaceSnapshot,
    ids: string[],
    edit?: WindowEdit,
  ): Promise<WindowHydration>;
  readonly cleanupFailed?: boolean;
  captureGroupHistory?(
    command: import('../domain/groups').GroupCommand,
    expectedGeneration?: number,
  ): Promise<import('../domain/groups').GroupHistoryEdit | null>;
  changeGroups(
    command: import('../domain/groups').GroupCommand,
    attempt?: import('../domain/groups').GroupWriteAttempt,
  ): Promise<WorkspaceSnapshot>;
  /** Logical library generation, preserved when only transport changes. */
  readonly viewEpoch?: string | null;
  /** Reconcile against complete source snapshots, then present only the accepted page. */
  refreshWindow?(page: WorkspaceSnapshot): {
    previous: WorkspaceSnapshot;
    accept(full: WorkspaceSnapshot, replaced: boolean): WorkspaceSnapshot;
  };
  refreshFromRemote?(buffers: RemoteBuffer[]): Promise<RemoteRefresh>;
  loadWorkspace(): Promise<WorkspaceSnapshot>;
  /** Read the current bound epoch without adopting a replacement. */
  readBoundWorkspace?(
    epoch: string,
    captureId?: string,
  ): Promise<WorkspaceSnapshot>;
  checkpointDraft(
    key: string,
    markdown: string,
    revision: number,
    waiting?: readonly CaptureItem[],
  ): Promise<WorkspaceSnapshot>;
  discardDraft(
    key: string,
    expectedRevision?: number,
  ): Promise<WorkspaceSnapshot>;
  saveItemSource(
    id: string,
    markdown: string,
    draft: DraftAck,
  ): Promise<WorkspaceSnapshot>;
  /** Begin a short local checkpoint before the first capture enters the write queue. */
  reserveCapture?(request: CaptureItem): Promise<void>;
  /** Retain submitted source independently of the writable composer draft. */
  protectCapture?(request: CaptureItem): Promise<void>;
  /** Record the in-memory correction. Keep its protection until durable replacement. */
  markCaptureReturned?(request: CaptureItem, revision: number): void;
  captureItem(request: CaptureItem): Promise<WorkspaceSnapshot>;
  createChildTree(request: CreateChildTree): Promise<WorkspaceSnapshot>;
  promoteItem(id: string): Promise<WorkspaceSnapshot>;
  deleteItem(
    id: string,
    leave?: Location,
    attempt?: DeleteAttempt,
  ): Promise<WorkspaceSnapshot>;
  purgeItem(request: PurgeRequest): Promise<PurgeResult>;
  transitionLocation(request: TransitionLocation): Promise<WorkspaceSnapshot>;
  moveItems(request: MoveItems): Promise<WorkspaceSnapshot>;
  restoreItem(id: string): Promise<WorkspaceSnapshot>;
  undoDelete(request: UndoDeleteRequest): Promise<WorkspaceSnapshot>;
  applyHistory(request: HistoryRequest): Promise<WorkspaceSnapshot>;
  /** Resolve a toggle using all captured targets at the saved content revision. */
  completionTarget?(ids: string[], expectedRevision: number): Promise<boolean>;
  setItemDone(
    id: string,
    done: boolean,
    operationId?: string,
  ): Promise<WorkspaceSnapshot>;
  setItemsDone(
    ids: string[],
    done: boolean,
    operationId?: string,
  ): Promise<WorkspaceSnapshot>;
  setItemColor(
    id: string,
    color: ColorToken | null,
    operationId?: string,
  ): Promise<WorkspaceSnapshot>;
  reorderItem(request: ReorderItem): Promise<WorkspaceSnapshot>;
  exportBackup(): Promise<string | null>;
  exportV8Backup?(): Promise<string | null>;
  exportPreviousNotes?(): Promise<string | null>;
  previewRestore(): Promise<RestorePreview | null>;
  confirmRestore(
    token: string,
    confirm: boolean,
  ): Promise<WorkspaceSnapshot | null>;
}
