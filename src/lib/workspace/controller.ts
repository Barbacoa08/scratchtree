import { RefreshRebound } from '../platform/workspace';
import { captureLeafTrashHistory, siblingOrder } from './window';
import {
  captureGroupHistory,
  GroupChangedError,
  groupStateMatches,
  workspaceGroups,
  type GroupCommand,
  type GroupHistoryEdit,
  type GroupWriteAttempt,
} from '../domain/groups';
import {
  captureMoveProof,
  deleteItem as applyDelete,
  deletionDescendants,
  moveItems as validateMove,
  purgeItem as validatePurge,
  reorderItem as applyReorder,
  structuralItems,
  subtreeIds,
} from '../domain/items';
import {
  captureHistoryEdit,
  historyMatches,
  ChangedHistory,
  type HistoryEdit,
  type HistoryRequest,
} from '../domain/workspace-history';
import {
  emptyWorkspace,
  MAX_SOURCE,
  type WorkspaceSnapshot,
  type Location,
  type ColorToken,
} from '../domain/notes';
import {
  composeKey,
  composeOwner,
  effectiveScope,
  navigationEntries,
  itemLocation,
  directEntries,
  itemLabel,
} from '../domain/hierarchy';
import { ScopedNoteSearch } from '../domain/search';
import { reorderSelected } from './mouse-selection';
import type { WorkspaceIndex, WorkspaceSearchResults } from './workspace-index';
import type {
  Repository,
  BackupExport,
  RemoteBuffer,
  RestorePreview,
  CaptureItem,
  CreateChildTree,
  ReorderItem,
  DeleteAttempt,
  PurgeItem,
  PurgeRequest,
  PurgeResult,
  MoveItems,
  TransitionLocation,
  WindowEdit,
} from '../platform/workspace';
/** Save acknowledgments allow editing; other in-flight mutations lock editors. */
export type WorkspaceOperation =
  | 'groups'
  | 'purge'
  | 'move'
  | 'navigate'
  | 'navigation-reconcile'
  | 'save'
  | 'completion'
  | 'create-tree'
  | 'promote'
  | 'restore-item'
  | 'color'
  | 'reorder'
  | 'delete'
  | 'export'
  | 'preview-restore'
  | 'restore';
class ChangedGroupDeletion extends Error {}

type NoteHistoryAction = 'Move' | 'Reorder' | 'Delete';
type GroupHistoryAction = 'Change groups';
type HistoryAction = NoteHistoryAction | GroupHistoryAction;
type HistoryEntry =
  | {
      id: string;
      action: NoteHistoryAction;
      edit: HistoryEdit;
      // Redo may need to promote this destination again after the user exits it.
      promotionCandidate?: string;
    }
  | { id: string; action: GroupHistoryAction; groupEdit: GroupHistoryEdit };
const WORKSPACE_HISTORY_LIMIT = 100;

type NavigationOptions = {
  clearQuery?: boolean;
  promoteDestination?: boolean;
  reveal?: { id: string; queryRevision: number; indexed?: boolean };
  windowFocus?: string;
  edit?: { target: WindowEdit; index: WorkspaceIndex; queryRevision: number };
};

type CompletionIntent =
  | { id: string; done: boolean }
  | { ids: string[]; done: boolean }
  | { ids: string[]; revision: number };

type KeyboardReorder = {
  location: Location;
  epoch: Repository['viewEpoch'];
  generation: number;
  ids: readonly string[];
  before: readonly string[];
  desired: readonly string[];
  quiet: { first: number; due: number } | null;
  attempt: { after: readonly string[]; request: MoveItems | null } | null;
};

const sameLocation = (a: Location, b: Location) =>
  a.scope === b.scope && a.itemId === b.itemId;
const sameOrder = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);
function sameWindow(
  view: NonNullable<WorkspaceSnapshot['window']>,
  next: WorkspaceSnapshot['window'],
) {
  return (
    next &&
    next.epoch === view.epoch &&
    next.revision === view.revision &&
    next.generation === view.generation &&
    sameLocation(next.location, view.location) &&
    sameOrder(next.order, view.order) &&
    sameOrder(next.trash, view.trash)
  );
}
const changedKeyboardOrder =
  'The library structure changed before the reorder finished. Review the saved order and reorder again.';
const replacedKeyboardLibrary =
  'The library was replaced before the reorder finished. Review the new library before reordering.';
function isReplacedLibrary(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'library_replaced'
  );
}
function errorMessage(error: unknown) {
  if (!error || typeof error !== 'object') return '';
  const message = 'message' in error ? String(error.message) : '';
  // IndexedDB may wrap the quota error in a transaction abort.
  if (
    ('name' in error && error.name === 'QuotaExceededError') ||
    message.trim() === 'QuotaExceededError'
  )
    return 'Local storage is full. Keep this window open, free up space, and try again.';
  return message;
}

export interface MoveConfirmation {
  operationId?: string;
  destination: Location;
  firstId: string;
  summary: string;
  path: string;
  message: string;
}

export interface ViewState {
  catalogRecovery?: readonly string[];
  windowError?: { ids: readonly string[] };
  groupFeedback: { message: string } | null;
  snapshot: WorkspaceSnapshot;
  moveConfirmation: MoveConfirmation | null;
  undoAction: HistoryAction | null;
  redoAction: HistoryAction | null;
  historyResult: { ids: string[] } | null;
  historyRetryDirection: HistoryRequest['direction'] | null;
  pendingCaptures: readonly QueuedCapture[];
  captureFailure: { message: string; absent: boolean } | null;
  keyboardOrder: readonly string[] | null;
  keyboardReorderIds: readonly string[] | null;
  keyboardReorderLocation: Location | null;
  keyboardReorderError: string;
  purgedItemIds: string[];
  cacheGeneration: number;
  ownerId: string | null;
  location: Location;
  mutationRetry: boolean;
  activeKey: string;
  buffers: Record<string, { source: string; revision: number }>;
  source: string;
  revision: number;
  query: string;
  searchResults: WorkspaceSearchResults | null;
  // The previous cards may remain mounted during a same-query refresh.
  refreshingMatches: WorkspaceSearchResults['matches'] | null;
  searchPending: boolean;
  searchError: string;
  loaded: boolean;
  operation: WorkspaceOperation | null;
  status: string;
  error: string;
  outcome: 'saved' | 'draft' | 'capture-failed' | 'checkpoint-failed' | null;
  preview: RestorePreview | null;
  completionRetry: CompletionIntent | null;
}
type QueuedCapture = CaptureItem & { epoch: Repository['viewEpoch'] };

export class WorkspaceController {
  private composing = false;
  setCatalogComposition(active: boolean) {
    this.composing = active;
  }

  state: ViewState = {
    groupFeedback: null,
    snapshot: emptyWorkspace(),
    moveConfirmation: null,
    undoAction: null,
    redoAction: null,
    historyResult: null,
    historyRetryDirection: null,
    pendingCaptures: [],
    captureFailure: null,
    keyboardOrder: null,
    keyboardReorderIds: null,
    keyboardReorderLocation: null,
    keyboardReorderError: '',
    purgedItemIds: [],
    cacheGeneration: 0,
    ownerId: null,
    location: { scope: 'live', itemId: null },
    mutationRetry: false,
    activeKey: 'compose',
    buffers: { compose: { source: '', revision: 0 } },
    source: '',
    revision: 0,
    query: '',
    searchResults: null,
    refreshingMatches: null,
    searchPending: false,
    searchError: '',
    loaded: false,
    operation: null,
    status: 'Loading…',
    outcome: null,
    error: '',
    preview: null,
    completionRetry: null,
  };
  private listeners = new Set<(s: ViewState) => void>();
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private keyboardReorderTimer: ReturnType<typeof setTimeout> | undefined;
  private keyboardReorder: KeyboardReorder | null = null;
  private snapshotEpoch: Repository['viewEpoch'];
  private queue: Promise<unknown> = Promise.resolve();
  private creating: Promise<boolean> | null = null;
  private dirty = new Set<string>();
  // Live capture may arrive during a Trash-only commit. Never reserve it
  // against a retiring binding. The queued save protects the same UUID.
  private liveCleanup = false;
  private retryCatalog?: () => Promise<boolean>;
  private pendingRemoteOrigin: string | undefined;
  private queryRevision = 0;
  private indexedSearch?: AbortController;
  private searchCompletion?: Promise<void>;
  async waitForCurrentSearch() {
    const request = this.indexedSearch;
    await this.searchCompletion;
    return (
      !this.disposed &&
      request === this.indexedSearch &&
      !this.state.searchPending &&
      !this.state.searchError
    );
  }
  private searchBinding?: WorkspaceIndex;
  private sidebarSearch = new ScopedNoteSearch();
  private editIntentRevision = 0;
  private completionIntent = 0;
  private viewIntent = 0;
  private creationIntent: CreateChildTree | null = null;
  private childIntents = new Map<string, CreateChildTree>();
  private storedRetryIntent: (() => Promise<boolean>) | null = null;
  private retryGenerations = new WeakMap<() => Promise<boolean>, number>();
  private completionGenerations = new WeakMap<object, number>();
  private groupDeleteRetries = new WeakMap<() => Promise<boolean>, string>();
  private history: HistoryEntry[] = [];
  private historyCursor = 0;
  private historyPending = false;
  private historyRetry: {
    direction: HistoryRequest['direction'];
    run: () => Promise<boolean>;
    submitted: boolean;
  } | null = null;
  private get retryIntent() {
    return this.storedRetryIntent;
  }
  private set retryIntent(intent: (() => Promise<boolean>) | null) {
    this.storedRetryIntent = intent;
    if (intent && !this.retryGenerations.has(intent))
      this.retryGenerations.set(intent, this.state.cacheGeneration);
  }
  // Lost purge replies retain their exact reconciliation independently of newer
  // failed commands, which may need to checkpoint an already removed owner.
  private uncertainPurgeRetries = new Map<
    string,
    { request: PurgeRequest; retry: () => Promise<boolean> }
  >();
  // Observation must never turn an acknowledged write into a failed one.
  private observe(report: () => void) {
    if (!this.health) return;
    try {
      report();
    } catch {
      /* A broken observer cannot control the repository. */
    }
  }
  private commandObserver?: (before: ViewState, after: ViewState) => void;
  private readonly submitted = new WeakMap<QueuedCapture, number>();
  constructor(
    private repo: Repository,
    private readonly health?: {
      captureTransition?():
        ((before: ViewState, after: ViewState) => void) | undefined;
      incident(code: 'open' | 'backup' | 'recovery'): void;
      writeResult(
        code: 'capture' | 'draft' | 'edit',
        start: number,
        submitted?: number,
      ): void;
      writeFailure(error: unknown, draft?: boolean): void;
    },
  ) {}
  subscribe(fn: (s: ViewState) => void) {
    this.listeners.add(fn);
    fn(this.state);
    return () => {
      this.listeners.delete(fn);
    };
  }
  private patch(p: Partial<ViewState>) {
    if (this.disposed) return;
    const previous = this.state;
    const next = { ...previous, ...p };
    // A new status cannot inherit the preceding operation's acknowledgment.
    if (
      p.status !== undefined ||
      p.error !== undefined ||
      p.keyboardReorderError !== undefined
    )
      next.outcome = p.outcome ?? null;
    if (p.snapshot && p.snapshot !== previous.snapshot)
      next.windowError = undefined;
    const replaced = next.cacheGeneration !== previous.cacheGeneration;
    if (replaced) {
      this.sidebarSearch = new ScopedNoteSearch();
      next.groupFeedback = null;
    }
    const index = this.repo.workspaceIndex;
    const bindingChanged = this.searchBinding !== index;
    this.searchBinding = index;
    const queryChanged =
      bindingChanged ||
      next.query !== previous.query ||
      next.location.scope !== previous.location.scope ||
      replaced;
    const indexRevision = next.snapshot.window?.revision;
    const reloadSearch =
      queryChanged ||
      (index
        ? indexRevision !== previous.snapshot.window?.revision ||
          next.snapshot.window?.epoch !== previous.snapshot.window?.epoch
        : next.snapshot.items !== previous.snapshot.items);
    if (reloadSearch) {
      const query = next.query.trim();
      this.indexedSearch?.abort();
      this.indexedSearch = undefined;
      next.refreshingMatches = null;
      next.searchPending = false;
      next.searchError = '';
      if (
        next.snapshot.window &&
        (!index ||
          indexRevision === undefined ||
          next.snapshot.window.epoch !== this.repo.viewEpoch)
      ) {
        next.searchResults = null;
        if (query) next.searchError = 'Search is unavailable.';
      } else if (index) {
        next.searchResults = null;
        if (query && indexRevision !== undefined) {
          if (
            !queryChanged &&
            next.snapshot.window?.epoch === previous.snapshot.window?.epoch
          )
            next.refreshingMatches =
              previous.searchResults?.matches ?? previous.refreshingMatches;
          next.searchPending = true;
          const search = new AbortController();
          this.indexedSearch = search;
          this.searchCompletion = this.completeIndexedSearch(
            index,
            query,
            next.location.scope,
            indexRevision,
            search.signal,
          );
        }
      } else {
        next.searchResults = query
          ? this.sidebarSearch.search(
              next.snapshot.items,
              next.location.scope,
              next.query,
            )
          : null;
      }
    }
    this.state = next;
    if (this.commandObserver)
      this.observe(() => this.commandObserver?.(previous, next));
    for (const fn of this.listeners) fn(this.state);
  }
  private async completeIndexedSearch(
    index: WorkspaceIndex,
    query: string,
    scope: Location['scope'],
    revision: number,
    signal: AbortSignal,
  ) {
    const epoch = this.repo.viewEpoch;
    const current = () => {
      if (signal.aborted || this.disposed) return false;
      if (this.repo.viewEpoch === epoch && this.repo.workspaceIndex === index)
        return true;
      // A rebind can happen without a view update. Let patch restart the
      // query only when the new index still serves this window’s epoch.
      this.patch({
        searchResults: null,
        refreshingMatches: null,
        searchPending: false,
        searchError: 'Search is unavailable.',
      });
      return false;
    };
    try {
      // Dispatch after publishing pending state, including for a synchronous
      // failure or a query superseded by another subscriber's patch.
      await Promise.resolve();
      if (!current()) return;
      const searchResults = await index.search(query, scope, revision, signal);
      if (current())
        this.patch({
          searchResults,
          refreshingMatches: null,
          searchPending: false,
        });
    } catch {
      if (current())
        this.patch({
          refreshingMatches: null,
          searchPending: false,
          searchError: 'Search failed. Change the search to try again.',
        });
    }
  }
  private pendingMoveReads = 0;
  openIndexedMove(ids: readonly string[]) {
    const index = this.repo.workspaceIndex;
    const revision = this.state.snapshot.window?.revision;
    if (!index) return undefined;
    if (revision === undefined)
      return Promise.reject(Error('Move destinations are unavailable.'));
    const choices = index.openMove(ids, revision);
    this.pendingMoveReads++;
    return choices.finally(() => {
      this.pendingMoveReads--;
    });
  }
  private error(
    e: unknown,
    outcome: 'capture-failed' | 'checkpoint-failed' | null = null,
  ) {
    const safe =
      errorMessage(e) || 'The local operation failed. Your input is retained.';
    this.patch({ error: safe, status: 'Needs retry', outcome });
  }
  private run<T>(
    fn: () => Promise<T>,
    allowReplacement = false,
    allowRecovery = false,
  ): Promise<T> {
    const generation = this.state.cacheGeneration;
    // Capture the initiating interaction before queueing or checkpointing.
    // The observer follows this command only, never the next queued command.
    let observer: typeof this.commandObserver;
    this.observe(() => {
      observer = this.health?.captureTransition?.();
    });
    const task = this.queue.then(() => {
      if (this.retryCatalog && !allowRecovery) return false as T;
      if (!allowReplacement && generation !== this.state.cacheGeneration) {
        this.error(
          new Error(
            'The library was replaced. Captured work is retained for recovery.',
          ),
        );
        return false as T;
      }
      this.commandObserver = observer;
      return fn();
    });
    if (observer) {
      const release = () => {
        this.commandObserver = undefined;
      };
      void task.then(release, release);
    }
    this.queue = task.catch(() => {});
    return task;
  }
  private windowRequest = 0;
  retryVisibleRows() {
    if (this.state.windowError) this.patch({ windowError: undefined });
  }
  loadVisibleRows(ids: string[], signal?: AbortSignal) {
    const snapshot = this.state.snapshot;
    const view = snapshot.window;
    const hydrate = this.repo.hydrateWindow?.bind(this.repo);
    if (!hydrate || !view || !ids.length) return Promise.resolve(false);
    const requested = [...ids];
    const request = ++this.windowRequest;
    const current = () =>
      !this.disposed &&
      !signal?.aborted &&
      request === this.windowRequest &&
      this.state.snapshot === snapshot &&
      this.repo.viewEpoch === view.epoch &&
      sameLocation(this.state.location, view.location);
    return this.run(async () => {
      if (!current()) return false;
      try {
        const result = await hydrate(snapshot, requested);
        if (!current()) return false;
        const page = result.snapshot;
        if (
          !sameWindow(view, page.window) ||
          !requested.every((id) => page.items.some((item) => item.id === id))
        )
          throw Error('The requested notes have changed.');
        result.accept();
        this.patch({ snapshot: page });
        return true;
      } catch {
        if (current()) this.patch({ windowError: { ids: requested } });

        return false;
      }
    });
  }
  private snapshot(
    s: WorkspaceSnapshot,
    presentation: Partial<ViewState> = {},
  ) {
    const reorder = this.keyboardReorder;
    if (reorder) {
      const order = this.keyboardOrderIn(s, reorder.location);
      if (
        !order ||
        (!sameOrder(order, reorder.before) &&
          !(
            reorder.attempt?.request && sameOrder(order, reorder.attempt.after)
          ))
      )
        presentation = this.clearKeyboardReorder(changedKeyboardOrder);
    }
    const current = this.state.location;
    if (s.window) {
      const at = s.window.location;
      if (!sameLocation(at, current) && !presentation.buffers) {
        // A checkpoint can publish a structural write's pending window before
        // Retry. Expose its composer with the new owner, preserving inline edits.
        const key = composeKey(at);
        const buffer = this.bufferFor(key, s) ?? { source: '', revision: 0 };
        presentation = {
          ...presentation,
          buffers: { ...this.state.buffers, [key]: buffer },
          ...(composeOwner(this.state.activeKey) && {
            activeKey: key,
            ...buffer,
          }),
        };
      }
      this.patch({
        snapshot: s,
        location: at,
        ownerId: at.itemId,
        ...presentation,
      });
      return;
    }
    if (
      current.itemId === null ||
      navigationEntries(s).some(
        (x) => x.id === current.itemId && x.kind === 'tree',
      )
    ) {
      const location =
        current.itemId === null
          ? current
          : {
              ...current,
              scope: effectiveScope(navigationEntries(s), current.itemId),
            };
      this.patch({ snapshot: s, location, ...presentation });
      return;
    }
    const prior = new Map(
      navigationEntries(this.state.snapshot).map((x) => [x.id, x]),
    );
    const index = new Map(navigationEntries(s).map((x) => [x.id, x]));
    let parent =
      prior.get(current.itemId)?.parentId ??
      index.get(current.itemId)?.parentId ??
      null;
    while (parent !== null) {
      const candidate = index.get(parent);
      if (
        candidate?.kind === 'tree' &&
        effectiveScope(navigationEntries(s), parent) === current.scope
      )
        break;
      parent = prior.get(parent)?.parentId ?? candidate?.parentId ?? null;
    }
    const location = { scope: current.scope, itemId: parent };
    this.patch({ snapshot: s, location, ownerId: parent, ...presentation });
    if (this.state.activeKey === composeKey(current))
      this.context(composeKey(location));
  }
  async start() {
    return this.run(async () => {
      try {
        const s = await this.repo.loadWorkspace();
        if (this.disposed) return false;
        this.snapshotEpoch = this.repo.viewEpoch;
        this.snapshot(s);
        this.resetBuffers(s);
        this.patch({
          ownerId: null,
          location: { scope: 'live', itemId: null },
        });
        this.context(composeKey(null));
        this.patch({ loaded: true, status: 'Ready', error: '' });
        return true;
      } catch (e) {
        this.observe(() => this.health!.incident('open'));
        this.error(e);
        return false;
      }
    });
  }
  /** Invalidation carries no snapshot: read only after all older controller work. */
  refreshFromRepository() {
    return this.run(async () => {
      try {
        const page = this.state.snapshot;
        // An absent ID proves a removal only across two complete snapshots.
        let projection = page.window
          ? this.repo.refreshWindow?.(page)
          : undefined;
        const prior = projection?.previous ?? page;
        if (prior.window || (page.window && !this.repo.refreshFromRemote))
          throw Error('Reopen the workspace to refresh these notes.');
        let captured: RemoteBuffer[] = [];
        // A transport rebind may already have opened a different epoch.
        // Tag input with the last view the editor actually displayed.
        const retired =
          projection && page.window!.epoch !== this.repo.viewEpoch
            ? page.window!.epoch
            : undefined;
        let originEpoch: string | undefined =
          this.pendingRemoteOrigin ?? retired;
        // Several submissions and the fresh draft can share one composer. Archive
        // each separately if a refresh retires their owner or library.
        const collect = (): RemoteBuffer[] => [
          ...this.state.pendingCaptures.map(({ draft, markdown, id }) => ({
            ...draft,
            markdown,
            captureId: id,
            ...(originEpoch ? { originEpoch } : {}),
          })),
          ...[...this.dirty].map((key) => ({
            key,
            markdown: this.state.buffers[key].source,
            revision: this.state.buffers[key].revision,
            ...(originEpoch ? { originEpoch } : {}),
          })),
        ];
        const inputsChanged = () => {
          const latest = collect();
          return (
            latest.length !== captured.length ||
            latest.some(
              (b, i) =>
                b.key !== captured[i].key ||
                b.revision !== captured[i].revision ||
                b.captureId !== captured[i].captureId,
            )
          );
        };
        captured = collect();
        const read = async () => {
          if (!this.repo.refreshFromRemote) return null;
          try {
            return await this.repo.refreshFromRemote(captured);
          } catch (error) {
            // Only retry a read explicitly rejected before it started. A
            // write, a different account, or a new epoch must never follow it.
            if (
              !(error instanceof RefreshRebound) ||
              !projection ||
              this.disposed ||
              this.repo.viewEpoch !== page.window?.epoch
            )
              throw error;
            const next = this.repo.refreshWindow?.(page);
            if (!next || next.previous !== prior) throw error;
            projection = next;
            return this.repo.refreshFromRemote(captured);
          }
        };
        let refresh = await read();
        if (refresh && originEpoch)
          refresh = {
            ...refresh,
            replaced: true,
            originEpoch,
          };
        let s = refresh?.workspace ?? (await this.repo.loadWorkspace());
        if (s.window) throw Error('A complete refresh is required.');
        originEpoch = this.pendingRemoteOrigin ?? refresh?.originEpoch;
        if (refresh?.replaced) this.pendingRemoteOrigin = originEpoch;
        // Input remains editable during IO. Preserve each newer revision before losing
        // its owner, including a same-UUID item in a replacement epoch.
        while (refresh && inputsChanged()) {
          captured = collect();
          const newer = (await read())!;
          if (newer.replaced)
            this.pendingRemoteOrigin ??= originEpoch ?? newer.originEpoch;
          refresh = {
            ...newer,
            replaced: refresh!.replaced || newer.replaced,
            removedIds: [
              ...new Set([...refresh!.removedIds, ...newer.removedIds]),
            ],
          };
          if (newer.workspace.window)
            throw Error('A complete refresh is required.');
          s = newer.workspace;
        }
        if (this.disposed) return false;
        const presented = projection?.accept(s, !!refresh?.replaced) ?? s;
        const itemsById = new Map(s.items.map((item) => [item.id, item]));
        const draftsByKey = new Map(
          s.drafts.map((draft) => [draft.key, draft]),
        );
        const removed = new Set(refresh?.removedIds);
        for (const { id } of prior.items)
          if (refresh?.replaced || !itemsById.has(id)) removed.add(id);
        const gone = (key: string) =>
          removed.has(key) ||
          (key.startsWith('compose:') && removed.has(key.slice(8)));
        const buffers = { ...this.state.buffers };
        for (const key of Object.keys(buffers)) {
          if (refresh?.replaced || gone(key)) {
            delete buffers[key];
            this.dirty.delete(key);
          } else if (
            !this.dirty.has(key) &&
            !this.state.pendingCaptures.some((c) => c.draft.key === key)
          ) {
            const item = itemsById.get(key),
              draft = draftsByKey.get(key);
            buffers[key] = {
              source: draft?.markdown ?? item?.markdown ?? '',
              revision: buffers[key].revision,
            };
          }
        }
        if (refresh?.replaced) {
          this.resetHistory();
          this.childIntents.clear();
          this.creationIntent = null;
          for (const draft of presented.drafts)
            buffers[draft.key] = {
              source: draft.markdown,
              revision: draft.revision,
            };
        }
        const pendingCaptures = this.state.pendingCaptures.filter(
          (c) => !refresh?.replaced && !gone(c.draft.key) && !removed.has(c.id),
        );
        const paused = !!this.state.captureFailure;
        const retiredHead =
          pendingCaptures[0] !== this.state.pendingCaptures[0];
        this.snapshotEpoch = this.repo.viewEpoch;
        this.patch({
          pendingCaptures,
          ...(retiredHead
            ? { captureFailure: null, error: '', status: 'Library updated' }
            : {}),
          buffers,
          purgedItemIds: [...removed],
          operation: 'navigation-reconcile',
          ...(refresh?.replaced
            ? {
                ...this.clearKeyboardReorder(
                  this.keyboardReorder
                    ? replacedKeyboardLibrary
                    : this.state.keyboardReorderError,
                ),
                snapshot: presented,
                cacheGeneration: this.state.cacheGeneration + 1,
                moveConfirmation: null,
                ...(this.state.moveConfirmation?.message === this.state.status
                  ? { status: 'Library replaced' }
                  : {}),
                location: { scope: 'live', itemId: null },
                ownerId: null,
              }
            : {}),
        });
        this.snapshot(presented);
        this.pendingRemoteOrigin = undefined;
        if (paused && retiredHead) this.scheduleWaiting(pendingCaptures);
        if (refresh?.replaced || gone(this.state.activeKey))
          this.context(composeKey(this.state.location));
        else {
          const key = this.state.activeKey;
          this.patch({
            source:
              this.state.buffers[key]?.source ??
              s.items.find((x) => x.id === key)?.markdown ??
              '',
            revision: this.state.buffers[key]?.revision ?? 0,
          });
        }
        return true;
      } catch (e) {
        this.error(e);
        return false;
      } finally {
        this.patch({ operation: null });
      }
    }, true);
  }
  private resetBuffers(snapshot: WorkspaceSnapshot) {
    this.dirty.clear();
    this.patch({
      buffers: snapshot.window
        ? {}
        : Object.fromEntries(
            snapshot.drafts.map((d) => [
              d.key,
              { source: d.markdown, revision: d.revision },
            ]),
          ),
    });
  }
  // A passive window read must not retain every draft ever scrolled past.
  // Materialize a durable draft as a buffer only when its editor needs it.
  private bufferFor(key: string, snapshot = this.state.snapshot) {
    const current = this.state.buffers[key];
    if (current || !snapshot.window) return current;
    const draft = snapshot.drafts.find((draft) => draft.key === key);
    return draft && { source: draft.markdown, revision: draft.revision };
  }
  private context(key: string) {
    const buffer = this.bufferFor(key);
    const note = this.state.snapshot.items.find((n) => n.id === key);
    const source = buffer?.source ?? note?.markdown ?? '';
    const revision = buffer?.revision ?? 0;
    if (note && source !== note.markdown) this.dirty.add(key);
    this.patch({
      activeKey: key,
      source,
      revision,
      buffers: { ...this.state.buffers, [key]: { source, revision } },
    });
  }
  sourceFor(key: string) {
    return (
      this.bufferFor(key)?.source ??
      this.state.snapshot.items.find((n) => n.id === key)?.markdown ??
      ''
    );
  }
  editSource(source: string) {
    this.editContext(this.state.activeKey, source);
  }
  editContext(key: string, source: string) {
    if (this.disposed || !this.state.loaded) return;
    const revision = (this.bufferFor(key)?.revision ?? 0) + 1;
    this.dirty.add(key);
    this.patch({
      buffers: { ...this.state.buffers, [key]: { source, revision } },
      ...(key === this.state.activeKey ? { source, revision } : {}),
      status: 'Unsaved',
      error: '',
    });
    clearTimeout(this.timer);
    if (this.retryCatalog) {
      this.holdCatalogInput();
      return;
    }
    this.timer = setTimeout(() => {
      void this.run(() => this.checkpointBuffers());
    }, 300);
  }
  // Called only inside the repository queue. Captures checkpoint; existing notes commit.
  private async checkpointBuffers(ownsView?: () => boolean) {
    if (ownsView?.() === false) return false;
    if (this.pendingRemoteOrigin) {
      this.error(
        new Error(
          'The replaced library needs recovery retry before editing can continue. Your input is retained.',
        ),
      );
      return false;
    }
    while (!this.disposed && this.dirty.size) {
      clearTimeout(this.timer);
      const key = this.dirty.values().next().value!;
      const { source, revision } = this.state.buffers[key];
      try {
        if (composeOwner(key)) {
          const started = performance.now();
          const waiting = this.state.snapshot.window
            ? this.state.pendingCaptures.filter(
                (pending) =>
                  pending.draft.key === key && this.ownsCapture(pending),
              )
            : undefined;
          const saved = waiting?.length
            ? await this.repo.checkpointDraft(
                key,
                source,
                revision,
                waiting.map(({ epoch: _, ...request }) => request),
              )
            : await this.repo.checkpointDraft(key, source, revision);
          this.observe(() => this.health!.writeResult('draft', started));
          if (ownsView?.() === false) return false;
          this.snapshot(saved);
        } else {
          // A peer can move an active edit out of this window. Save only
          // against the exact surviving ID in the same bound generation.
          const page = this.state.snapshot;
          if (
            !page.items.some((n) => n.id === key) &&
            !(
              page.window &&
              this.repo.refreshWindow &&
              (await this.structure(page)).items.some((n) => n.id === key)
            )
          )
            throw new Error(
              'This note is unavailable. Your source is retained.',
            );
          this.patch({
            status: 'Saving…',
            outcome:
              this.state.outcome === 'checkpoint-failed'
                ? 'checkpoint-failed'
                : null,
          });
          const started = performance.now();
          const saved = await this.repo.saveItemSource(key, source, {
            key,
            revision,
          });
          this.observe(() => this.health!.writeResult('edit', started));
          if (ownsView?.() === false) return false;
          this.snapshot(saved);
        }
        if (this.state.buffers[key]?.revision === revision) {
          this.dirty.delete(key);
          // A draft checkpoint protects input but never acknowledges a failed submission.
          const draft = !!composeOwner(key);
          if (draft && this.state.outcome === 'capture-failed') continue;
          this.patch({
            status: draft ? 'Draft saved' : 'Saved',
            outcome: draft ? 'draft' : 'saved',
            error: '',
          });
        }
        if (ownsView?.() === false) return false;
      } catch (e) {
        if (ownsView?.() === false) return false;
        if (ownsView && isReplacedLibrary(e)) throw e;
        this.observe(() => this.health!.writeFailure(e, !!composeOwner(key)));
        // Preserve a recoverable draft when committing the note failed. A checkpoint
        // failure must not replace the original useful save error or clear dirty state.
        if (!composeOwner(key)) {
          const latest = this.state.buffers[key];
          try {
            const saved = await this.repo.checkpointDraft(
              key,
              latest.source,
              latest.revision,
            );
            if (ownsView?.() === false) return false;
            this.snapshot(saved);
          } catch (checkpointError) {
            if (ownsView && isReplacedLibrary(checkpointError))
              throw checkpointError;
            /* Visible source remains in the buffer for retry. */
          }
        }
        if (ownsView?.() !== false) this.error(e, 'checkpoint-failed');
        return false;
      }
    }
    return !this.disposed;
  }

  private ownsCapture(capture: QueuedCapture) {
    return (
      this.snapshotEpoch === capture.epoch &&
      this.repo.viewEpoch === capture.epoch &&
      !this.pendingRemoteOrigin
    );
  }

  private async readCapture(capture: QueuedCapture) {
    if (!this.ownsCapture(capture))
      throw new Error('The library changed before the note finished saving.');
    const current =
      capture.epoch != null && this.repo.readBoundWorkspace
        ? await this.repo.readBoundWorkspace(capture.epoch, capture.id)
        : await this.repo.loadWorkspace();
    if (!this.ownsCapture(capture))
      throw new Error('The library changed before the note finished saving.');
    return {
      current,
      existing: current.items.find(
        (item) => item.id.toLowerCase() === capture.id.toLowerCase(),
      ),
    };
  }

  private async replayRequest(capture: QueuedCapture) {
    const { current, existing } = await this.readCapture(capture);
    const { epoch: _, ...request } = capture;
    // Only an already committed child can follow its exact owner across scopes.
    if (
      existing &&
      existing.id === capture.id &&
      existing.parentId !== null &&
      existing.parentId === request.location.itemId
    ) {
      request.location = {
        ...request.location,
        scope: effectiveScope(navigationEntries(current), existing.parentId),
      };
    }
    return { request, existing };
  }

  private acknowledgeCapture(saved: WorkspaceSnapshot) {
    this.snapshot(saved, {
      pendingCaptures: this.state.pendingCaptures.slice(1),
      captureFailure: null,
      status: this.dirty.size ? 'Unsaved' : 'Saved',
      error: '',
    });
  }

  // A navigation or close may resolve a lost reply, but must never submit
  // an absent note or skip over a waiting note on the user's behalf.
  private async reconcileFailedCapture() {
    const failure = this.state.captureFailure;
    if (!failure) return true;
    if (failure.absent || this.state.pendingCaptures.length !== 1) return false;
    const capture = this.state.pendingCaptures[0];
    try {
      const { request, existing } = await this.replayRequest(capture);
      if (!existing) {
        this.patch({ captureFailure: { ...failure, absent: true } });
        return false;
      }
      const saved = await this.repo.captureItem(request);
      if (!this.ownsCapture(capture)) return false;
      this.acknowledgeCapture(saved);
      return true;
    } catch {
      return false;
    }
  }

  private async checkpoint(retryReorder = false, correctionKey?: string) {
    do {
      if (!this.keyboardReorder && this.state.keyboardReorderError) {
        // The order conflict blocks the transition, but newer text still needs a checkpoint.
        await this.checkpointBuffers();
        return false;
      }
      if (!(await this.drainKeyboardReorder(false, retryReorder))) return false;
      if (!(await this.checkpointBuffers())) return false;
      // A rejected note may belong to a composer we just left. Let the user
      // reach its newer draft without retrying or replacing either source.
      if (
        correctionKey &&
        this.state.captureFailure?.absent &&
        this.state.pendingCaptures[0]?.draft.key === correctionKey &&
        this.state.buffers[correctionKey]?.source
      )
        continue;
      if (!(await this.reconcileFailedCapture())) return false;
    } while (this.dirty.size || this.keyboardReorder);
    return !this.state.keyboardReorderError;
  }

  flush() {
    return this.run(
      async () => {
        if (this.retryCatalog) {
          this.patch({ operation: 'restore' });
          try {
            const resumed = await this.retryCatalog();
            if (!resumed) return false;
            // Queued tasks refused while the binding was uncertain. Finish
            // exactly the remaining live captures before reporting a flush.
            for (const capture of [...this.state.pendingCaptures]) {
              if (!(await this.writeCapture(capture))) return false;
            }
            // Replay can yield to another edit. Apply the normal checkpoint
            // and pending-capture barrier below before allowing close.
          } finally {
            this.patch({ operation: null });
          }
        }
        return (
          (await this.checkpoint(true)) && !this.state.pendingCaptures.length
        );
      },
      false,
      true,
    );
  }

  stageKeyboardReorder(ids: readonly string[], direction: -1 | 1) {
    if (this.retryCatalog) return null;
    if (this.historyBlocksStructure()) return null;
    if (
      this.disposed ||
      !this.state.loaded ||
      this.state.query.trim() ||
      this.state.preview ||
      this.state.pendingCaptures.length ||
      this.state.operation ||
      this.pendingRemoteOrigin ||
      this.snapshotEpoch !== this.repo.viewEpoch
    )
      return null;

    const { location, snapshot } = this.state;
    if (snapshot.window && !this.repo.readStructure) return null;
    const pending = this.keyboardReorder;
    if (
      pending &&
      (this.state.keyboardReorderError ||
        !sameLocation(pending.location, location))
    )
      return null;
    const before = pending?.desired ?? siblingOrder(snapshot, location);
    const selected = new Set(ids);
    const group = before.filter((id) => selected.has(id));
    if (
      !group.length ||
      group.length !== ids.length ||
      (pending && !sameOrder(group, pending.ids))
    )
      return null;
    const after = reorderSelected(before, group, direction);
    if (sameOrder(before, after)) return null;

    const batch = pending ?? {
      location: { ...location },
      epoch: this.snapshotEpoch,
      generation: this.state.cacheGeneration,
      ids: group,
      before,
      desired: before,
      quiet: null,
      attempt: null,
    };
    batch.desired = after;
    const savingOrder = batch.attempt?.after ?? batch.before;
    if (sameOrder(after, savingOrder)) {
      batch.quiet = null;
      if (!batch.attempt) {
        this.patch(this.clearKeyboardReorder());
        return after;
      }
    } else {
      const now = performance.now();
      const first = batch.quiet?.first ?? now;
      batch.quiet = { first, due: Math.min(now + 400, first + 1_000) };
    }
    this.keyboardReorder = batch;
    this.patch({
      keyboardOrder: after,
      keyboardReorderIds: batch.ids,
      keyboardReorderLocation: batch.location,
      keyboardReorderError: '',
    });
    this.scheduleKeyboardReorder();
    return after;
  }

  dismissKeyboardReorderConflict() {
    if (!this.keyboardReorder) this.patch({ keyboardReorderError: '' });
  }

  private ownsKeyboardReorder(batch: KeyboardReorder) {
    if (this.disposed || this.keyboardReorder !== batch) return false;
    if (
      batch.epoch === this.repo.viewEpoch &&
      batch.generation === this.state.cacheGeneration
    )
      return true;
    this.patch(this.clearKeyboardReorder(replacedKeyboardLibrary));
    return false;
  }

  private keyboardOrderIn(snapshot: WorkspaceSnapshot, location: Location) {
    if (snapshot.window)
      return sameLocation(snapshot.window.location, location)
        ? snapshot.window.order
        : null;
    if (
      location.itemId !== null &&
      (!snapshot.items.some(
        (item) => item.id === location.itemId && item.kind === 'tree',
      ) ||
        effectiveScope(navigationEntries(snapshot), location.itemId) !==
          location.scope)
    )
      return null;
    return directEntries(snapshot, location).map((item) => item.id);
  }

  private clearKeyboardReorder(error = '') {
    clearTimeout(this.keyboardReorderTimer);
    this.keyboardReorder = null;
    return {
      keyboardOrder: null,
      keyboardReorderIds: null,
      keyboardReorderLocation: null,
      keyboardReorderError: error,
    };
  }

  private scheduleKeyboardReorder() {
    clearTimeout(this.keyboardReorderTimer);
    const batch = this.keyboardReorder;
    if (!batch?.quiet || batch.attempt || this.disposed) return;
    this.keyboardReorderTimer = setTimeout(
      () => void this.run(() => this.drainKeyboardReorder(true)),
      Math.max(0, batch.quiet.due - performance.now()),
    );
  }

  private async drainKeyboardReorder(dueOnly: boolean, retry = false) {
    while (!this.disposed && this.keyboardReorder) {
      const batch = this.keyboardReorder;
      if (this.state.keyboardReorderError && !retry) return false;
      if (dueOnly && (!batch.quiet || batch.quiet.due > performance.now())) {
        this.scheduleKeyboardReorder();
        return true;
      }
      clearTimeout(this.keyboardReorderTimer);
      const attempt = (batch.attempt ??= {
        after: batch.desired,
        request: null,
      });
      batch.quiet = null;
      if (!(await this.persistKeyboardReorder(batch, attempt))) return false;
    }
    return !this.disposed;
  }

  private keyboardBindingReplaced() {
    this.patch(this.clearKeyboardReorder(replacedKeyboardLibrary));
    void this.refreshFromRepository();
  }

  private async readKeyboardWorkspace(batch: KeyboardReorder) {
    try {
      return await (batch.epoch && this.repo.readBoundWorkspace
        ? this.repo.readBoundWorkspace(batch.epoch)
        : this.repo.loadWorkspace());
    } catch (error) {
      if (this.ownsKeyboardReorder(batch) && isReplacedLibrary(error))
        this.keyboardBindingReplaced();
      throw error;
    }
  }

  private async persistKeyboardReorder(
    batch: KeyboardReorder,
    attempt: NonNullable<KeyboardReorder['attempt']>,
  ) {
    const ownsView = () => this.ownsKeyboardReorder(batch);
    try {
      if (
        !(await this.checkpointBuffers(ownsView)) ||
        !ownsView() ||
        !(await this.reconcileCreations(undefined, ownsView, () =>
          this.readKeyboardWorkspace(batch),
        ))
      )
        throw new Error(this.state.error);
      if (!ownsView()) return false;
      if (!attempt.request) {
        const order = this.keyboardOrderIn(this.state.snapshot, batch.location);
        if (!order || !sameOrder(order, batch.before)) {
          this.patch(this.clearKeyboardReorder(changedKeyboardOrder));
          return false;
        }
        const source = this.state.snapshot;
        const evidence = source.window ? await this.structure(source) : source;
        if (!ownsView()) return false;
        attempt.request = this.captureReorder(
          [...batch.ids],
          [...attempt.after],
          evidence,
        );
      }
      const result = await this.repo.moveItems(attempt.request);
      if (!ownsView()) return false;
      const order = this.keyboardOrderIn(result, batch.location);
      if (!order || !sameOrder(order, attempt.after)) {
        this.snapshot(result, this.clearKeyboardReorder(changedKeyboardOrder));
        return false;
      }
      this.recordMove(
        attempt.request,
        result.window ? await this.structure(result) : result,
      );
      batch.before = attempt.after;
      batch.attempt = null;
      if (sameOrder(batch.desired, batch.before)) {
        this.snapshot(result, {
          ...this.clearKeyboardReorder(),
          status: 'Order updated',
        });
      } else {
        this.snapshot(result, { keyboardReorderError: '' });
      }
      return true;
    } catch (error) {
      if (!ownsView()) return false;
      if (isReplacedLibrary(error)) {
        this.keyboardBindingReplaced();
        return false;
      }
      if (attempt.request) {
        let current: WorkspaceSnapshot | undefined;
        try {
          current = await this.readKeyboardWorkspace(batch);
        } catch {
          // Unavailable reconciliation keeps the exact attempted write retryable.
        }
        if (!ownsView()) return false;
        if (current) {
          try {
            validateMove(
              structuredClone(await this.structure(current)),
              {
                ...attempt.request,
                operationId: undefined,
              },
              false,
              this.repo.structuralPolicy,
            );
          } catch {
            const conflict = this.clearKeyboardReorder(changedKeyboardOrder);
            if (this.state.snapshot.window && !current.window)
              this.patch(conflict);
            else this.snapshot(current, conflict);
            void this.refreshFromRepository();
            return false;
          }
        }
      }
      const detail = errorMessage(error);
      this.patch({
        keyboardReorderError: detail
          ? `Order needs retry. ${detail}`
          : 'Order needs retry.',
      });
      return false;
    }
  }
  private navigate(key: string, at: Location, options: NavigationOptions = {}) {
    const {
      clearQuery,
      promoteDestination = false,
      reveal,
      windowFocus,
      edit,
    } = options;
    const queryRevision = reveal?.queryRevision ?? this.queryRevision,
      intent = ++this.viewIntent;
    const to = { ...at };
    const retry = () => this.navigate(key, to, options);
    const ownsEdit = () =>
      !edit ||
      (!this.disposed &&
        intent === this.viewIntent &&
        edit.queryRevision === this.queryRevision &&
        this.repo.workspaceIndex === edit.index &&
        sameLocation(this.state.location, to));
    return this.run(async () => {
      // Prior queued acknowledgments can publish an intermediate location. Capture
      // this action's actual departure once, before awaits; its destination stays
      // the exact original intent and is never read from mutable selection.
      const from = { ...this.state.location };
      const request: TransitionLocation = {
        from,
        to,
        promoteDestination,
        ...(reveal ? { expectedChildId: reveal.id } : {}),
        ...(windowFocus && this.state.snapshot.window ? { windowFocus } : {}),
      };
      try {
        if (!ownsEdit()) return false;
        if (
          to.itemId !== null &&
          !reveal?.indexed &&
          !navigationEntries(this.state.snapshot).some(
            (x) =>
              x.id === to.itemId &&
              (promoteDestination || x.kind === 'tree') &&
              effectiveScope(navigationEntries(this.state.snapshot), x.id) ===
                to.scope,
          )
        )
          throw new Error('This tree is unavailable.');
        const leaving = from.scope !== to.scope || from.itemId !== to.itemId;
        const correctionKey =
          leaving && !reveal && key === composeKey(to) ? key : undefined;
        if (!(await this.checkpoint(false, correctionKey))) {
          this.retryIntent = retry;
          this.patch({ mutationRetry: true });
          return false;
        }
        if (intent !== this.viewIntent) return false;
        // After checkpointing, own the structural transition before reconciliation can yield.
        this.patch({ operation: promoteDestination ? 'promote' : 'navigate' });
        if (leaving && !(await this.reconcileCreations())) {
          this.retryIntent = retry;
          this.patch({ mutationRetry: true });
          return false;
        }
        if (intent !== this.viewIntent) return false;
        const missingInPlace =
          reveal &&
          !leaving &&
          !directEntries(this.state.snapshot, to).some(
            ({ id }) => id === reveal.id,
          );
        if (
          missingInPlace &&
          !reveal.indexed &&
          !this.state.snapshot.window?.order.includes(reveal.id)
        )
          throw new Error('This search result is no longer in that location.');
        // Editing an indexed result must fetch its exact draft even when
        // the sidebar already has the saved note. Keep the capture location.
        let snapshot = this.state.snapshot;
        if (edit) {
          if (!ownsEdit()) return false;
          const view = snapshot.window;
          const hydrate = this.repo.hydrateWindow?.bind(this.repo);
          if (!view || !hydrate)
            throw Error('This search result is unavailable.');
          const result = await hydrate(snapshot, [], edit.target);
          if (!ownsEdit() || this.state.snapshot !== snapshot) return false;
          const page = result.snapshot;
          if (
            this.repo.viewEpoch !== view.epoch ||
            !sameWindow(view, page.window) ||
            !page.items.some(
              (item) =>
                item.id === key && item.parentId === edit.target.parentId,
            ) ||
            effectiveScope(navigationEntries(page), key) !== to.scope
          )
            throw Error('This search result has changed.');
          result.accept();
          snapshot = page;
        } else if (leaving || promoteDestination || missingInPlace) {
          snapshot = await this.repo.transitionLocation(request);
        }
        // The queue prevents another successful navigation while awaiting storage.
        // Publish the valid destination with a demotion snapshot, even if a newer
        // queued view intent now owns the next location/focus continuation.
        const current = this.state.location;
        const mustLeave =
          current.scope === from.scope && current.itemId === from.itemId;
        const destination =
          intent === this.viewIntent || mustLeave ? to : current;
        this.patch({
          snapshot,
          ...(intent !== this.viewIntent
            ? { operation: 'navigation-reconcile' as const }
            : {}),
          ownerId: destination.itemId,
          location: destination,
          ...(intent === this.viewIntent &&
          clearQuery &&
          queryRevision === this.queryRevision
            ? { query: '' }
            : {}),
        });
        if (intent !== this.viewIntent) {
          if (this.state.activeKey === composeKey(from))
            this.context(composeKey(destination));
          return false;
        }
        this.context(key);
        // A newer successful visit does not discard an older captured failed action.
        // retryMutation clears that exact action only after its own acknowledgment.
        this.patch({
          error: '',
          status: 'Ready',
          mutationRetry: this.pendingMutationRetry !== null,
        });
        return true;
      } catch (e) {
        if (!ownsEdit()) return false;
        this.error(e);
        this.retryIntent = retry;
        this.patch({ mutationRetry: true });
        return false;
      } finally {
        this.patch({ operation: null });
      }
    });
  }
  newNote() {
    return this.navigate(composeKey(this.state.location), {
      ...this.state.location,
    });
  }
  openTree(id: string | null) {
    if (
      id !== null &&
      !navigationEntries(this.state.snapshot).some(
        (x) => x.id === id && x.kind === 'tree',
      )
    ) {
      this.error(new Error('This tree is unavailable.'));
      return Promise.resolve(false);
    }
    const at: Location = {
      scope:
        id === null
          ? 'live'
          : effectiveScope(navigationEntries(this.state.snapshot), id),
      itemId: id,
    };
    return this.navigate(composeKey(at), at, { clearQuery: true });
  }
  openLocation(at: Location, windowFocus?: string) {
    const captured = { ...at };
    return this.navigate(composeKey(captured), captured, {
      clearQuery: true,
      windowFocus,
    });
  }
  revealSearchResult(id: string) {
    const { snapshot, searchResults, location } = this.state;
    const match = this.repo.workspaceIndex
      ? searchResults?.matches.find(({ item }) => item.id === id)
      : undefined;
    if (!match && !navigationEntries(snapshot).some((item) => item.id === id)) {
      this.error(new Error('This search result is unavailable.'));
      return Promise.resolve(false);
    }
    const at = match
      ? { scope: location.scope, itemId: match.item.parentId }
      : itemLocation(navigationEntries(snapshot), id);
    return this.navigate(composeKey(at), at, {
      clearQuery: true,
      reveal: { id, queryRevision: this.queryRevision, indexed: !!match },
    });
  }
  selectNote(id: string) {
    const { snapshot, searchResults, query, location } = this.state;
    if (snapshot.window && query.trim()) {
      const index = this.searchBinding;
      const match = searchResults?.matches.find(({ item }) => item.id === id);
      if (!match || !index || index !== this.repo.workspaceIndex) {
        this.error(new Error('This search result is unavailable.'));
        return Promise.resolve(false);
      }
      return this.navigate(id, location, {
        edit: {
          target: { id, parentId: match.item.parentId },
          queryRevision: this.queryRevision,
          index,
        },
      });
    }
    const item = snapshot.items.find((x) => x.id === id);
    if (!item) {
      this.error(new Error('This note is unavailable.'));
      return Promise.resolve(false);
    }
    const at = this.state.query.trim()
      ? { ...this.state.location }
      : itemLocation(navigationEntries(this.state.snapshot), id);
    return this.navigate(id, at);
  }
  createTree(selectedId?: string, retry?: CreateChildTree) {
    if (this.historyBlocksStructure()) return Promise.resolve(false);
    if (this.creating) return this.creating;
    const selected = selectedId
      ? this.state.snapshot.items.find((x) => x.id === selectedId)
      : undefined;
    const parent: Location = selected
      ? {
          scope: effectiveScope(
            navigationEntries(this.state.snapshot),
            selected.id,
          ),
          itemId: selected.id,
        }
      : { ...this.state.location };
    const captured: CreateChildTree =
      retry ??
      (this.creationIntent &&
      this.creationIntent.parent.scope === parent.scope &&
      this.creationIntent.parent.itemId === parent.itemId
        ? this.creationIntent
        : {
            id: crypto.randomUUID(),
            parent,
            leave: { ...this.state.location },
          });
    this.creationIntent = captured;
    this.childIntents.set(captured.id, captured);
    const view = this.viewIntent,
      query = this.queryRevision;
    this.creating = this.run(async () => {
      // Exit cleanup follows the actual queued departure; UUID and parent remain
      // the immutable creation destination selected by the original command.
      const request: CreateChildTree = {
        ...captured,
        leave: { ...this.state.location },
      };
      this.creationIntent = request;
      this.childIntents.set(request.id, request);
      this.patch({ operation: 'create-tree', error: '' });
      try {
        if (!(await this.checkpoint())) {
          this.retryIntent = () => this.createTree(undefined, request);
          this.patch({ mutationRetry: true });
          return false;
        }
        if (!(await this.reconcileCreations(request.id))) {
          this.retryIntent = () => this.createTree(undefined, request);
          this.patch({ mutationRetry: true });
          return false;
        }
        const snapshot = await this.repo.createChildTree(request);
        this.creationIntent = null;
        this.childIntents.delete(request.id);
        this.retryIntent = null;
        this.patch({
          mutationRetry: this.uncertainPurgeRetries.size > 0,
          status: 'Tree created',
          error: '',
        });
        const departed =
          request.leave?.itemId !== null &&
          request.leave?.itemId !== undefined &&
          snapshot.items.find((x) => x.id === request.leave?.itemId)?.kind ===
            'note';
        if (
          view === this.viewIntent ||
          (departed && this.state.location.itemId === request.leave?.itemId)
        ) {
          const at = { scope: request.parent.scope, itemId: request.id };
          this.patch({
            snapshot,
            ...(view !== this.viewIntent
              ? { operation: 'navigation-reconcile' as const }
              : {}),
            ownerId: request.id,
            location: at,
            ...(query === this.queryRevision ? { query: '' } : {}),
          });
          this.context(composeKey(at));
        } else this.snapshot(snapshot);
        return true;
      } catch (e) {
        this.error(e);
        this.retryIntent = () => this.createTree(undefined, request);
        this.patch({ mutationRetry: true });
        return false;
      } finally {
        this.patch({ operation: null });
      }
    }).finally(() => (this.creating = null));
    return this.creating;
  }
  enterItem(id: string, windowFocus?: string) {
    const item = navigationEntries(this.state.snapshot).find(
      (x) => x.id === id,
    );
    if (!item) {
      this.error(new Error('This note is unavailable.'));
      return Promise.resolve(false);
    }
    const at: Location = {
      scope: effectiveScope(navigationEntries(this.state.snapshot), id),
      itemId: id,
    };
    return this.navigate(composeKey(at), at, {
      clearQuery: true,
      promoteDestination: true,
      windowFocus,
    });
  }
  private get pendingMutationRetry() {
    const retries = [...this.uncertainPurgeRetries.values()];
    return (
      retries.find(({ retry }) => this.isCurrentRetry(retry))?.retry ??
      this.historyRetry?.run ??
      this.retryIntent ??
      retries[0]?.retry ??
      null
    );
  }
  private isCurrentRetry(retry: () => Promise<boolean>) {
    return this.retryGenerations.get(retry) === this.state.cacheGeneration;
  }
  // The most recent command can retain its own UI context while an uncertain
  // purge takes priority. It becomes active only when these identities match.
  get commandRetryIdentity(): object | null {
    return this.retryIntent;
  }
  // Opaque identity lets UI continuations match a captured retry without invoking it.
  get mutationRetryIdentity(): object | null {
    return this.pendingMutationRetry;
  }
  async retryMutation() {
    const intent = this.pendingMutationRetry;
    if (!intent) return false;
    if (!this.isCurrentRetry(intent)) {
      this.error(
        new Error(
          'The library was replaced. Captured work is retained for recovery.',
        ),
      );
      return false;
    }
    const ok = await intent();
    if (ok && this.retryIntent === intent) {
      this.retryIntent = null;
      this.patch({ mutationRetry: this.uncertainPurgeRetries.size > 0 });
    }
    return ok;
  }
  feedback(status: string, error = '') {
    this.patch({ status, error });
  }
  setQuery(query: string) {
    this.queryRevision++;
    this.patch({ query });
  }
  save(key = this.state.activeKey) {
    return this.submit(key).saved;
  }

  submit(key: string): { capture?: CaptureItem; saved: Promise<boolean> } {
    if (this.retryCatalog || this.state.operation === 'restore')
      return { saved: Promise.resolve(false) };
    const compose = composeOwner(key);
    if (!compose) return { saved: this.finishEdit(key) };
    if (this.historyBlocksStructure()) return { saved: Promise.resolve(false) };
    const buffer = this.state.buffers[key];
    if (!this.state.loaded || !buffer?.source.trim()) {
      if (!this.state.pendingCaptures.length)
        this.patch({
          error:
            'Enter non-whitespace text before saving. Your draft is retained.',
        });
      return { saved: Promise.resolve(false) };
    }
    if (new TextEncoder().encode(buffer.source).length > MAX_SOURCE) {
      this.patch({
        error:
          'This note exceeds 1 MiB. Shorten it before saving. Your draft is retained.',
      });
      return { saved: Promise.resolve(false) };
    }
    const capture: QueuedCapture = {
      epoch: this.snapshotEpoch,
      id: crypto.randomUUID(),
      location:
        key === 'compose:trash'
          ? { scope: 'trash', itemId: null }
          : compose.ownerId === null
            ? { scope: 'live', itemId: null }
            : {
                scope: effectiveScope(
                  navigationEntries(this.state.snapshot),
                  compose.ownerId,
                ),
                itemId: compose.ownerId,
              },
      markdown: buffer.source,
      draft: { key, revision: buffer.revision },
    };
    if (this.health) this.submitted.set(capture, performance.now());
    // Hand off the source before yielding. No acknowledgment may write back
    // into this next revision, even if it contains identical Markdown.
    const fresh = { source: '', revision: buffer.revision + 1 };
    this.dirty.delete(key);
    // Start protection before waiting on an earlier controller operation.
    // The saved state still belongs exclusively to the note transaction.
    const defer = this.liveCleanup;
    const protection = defer
      ? undefined
      : this.state.pendingCaptures.length
        ? this.protectCapture(capture)
        : this.reserveCapture(capture);
    const scheduled = this.run(async () => {
      if (defer) await this.reserveCapture(capture);
      else if (protection) await protection;
      return this.writeCapture(capture);
    });
    this.patch({
      pendingCaptures: [...this.state.pendingCaptures, capture],
      buffers: { ...this.state.buffers, [key]: fresh },
      ...(this.state.activeKey === key ? fresh : {}),
    });
    return { capture, saved: scheduled };
  }

  private async reserveCapture(capture: QueuedCapture) {
    if (!this.repo.reserveCapture || !this.ownsCapture(capture)) return;
    const { epoch: _, ...request } = capture;
    try {
      await this.repo.reserveCapture(request);
    } catch {
      // A full device must not discard the pending card or prevent a
      // normal save attempt. Only the latter can acknowledge this input.
    }
  }

  private async protectCapture(capture: QueuedCapture) {
    if (!this.ownsCapture(capture) || !this.repo.protectCapture) return false;
    try {
      await this.repo.protectCapture(capture);
      return true;
    } catch {
      // Local storage may be unavailable or full. Keep the visible card and
      // allow the ordinary capture transaction to run or report its error.
      return false;
    }
  }

  private scheduleWaiting(waiting: readonly QueuedCapture[]) {
    for (const capture of waiting)
      void this.run(() => this.writeCapture(capture));
  }

  private async writeCapture(capture: QueuedCapture, replay = false) {
    if (this.state.captureFailure || this.state.pendingCaptures[0] !== capture)
      return false;
    const { epoch: _, ...original } = capture;
    this.patch({ operation: 'save', status: 'Saving…', error: '' });
    try {
      if (!this.ownsCapture(capture))
        throw new Error('The library changed before the note finished saving.');
      const request = replay
        ? (await this.replayRequest(capture)).request
        : original;
      const started = performance.now();
      const saved = await this.repo.captureItem(request);
      this.observe(() =>
        this.health!.writeResult(
          'capture',
          started,
          replay ? undefined : this.submitted.get(capture),
        ),
      );
      if (!this.ownsCapture(capture))
        throw new Error('The library changed before the note finished saving.');
      this.acknowledgeCapture(saved);
      return true;
    } catch (e) {
      this.observe(() => this.health!.writeFailure(e));
      // Only an authoritative read against the original library can release
      // the exact request for correction after a potentially lost reply.
      let absent = false;
      if (!isReplacedLibrary(e) && this.ownsCapture(capture)) {
        try {
          absent = !(await this.readCapture(capture)).existing;
        } catch {
          /* Keep the exact request for Retry. */
        }
      }
      const protectedSource = await this.protectCapture(capture);
      const message = errorMessage(e) || 'The note could not be saved.';
      this.patch({
        captureFailure: { message, absent },
        error: message,
        status: 'Needs retry',
        outcome: 'capture-failed',
      });
      // Keep the ordinary recovery checkpoint when this is the only input.
      // Never replace a newer draft or claim this saved the note.
      const { key, revision } = capture.draft;
      if (
        !protectedSource &&
        absent &&
        this.state.buffers[key]?.revision === revision + 1
      ) {
        try {
          this.snapshot(
            await this.repo.checkpointDraft(key, capture.markdown, revision),
          );
        } catch {
          /* The failed card remains available in memory. */
        }
      }
      return false;
    } finally {
      this.patch({ operation: null });
    }
  }

  retryCaptures() {
    const failure = this.state.captureFailure;
    if (!failure) return Promise.resolve(false);
    const batch = this.state.pendingCaptures;
    return this.run(async () => {
      if (this.state.captureFailure !== failure) return false;
      this.patch({ captureFailure: null, error: '', status: 'Saving…' });
      for (const capture of batch) {
        if (!this.state.pendingCaptures.includes(capture)) continue;
        if (
          !(await this.writeCapture(
            capture,
            capture === batch[0] && !failure.absent,
          ))
        )
          return false;
      }
      return true;
    });
  }

  returnFailedCapture() {
    const [failed, ...waiting] = this.state.pendingCaptures;
    if (
      !failed ||
      !this.state.captureFailure?.absent ||
      this.state.operation ||
      this.sourceFor(failed.draft.key) !== ''
    )
      return false;
    try {
      if (!this.ownsCapture(failed)) return false;
      const { epoch: _, ...request } = failed;
      this.repo.markCaptureReturned?.(
        request,
        (this.state.buffers[failed.draft.key]?.revision ?? 0) + 1,
      );
    } catch (error) {
      this.error(error);
      return false;
    }
    this.editContext(failed.draft.key, failed.markdown);
    this.patch({
      pendingCaptures: waiting,
      captureFailure: null,
      error: '',
      status: 'Unsaved',
    });
    this.scheduleWaiting(waiting);
    return true;
  }

  // Continuing the same active edit supersedes an older blur-owned exit.
  retainEdit(key: string) {
    if (this.state.activeKey === key && !composeOwner(key))
      this.editIntentRevision++;
  }
  finishEdit(
    key = this.state.activeKey,
    reason: 'explicit' | 'blur' = 'explicit',
  ) {
    const intentRevision = this.editIntentRevision;
    return this.run(async () => {
      if (!(await this.checkpoint())) return false;
      if (
        this.state.activeKey === key &&
        !composeOwner(key) &&
        (reason === 'explicit' || intentRevision === this.editIntentRevision)
      )
        this.context(composeKey(this.state.location));
      return true;
    });
  }
  setNoteDone(id: string, done: boolean) {
    return this.applyCompletion({ id, done });
  }
  setNotesDone(ids: string[], done: boolean) {
    return ids.length === 1
      ? this.setNoteDone(ids[0], done)
      : this.applyCompletion({ ids: [...ids], done });
  }
  toggleNotesDone(ids: string[], renderedDone: boolean) {
    const window = this.state.snapshot.window;
    if (!window || !this.repo.completionTarget)
      return this.setNotesDone(ids, renderedDone);
    return this.applyCompletion({ ids: [...ids], revision: window.revision });
  }
  private completionAttempts = new WeakMap<
    CompletionIntent,
    { id?: string; done?: boolean }
  >();
  private applyCompletion(intent: CompletionIntent) {
    const attempt = this.completionAttempts.get(intent) ?? {
      id: this.state.snapshot.window ? crypto.randomUUID() : undefined,
      done: 'done' in intent ? intent.done : undefined,
    };
    this.completionAttempts.set(intent, attempt);
    const args: [] | [string] = attempt.id ? [attempt.id] : [];
    const revision = ++this.completionIntent;
    const generation = this.state.cacheGeneration;
    this.completionGenerations.set(intent, generation);
    return this.run(async () => {
      this.patch({ operation: 'completion', error: '' });
      try {
        if (this.state.cacheGeneration !== generation)
          throw Error('The library changed. Select the notes again.');
        if (attempt.done === undefined && 'revision' in intent) {
          const read = this.repo.completionTarget?.bind(this.repo);
          if (!read || this.state.snapshot.window?.revision !== intent.revision)
            throw Error('The saved notes changed. Select the notes again.');
          attempt.done = await read(intent.ids, intent.revision);
        }
        const done = attempt.done;
        if (done === undefined)
          throw Error('Completion could not be determined.');
        if (!(await this.checkpoint())) {
          if (revision === this.completionIntent)
            this.patch({
              completionRetry: intent,
              status: 'Completion needs retry',
            });
          return false;
        }
        if (this.state.cacheGeneration !== generation)
          throw Error('The library changed. Select the notes again.');
        this.snapshot(
          await ('id' in intent
            ? this.repo.setItemDone(intent.id, done, ...args)
            : this.repo.setItemsDone(intent.ids, done, ...args)),
        );
        if (revision === this.completionIntent)
          this.patch({
            completionRetry: null,
            error: '',
            status: done ? 'Marked done' : 'Marked not done',
          });
        return true;
      } catch (e) {
        this.error(e);
        if (revision === this.completionIntent)
          this.patch({
            completionRetry: intent,
            status: 'Completion needs retry',
          });
        return false;
      } finally {
        this.patch({ operation: null });
      }
    });
  }
  retryCompletion() {
    const intent = this.state.completionRetry;
    if (
      intent &&
      this.completionGenerations.get(intent) !== this.state.cacheGeneration
    ) {
      this.error(
        new Error(
          'The library was replaced. Captured work is retained for recovery.',
        ),
      );
      return Promise.resolve(false);
    }
    return intent ? this.applyCompletion(intent) : Promise.resolve(false);
  }
  // A Session-backed page is not evidence that an off-screen creation,
  // deletion, or move succeeded. Read without changing the accepted page.
  private commandEvidence() {
    const window = this.state.snapshot.window;
    if (window && this.repo.refreshWindow && this.repo.readBoundWorkspace)
      return this.repo.readBoundWorkspace(window.epoch);
    return this.repo.loadWorkspace();
  }

  remove(id = this.state.activeKey) {
    if (composeOwner(id)) return Promise.resolve(false);
    if (this.historyBlocksStructure()) return Promise.resolve(false);
    const source = this.state.snapshot;
    const loaded = source.items.find((item) => item.id === id);
    const mountedFrom = loaded
      ? itemLocation(navigationEntries(source), id)
      : null;
    const needsStructure =
      !!source.window &&
      (!mountedFrom ||
        !sameLocation(mountedFrom, source.window.location) ||
        loaded?.kind !== 'note');
    if (needsStructure && !this.repo.readStructure) {
      this.error(Error('Deleting this entry requires the full structure.'));
      return Promise.resolve(false);
    }
    const view = this.viewIntent;
    const origin = { ...this.state.location };
    let original = needsStructure
      ? undefined
      : {
          snapshot: source,
          from: mountedFrom,
          descendants: mountedFrom ? deletionDescendants(source, id) : [],
        };
    let before: WorkspaceSnapshot | undefined;
    let attempt: DeleteAttempt | undefined;
    const repeat = (): Promise<boolean> =>
      this.run(async () => {
        this.patch({ operation: 'delete' });
        try {
          if (!original) {
            // Search can target an ancestor outside the current window. Pin
            // its subtree and former parent before flushing the composer.
            const current = this.state.snapshot;
            if (
              current.window?.epoch !== source.window?.epoch ||
              current.window?.revision !== source.window?.revision
            )
              throw new ChangedHistory();
            const snapshot = await this.structure(current);
            original = {
              snapshot,
              from: itemLocation(snapshot.items, id),
              descendants: deletionDescendants(snapshot, id),
            };
          }
          if (!(await this.checkpoint())) {
            this.retryIntent = repeat;
            this.patch({ mutationRetry: true });
            return false;
          }
          if (!(await this.reconcileCreations())) {
            this.retryIntent = repeat;
            this.patch({ mutationRetry: true });
            return false;
          }
          const prior = this.state.snapshot;
          const current = this.state.location;
          before ??= needsStructure
            ? original.snapshot
            : this.uncertainPurgeRetries.size
              ? await this.commandEvidence()
              : prior;
          // A queued scroll can evict a leaf before the first attempt. Reuse
          // its captured body only at the same saved revision and location.
          const targetSnapshot =
            needsStructure || (attempt && before.window) ? before : prior;
          let target = targetSnapshot.items.find((item) => item.id === id);
          if (
            !target &&
            source.window &&
            before.window?.epoch === source.window.epoch &&
            before.window.revision === source.window.revision &&
            sameLocation(before.window.location, source.window.location)
          )
            target = loaded;
          if (!target) throw new Error('This note is unavailable.');
          const { from, descendants } = original;
          if (!from || from.scope !== 'live')
            throw new Error('This live note is unavailable.');
          const captured = (attempt ??= {
            id: crypto.randomUUID(),
            from,
            before: siblingOrder(before, from),
            trash: siblingOrder(before, { scope: 'trash', itemId: null }),
            descendants,
            deletedAt: Math.max(
              Date.now(),
              (prior.items.find((item) => item.id === id)?.updatedAt ??
                target.updatedAt) + 1,
            ),
          });
          const leave =
            origin.scope === 'live' &&
            origin.itemId !== null &&
            (origin.itemId === id ||
              captured.descendants.some((item) => item.id === origin.itemId))
              ? origin
              : undefined;
          const saved = await this.repo.deleteItem(id, leave, captured);
          if (before.window && saved.window && this.repo.readStructure) {
            // A visit can supersede a failed Delete before its exact Retry.
            // Prove the original owner's order without changing the newer view.
            const evidence = sameLocation(captured.from, saved.window.location)
              ? saved
              : await this.structure(saved);
            const edit = captureLeafTrashHistory(target, captured, evidence);
            if (!edit) this.resetHistory();
            else if (evidence.window)
              this.pushHistory({ id: captured.id, action: 'Delete', edit });
            else this.recordHistory(captured.id, 'Delete', edit, evidence);
          } else if (!before.window)
            this.recordStructuralAction(
              captured.id,
              'Delete',
              [id],
              before,
              saved.window ? await this.structure(saved) : saved,
              (expected) => applyDelete(expected, id, leave, captured),
            );
          this.snapshot(saved);
          if (view === this.viewIntent) {
            let at = saved.window?.location ?? current;
            if (
              !saved.window &&
              current.itemId !== null &&
              effectiveScope(
                navigationEntries(this.state.snapshot),
                current.itemId,
              ) !== current.scope
            ) {
              let parent = target.parentId;
              while (
                parent !== null &&
                effectiveScope(
                  navigationEntries(this.state.snapshot),
                  parent,
                ) !== current.scope
              )
                parent =
                  this.state.snapshot.items.find((x) => x.id === parent)
                    ?.parentId ?? null;
              at = { scope: current.scope, itemId: parent };
            }
            if (!saved.window) this.patch({ ownerId: at.itemId, location: at });
            const active = this.state.activeKey;
            const entries = navigationEntries(saved);
            if (
              active === id ||
              (!sameLocation(at, current) && active !== composeKey(at)) ||
              (!composeOwner(active) &&
                (!entries.some((item) => item.id === active) ||
                  effectiveScope(entries, active) !== at.scope))
            )
              this.context(composeKey(at));
          }
          this.retryIntent = null;
          this.patch({
            status:
              target.deletedAt !== null
                ? 'This note is already in Trash. Restore is available.'
                : 'Moved to Trash',
            error: '',
            mutationRetry: this.uncertainPurgeRetries.size > 0,
          });
          return true;
        } catch (e) {
          this.error(e);
          this.retryIntent = repeat;
          this.patch({ mutationRetry: true });
          return false;
        } finally {
          this.patch({ operation: null });
        }
      });
    return repeat();
  }
  async purgeSelection(ids: string[]) {
    const selected = [...ids];
    const source = this.state.snapshot;
    const structure = await this.structure(source);
    if (
      source.window?.generation !== this.state.snapshot.window?.generation ||
      source.window?.epoch !== this.state.snapshot.window?.epoch
    )
      throw new ChangedHistory();
    return this.purgeItem(this.capturePurgeGroup(selected, structure));
  }
  capturePurge(id: string, snapshot = this.state.snapshot): PurgeItem {
    if (snapshot.window) throw Error('A complete subtree is required.');
    if (effectiveScope(navigationEntries(snapshot), id) !== 'trash')
      throw new Error('Only notes in Trash can be permanently deleted.');
    return {
      id,
      location: itemLocation(navigationEntries(snapshot), id),
      expectedSubtreeIds: subtreeIds(snapshot, id),
    };
  }
  capturePurgeGroup(
    ids: string[],
    snapshot = this.state.snapshot,
  ): PurgeRequest {
    if (snapshot.window) throw Error('A complete subtree is required.');
    if (ids.length === 1) return this.capturePurge(ids[0], snapshot);
    const group = this.captureGroup(ids, snapshot);
    if (group.from.scope !== 'trash')
      throw new Error('Only notes in Trash can be permanently deleted.');
    return {
      ids: group.ids,
      location: group.from,
      expectedSubtreeIds: subtreeIds(snapshot, group.ids),
    };
  }
  purgeItem(request: PurgeRequest): Promise<boolean> {
    if (this.historyBlocksStructure()) return Promise.resolve(false);
    const key =
      'id' in request ? request.id : JSON.stringify([...request.ids].sort());
    const pending = this.uncertainPurgeRetries.get(key);
    if (pending) {
      if (!this.isCurrentRetry(pending.retry)) this.acknowledgePurgeRetry(key);
      else if ('ids' in request) return pending.retry();
    }
    const ids = new Set(request.expectedSubtreeIds);
    for (const [activeKey, active] of this.uncertainPurgeRetries) {
      if (
        activeKey !== key &&
        this.isCurrentRetry(active.retry) &&
        ('ids' in request || 'ids' in active.request) &&
        active.request.expectedSubtreeIds.some((id) => ids.has(id))
      ) {
        this.error(
          new Error(
            'Retry the pending permanent deletion before deleting any of the same notes.',
          ),
        );
        return Promise.resolve(false);
      }
    }
    return this.runPurge(structuredClone(request), key, false);
  }
  private retainPurgeRetry(
    captured: PurgeRequest,
    key: string,
    attempted: boolean,
  ) {
    const pending = this.uncertainPurgeRetries.get(key);
    if (!pending) {
      const retry = () => this.runPurge(captured, key, attempted);
      if (attempted)
        this.uncertainPurgeRetries.set(key, { request: captured, retry });
      this.retryIntent = retry;
    }
    // Repeated Delete/reconciliation reuses the exact pending purge, without
    // replacing a newer failed command that will become Retry after its ACK.
    this.patch({ mutationRetry: true });
  }
  private acknowledgePurgeRetry(key: string) {
    const retry = this.uncertainPurgeRetries.get(key)?.retry;
    this.uncertainPurgeRetries.delete(key);
    if (this.retryIntent === retry) this.retryIntent = null;
  }
  private runPurge(
    captured: PurgeRequest,
    key: string,
    replay: boolean,
  ): Promise<boolean> {
    return this.run(async () => {
      this.patch({ operation: 'purge' });
      let attempted = replay;
      try {
        let result: PurgeResult | undefined;
        const prior = this.state.snapshot;
        if (replay) {
          const current = await this.structure(await this.commandEvidence());
          const roots = new Set(
            'id' in captured ? [captured.id] : captured.ids,
          );
          if ('ids' in captured) {
            try {
              validatePurge(structuredClone(current), captured);
            } catch {
              // A changed subtree, including a surviving descendant of an
              // absent root, cannot acknowledge this atomic purge.
              this.acknowledgePurgeRetry(key);
              this.patch({ mutationRetry: this.pendingMutationRetry !== null });
              this.error(
                new Error(
                  'The Trash selection changed. Review it before deleting again.',
                ),
              );
              return false;
            }
          }
          if (!current.items.some((x) => roots.has(x.id))) {
            // Acknowledge the existing deletion before flushing removed-owner buffers.
            result = await this.repo.purgeItem(captured);
          }
        }
        if (!result) {
          if (
            !(await this.checkpoint()) ||
            !(await this.reconcileCreations())
          ) {
            this.retainPurgeRetry(captured, key, replay);
            return false;
          }
          attempted = true;
          result = await this.repo.purgeItem(captured);
        }
        const removed = new Set(result.removedIds);
        const gone = (key: string) =>
          removed.has(key) ||
          (key.startsWith('compose:') && removed.has(key.slice(8)));
        const buffers = Object.fromEntries(
          Object.entries(this.state.buffers).filter(([key]) => !gone(key)),
        );
        for (const key of this.dirty) if (gone(key)) this.dirty.delete(key);
        for (const [id, pending] of this.childIntents)
          if (
            removed.has(id) ||
            (pending.parent.itemId !== null &&
              removed.has(pending.parent.itemId))
          ) {
            this.childIntents.delete(id);
            if (this.creationIntent?.id === id) this.creationIntent = null;
          }
        // A window already follows the nearest surviving location. The
        // loaded bodies can exclude both the current tree and its owner.
        let at = result.workspace.window?.location ?? this.state.location;
        if (
          !result.workspace.window &&
          at.itemId !== null &&
          removed.has(at.itemId)
        ) {
          const index = new Map(prior.items.map((x) => [x.id, x]));
          let parent = index.get(at.itemId)?.parentId ?? null;
          while (
            parent !== null &&
            (removed.has(parent) ||
              !result.workspace.items.some(
                (x) => x.id === parent && x.kind === 'tree',
              ))
          )
            parent = index.get(parent)?.parentId ?? null;
          at = { scope: at.scope, itemId: parent };
        }
        this.acknowledgePurgeRetry(key);
        this.clearRedo();
        const completion = this.state.completionRetry;
        const removesCompletionTarget =
          completion &&
          ('id' in completion
            ? removed.has(completion.id)
            : completion.ids.some((id) => removed.has(id)));
        if (removesCompletionTarget) this.completionIntent++;
        this.patch({
          snapshot: result.workspace,
          location: at,
          ownerId: at.itemId,
          buffers,
          purgedItemIds: [
            ...new Set([...this.state.purgedItemIds, ...result.removedIds]),
          ],
          completionRetry: removesCompletionTarget ? null : completion,
          mutationRetry: this.pendingMutationRetry !== null,
          error: '',
          status: 'Permanently deleted',
        });
        if (gone(this.state.activeKey)) this.context(composeKey(at));
        return true;
      } catch (e) {
        this.error(e);
        this.retainPurgeRetry(captured, key, attempted);
        return false;
      } finally {
        this.patch({ operation: null });
      }
    });
  }
  // A page only establishes membership for its displayed rows. Structural
  // commands use a complete metadata read at the original storage generation.
  // Never publish the projection as the editor's saved Markdown.
  private async structure(snapshot: WorkspaceSnapshot) {
    const w = snapshot.window;
    if (!w) return snapshot;
    const read = this.repo.readStructure;
    if (!read || this.repo.viewEpoch !== w.epoch) throw new ChangedHistory();
    const result = await read(w.generation);
    if (this.repo.viewEpoch !== w.epoch || result.window)
      throw new ChangedHistory();
    return result;
  }

  private async historyItem(
    snapshot: WorkspaceSnapshot,
    id: string,
    includeLocation: boolean,
  ) {
    const w = snapshot.window;
    const read = w && this.repo.readHistoryItem;
    if (w && read) {
      if (this.repo.viewEpoch !== w.epoch) throw new ChangedHistory();
      const result = await read.call(
        this.repo,
        id,
        w.generation,
        includeLocation,
      );
      if (this.repo.viewEpoch !== w.epoch) throw new ChangedHistory();
      return result;
    }
    const structure = w ? await this.structure(snapshot) : snapshot;
    const items = navigationEntries(structure);
    const item = items.find((x) => x.id === id);
    if (item)
      return {
        kind: item.kind,
        ...(includeLocation && { location: itemLocation(items, id) }),
      };
  }

  private async liveMoveStructure(
    snapshot: WorkspaceSnapshot,
    from: Location,
    to: Location,
  ) {
    const w = snapshot.window;
    const read = this.repo.readLiveMove;
    if (!w || !read || this.repo.viewEpoch !== w.epoch)
      throw new ChangedHistory();
    const result = await read.call(
      this.repo,
      { ...from },
      { ...to },
      w.generation,
    );
    if (result.window || this.repo.viewEpoch !== w.epoch)
      throw new ChangedHistory();
    return result;
  }

  async prepareMove(ids: string[], to: Location, gap: number | 'append') {
    const selection = [...ids],
      destination = { ...to };
    const snapshot = this.state.snapshot;
    const from = snapshot.window?.location;
    const scoped =
      from &&
      selection.length === 1 &&
      from.scope === 'live' &&
      destination.scope === 'live' &&
      from.itemId !== destination.itemId &&
      snapshot.window?.order.includes(selection[0]) &&
      this.repo.readLiveMove;
    const structure = scoped
      ? await this.liveMoveStructure(snapshot, from, destination)
      : await this.structure(snapshot);
    if (
      this.state.snapshot.window?.generation !== snapshot.window?.generation ||
      this.state.snapshot.window?.epoch !== snapshot.window?.epoch ||
      (snapshot.window &&
        !sameLocation(this.state.location, snapshot.window.location))
    )
      throw new ChangedHistory();
    const selected = new Set(selection);
    const index =
      gap === 'append'
        ? directEntries(structure, destination).filter(
            (item) => !selected.has(item.id),
          ).length
        : gap;
    const request = this.captureMove(selection, destination, index, structure);
    if (scoped) request.liveEpoch = snapshot.window!.epoch;
    return request;
  }

  private captureGroup(
    ids: string[],
    snapshot = this.state.snapshot,
  ): {
    ids: string[];
    from: Location;
    order: string[];
  } {
    if (!ids.length || new Set(ids).size !== ids.length)
      throw new Error('Select unique sibling notes.');
    const from = itemLocation(navigationEntries(snapshot), ids[0]);
    const order = directEntries(snapshot, from).map((x) => x.id),
      selected = new Set(ids);
    const members = new Set(order);
    if (ids.some((id) => !members.has(id)))
      throw new Error('Select notes from one sibling group.');
    return { ids: order.filter((id) => selected.has(id)), from, order };
  }
  captureMove(
    ids: string[],
    to: Location,
    toIndex: number,
    snapshot = this.state.snapshot,
  ): MoveItems {
    if (snapshot.window) throw Error('A complete sibling order is required.');
    const source = this.captureGroup(ids, snapshot),
      selected = new Set(source.ids),
      same = source.from.scope === to.scope && source.from.itemId === to.itemId;
    if (to.itemId !== null) {
      const target = snapshot.items.find((x) => x.id === to.itemId);
      if (
        !target ||
        effectiveScope(navigationEntries(snapshot), target.id) !== to.scope
      )
        throw new Error('This destination is unavailable.');
      const index = new Map(snapshot.items.map((x) => [x.id, x]));
      let parent: string | null = to.itemId;
      while (parent !== null) {
        if (selected.has(parent))
          throw new Error('A note cannot move inside itself.');
        parent = index.get(parent)?.parentId ?? null;
      }
    }
    const beforeTo = same
      ? source.order
      : directEntries(snapshot, to).map((x) => x.id);
    const remaining = beforeTo.filter((id) => !selected.has(id));
    if (
      !Number.isSafeInteger(toIndex) ||
      toIndex < 0 ||
      toIndex > remaining.length
    )
      throw new Error('Invalid insertion gap.');
    const afterTo = [
      ...remaining.slice(0, toIndex),
      ...source.ids,
      ...remaining.slice(toIndex),
    ];
    return captureMoveProof(
      snapshot,
      {
        operationId: crypto.randomUUID(),
        ids: source.ids,
        from: { ...source.from },
        to: { ...to },
        beforeFrom: [...source.order],
        beforeTo: [...beforeTo],
        afterFrom: same
          ? [...afterTo]
          : source.order.filter((id) => !selected.has(id)),
        afterTo,
      },
      this.repo.structuralPolicy,
    );
  }
  captureReorder(
    ids: string[],
    finalOrder: string[],
    snapshot = this.state.snapshot,
  ): MoveItems {
    if (snapshot.window) throw Error('A complete sibling order is required.');
    const source = this.captureGroup(ids, snapshot),
      selected = new Set(source.ids);
    const members = new Set(source.order);
    if (
      finalOrder.length !== source.order.length ||
      new Set(finalOrder).size !== finalOrder.length ||
      finalOrder.some((id) => !members.has(id)) ||
      finalOrder.filter((id) => selected.has(id)).join() !==
        source.ids.join() ||
      finalOrder.filter((id) => !selected.has(id)).join() !==
        source.order.filter((id) => !selected.has(id)).join()
    )
      throw new Error('Invalid sibling order.');
    return captureMoveProof(
      snapshot,
      {
        operationId: crypto.randomUUID(),
        ids: source.ids,
        from: { ...source.from },
        to: { ...source.from },
        beforeFrom: [...source.order],
        beforeTo: [...source.order],
        afterFrom: [...finalOrder],
        afterTo: [...finalOrder],
      },
      this.repo.structuralPolicy,
    );
  }
  async removeGroup(ids: string[]): Promise<boolean> {
    const key = JSON.stringify([...ids].sort());
    const prior = this.retryIntent;
    if (
      prior &&
      this.isCurrentRetry(prior) &&
      this.groupDeleteRetries.get(prior) === key
    )
      return prior();
    const trash: Location = { scope: 'trash', itemId: null };
    const captured = this.state.snapshot.window
      ? await this.prepareMove(ids, trash, 'append')
      : this.captureMove(
          ids,
          trash,
          directEntries(this.state.snapshot, trash).length,
        );
    const retry = (): Promise<boolean> =>
      this.itemMetadata(
        'delete',
        async () => {
          if (this.retryIntent === retry) {
            const current = await this.commandEvidence();
            try {
              validateMove(
                structuredClone(await this.structure(current)),
                {
                  ...captured,
                  operationId: undefined,
                },
                false,
                this.repo.structuralPolicy,
              );
            } catch {
              throw new ChangedGroupDeletion(
                'The selection changed. Review the notes and delete again.',
              );
            }
          }
          const saved = await this.repo.moveItems(captured);
          this.recordMove(
            captured,
            saved.window ? await this.structure(saved) : saved,
          );
          return saved;
        },
        'Moved to Trash',
        retry,
      );
    this.groupDeleteRetries.set(retry, key);
    return retry();
  }
  moveItems(request: MoveItems, shownPath?: string): Promise<boolean> {
    const captured = structuredClone(request);
    const reordered = sameLocation(captured.from, captured.to);
    const count = captured.ids.length;
    const summary = `Moved ${count} ${count === 1 ? 'note' : 'notes'} to`;
    return this.itemMetadata(
      'move',
      async () => {
        const saved = await this.repo.moveItems(captured);
        this.recordMove(
          captured,
          captured.liveEpoch
            ? await this.liveMoveStructure(saved, captured.from, captured.to)
            : saved.window
              ? await this.structure(saved)
              : saved,
        );
        return saved;
      },
      () => {
        if (reordered) return { status: 'Order updated' };
        if (!shownPath) return { status: 'Notes moved' };
        const previous = this.state.moveConfirmation;
        if (
          captured.operationId &&
          previous?.operationId === captured.operationId
        )
          return { status: previous.message };
        const message = `${summary} ${shownPath}.`;
        return {
          status: message,
          moveConfirmation: {
            operationId: captured.operationId,
            destination: captured.to,
            firstId: captured.ids[0],
            summary,
            path: shownPath,
            message,
          },
        };
      },
    );
  }
  private async reconcileCreations(
    skipChild?: string,
    ownsView?: () => boolean,
    loadWorkspace = () => this.commandEvidence(),
  ): Promise<boolean> {
    if (ownsView?.() === false) return false;
    if (![...this.childIntents.keys()].some((id) => id !== skipChild))
      return true;
    try {
      let current = await loadWorkspace();
      if (ownsView?.() === false) return false;
      for (const [id, request] of this.childIntents) {
        if (id === skipChild) continue;
        if (
          current.items.some((x) => x.id.toLowerCase() === id.toLowerCase())
        ) {
          current = await this.repo.createChildTree(request);
          if (ownsView?.() === false) return false;
        }
        this.childIntents.delete(id);
        if (this.creationIntent?.id === id) this.creationIntent = null;
      }
      if (!this.state.snapshot.window || current.window) this.snapshot(current);
      return true;
    } catch (e) {
      if (ownsView?.() !== false) this.error(e);
      return false;
    }
  }
  restoreItem(id: string) {
    return this.itemMetadata(
      'restore-item',
      async () => {
        const saved = await this.repo.restoreItem(id);
        this.clearRedo();
        return saved;
      },
      'Note restored',
    );
  }
  changeGroups(command: GroupCommand) {
    const captured = structuredClone(command);
    const epoch = this.snapshotEpoch;
    const id = crypto.randomUUID();
    let edit: GroupHistoryEdit | null | undefined;
    const attempt: GroupWriteAttempt = { id };
    return this.itemMetadata(
      'groups',
      async () => {
        if (this.snapshotEpoch !== epoch || this.repo.viewEpoch !== epoch)
          throw new GroupChangedError();
        if (edit === undefined) {
          edit = this.repo.captureGroupHistory
            ? await this.repo.captureGroupHistory(
                captured,
                this.state.snapshot.window?.generation,
              )
            : captureGroupHistory(this.state.snapshot, captured);
          if (
            captured.type !== 'editGroupMemberships' &&
            captured.type !== 'setGroupMembership'
          )
            attempt.inverse = edit?.undo;
          if (
            captured.type === 'setGroupMembership' &&
            edit?.redo.type === 'editGroupMemberships'
          )
            attempt.membership = edit.redo.edits[0];
        }
        if (!edit) return this.state.snapshot;
        const saved = await this.repo.changeGroups(captured, attempt);
        if (this.snapshotEpoch === epoch && this.repo.viewEpoch === epoch) {
          if (groupStateMatches(saved, edit.redo))
            this.pushHistory({ id, action: 'Change groups', groupEdit: edit });
          else this.resetHistory();
        }
        return saved;
      },
      () => {
        const message = this.groupStatus(captured);
        return { status: message, groupFeedback: { message } };
      },
    );
  }
  private groupStatus(command: GroupCommand) {
    switch (command.type) {
      case 'deleteGroup':
        return `Deleted ${command.group.name}.`;
      case 'restoreGroup':
        return `Restored ${command.group.name}.`;
      case 'createGroup':
        return `Created ${command.group.name}.`;
      case 'reorderGroups':
        return 'Updated group order.';
      case 'editGroupMemberships':
        return command.edits.length === 1
          ? 'Reordered notes in group.'
          : 'Moved note between groups.';
      case 'setGroupMembership': {
        const name =
          workspaceGroups(this.state.snapshot).find(
            (group) => group.id === command.groupId,
          )?.name ?? 'group';
        const count = command.itemIds.length;
        const notes = `${count} ${count === 1 ? 'note' : 'notes'}`;
        return command.present
          ? `Added ${notes} to ${name}.`
          : `Removed ${notes} from ${name}.`;
      }
    }
  }
  setItemColor(id: string, color: ColorToken | null) {
    const args: [] | [string] = this.state.snapshot.window
      ? [crypto.randomUUID()]
      : [];
    return this.itemMetadata(
      'color',
      () => this.repo.setItemColor(id, color, ...args),
      'Color updated',
    );
  }
  reorderItem(request: ReorderItem) {
    const captured = structuredClone(request);
    const actionId = crypto.randomUUID();
    captured.attempt = {
      id: actionId,
      before: siblingOrder(this.state.snapshot, captured.group),
    };
    let before: WorkspaceSnapshot | undefined;
    return this.itemMetadata(
      'reorder',
      async () => {
        before ??= this.state.snapshot.window
          ? await this.structure(this.state.snapshot)
          : this.state.snapshot;
        const saved = await this.repo.reorderItem(captured);
        this.recordStructuralAction(
          actionId,
          'Reorder',
          [captured.id],
          before,
          saved.window ? await this.structure(saved) : saved,
          (expected) => applyReorder(expected, captured),
        );
        return saved;
      },
      'Order updated',
    );
  }
  private itemMetadata(
    operation: WorkspaceOperation,
    fn: () => Promise<WorkspaceSnapshot>,
    status:
      | string
      | (() => Pick<ViewState, 'status'> &
          Partial<Pick<ViewState, 'moveConfirmation' | 'groupFeedback'>>),
    retry?: () => Promise<boolean>,
  ) {
    if (operation !== 'color' && this.historyBlocksStructure())
      return Promise.resolve(false);
    const repeat = retry ?? (() => this.itemMetadata(operation, fn, status));
    return this.run(async () => {
      this.patch({ operation });
      try {
        if (!(await this.checkpoint())) {
          this.retryIntent = repeat;
          this.patch({ mutationRetry: true });
          return false;
        }
        if (!(await this.reconcileCreations())) {
          this.retryIntent = repeat;
          this.patch({ mutationRetry: true });
          return false;
        }
        const saved = await fn();
        this.snapshot(saved);
        this.reconcileScope();
        this.retryIntent = null;
        this.patch({
          mutationRetry: this.uncertainPurgeRetries.size > 0,
          error: '',
          ...(typeof status === 'string' ? { status } : status()),
        });
        return true;
      } catch (e) {
        this.error(e);
        this.retryIntent =
          e instanceof ChangedGroupDeletion || e instanceof GroupChangedError
            ? null
            : repeat;
        this.patch({ mutationRetry: this.pendingMutationRetry !== null });
        return false;
      } finally {
        this.patch({ operation: null });
      }
    });
  }
  private reconcileScope() {
    const current = this.state.location;
    const at =
      current.itemId === null
        ? current
        : {
            ...current,
            scope: effectiveScope(
              navigationEntries(this.state.snapshot),
              current.itemId,
            ),
          };
    if (at.scope !== current.scope) this.patch({ location: at });
    if (
      !composeOwner(this.state.activeKey) &&
      effectiveScope(
        navigationEntries(this.state.snapshot),
        this.state.activeKey,
      ) !== at.scope
    )
      this.context(composeKey(at));
  }
  private resetHistory() {
    this.history = [];
    this.historyCursor = 0;
    this.clearHistoryRetry();
    this.patch({ undoAction: null, redoAction: null, historyResult: null });
  }

  private clearHistoryRetry() {
    if (!this.historyRetry) return;
    if (this.retryIntent === this.historyRetry.run) this.retryIntent = null;
    this.historyRetry = null;
    this.patch({
      historyRetryDirection: null,
      mutationRetry: this.pendingMutationRetry !== null,
    });
  }

  private historyBlocksStructure() {
    if (this.historyPending) return true;
    if (!this.historyRetry?.submitted) return false;
    this.patch({
      error: `Retry ${this.historyRetry.direction === 'undo' ? 'Undo' : 'Redo'} before making another change to note order or placement.`,
      mutationRetry: true,
    });
    return true;
  }

  private historyAvailability() {
    return {
      undoAction: this.history[this.historyCursor - 1]?.action ?? null,
      redoAction: this.history[this.historyCursor]?.action ?? null,
    };
  }

  private clearRedo() {
    if (this.history.length === this.historyCursor) return;
    this.history.length = this.historyCursor;
    this.patch(this.historyAvailability());
  }

  private recordHistory(
    id: string,
    action: NoteHistoryAction,
    edit: HistoryEdit | null,
    saved: WorkspaceSnapshot,
  ) {
    if (!edit) return;
    if (!historyMatches(saved, edit, 'after')) {
      this.resetHistory();
      return;
    }
    this.pushHistory({
      id,
      action,
      edit,
      promotionCandidate: edit.promotedDestination,
    });
  }

  private pushHistory(entry: HistoryEntry) {
    if (this.history.some(({ id }) => id === entry.id)) return;
    this.clearHistoryRetry();
    this.history = [...this.history.slice(0, this.historyCursor), entry].slice(
      -WORKSPACE_HISTORY_LIMIT,
    );
    this.historyCursor = this.history.length;
    this.patch(this.historyAvailability());
  }

  private recordMove(request: MoveItems, saved: WorkspaceSnapshot) {
    if (!request.proof || !request.operationId) return;
    const action = sameLocation(request.from, request.to)
      ? 'Reorder'
      : request.from.scope === 'live' && request.to.scope === 'trash'
        ? 'Delete'
        : 'Move';
    this.recordHistory(
      request.operationId,
      action,
      captureHistoryEdit(
        request.proof.before,
        request.proof.after,
        request.ids,
        request.to.itemId,
      ),
      saved,
    );
  }

  private recordStructuralAction(
    actionId: string,
    action: NoteHistoryAction,
    ids: string[],
    before: WorkspaceSnapshot,
    saved: WorkspaceSnapshot,
    apply: (s: WorkspaceSnapshot) => void,
  ) {
    const expected = {
      items: before.items.map((item) => ({ ...item })),
      drafts: [],
      undoDeleteIds: [],
    };
    try {
      apply(expected);
    } catch {
      this.resetHistory();
      return;
    }
    this.recordHistory(
      actionId,
      action,
      captureHistoryEdit(
        structuralItems(before),
        structuralItems(expected),
        ids,
      ),
      saved,
    );
  }

  // A checkpoint can fail before a history write takes the structural lock.
  isHistoryRetry(direction: HistoryRequest['direction']) {
    return (
      this.historyRetry?.direction === direction &&
      this.historyRetry.run === this.pendingMutationRetry
    );
  }

  undoRemove() {
    return this.changeHistory('undo');
  }

  redo() {
    return this.changeHistory('redo');
  }

  private changeHistory(direction: HistoryRequest['direction']) {
    if (this.historyRetry?.direction === direction)
      return this.historyRetry.run();
    if (this.historyBlocksStructure()) return Promise.resolve(false);
    const epoch = this.snapshotEpoch;
    const offset = direction === 'undo' ? -1 : 0;
    let entry =
      direction === 'undo' && this.keyboardReorder
        ? undefined
        : this.history[this.historyCursor + offset];
    let captured: HistoryRequest | undefined;
    let groupAttempt: GroupWriteAttempt | undefined;
    const repeat = () => {
      if (this.historyPending) return Promise.resolve(false);
      if (!entry && !this.keyboardReorder) return Promise.resolve(false);
      this.historyPending = true;
      return this.run(async () => {
        this.patch({
          operation:
            entry?.action === 'Change groups'
              ? 'groups'
              : direction === 'undo' && entry?.action === 'Delete'
                ? 'restore-item'
                : 'move',
        });
        try {
          if (this.repo.viewEpoch !== epoch) throw new ChangedHistory();
          if (
            !(await this.checkpoint()) ||
            !(await this.reconcileCreations())
          ) {
            if (this.keyboardReorder || !entry) return false;
            this.retryIntent = repeat;
            this.historyRetry = {
              direction,
              run: repeat,
              submitted: !!(captured || groupAttempt),
            };
            this.patch({ mutationRetry: true });
            return false;
          }
          if (this.repo.viewEpoch !== epoch) throw new ChangedHistory();
          const next = this.history[this.historyCursor + offset];
          if (!next || (entry && next !== entry)) {
            this.clearHistoryRetry();
            return false;
          }
          entry = next;
          if (entry.action === 'Change groups') {
            const command = entry.groupEdit[direction];
            groupAttempt ??= {
              id: crypto.randomUUID(),
              ...(command.type !== 'editGroupMemberships' && {
                inverse:
                  entry.groupEdit[direction === 'undo' ? 'redo' : 'undo'],
              }),
            };
            const saved = await this.repo.changeGroups(command, groupAttempt);
            this.historyCursor += direction === 'undo' ? -1 : 1;
            this.retryIntent = null;
            this.clearHistoryRetry();
            this.snapshot(saved, {
              ...this.historyAvailability(),
              historyResult: null,
              error: '',
              mutationRetry: this.uncertainPurgeRetries.size > 0,
              status:
                direction === 'undo'
                  ? 'Group change undone.'
                  : 'Group change redone.',
            });
            return true;
          }
          if (!captured) {
            let promotedDestination = entry.edit.promotedDestination;
            if (
              direction === 'undo' &&
              promotedDestination === this.state.location.itemId
            ) {
              // Empty trees stay open until the user exits them.
              promotedDestination = undefined;
            } else if (direction === 'redo' && entry.promotionCandidate) {
              const candidate = entry.promotionCandidate;
              const destination = await this.historyItem(
                this.state.snapshot,
                candidate,
                false,
              );
              promotedDestination =
                destination?.kind === 'note' ? candidate : undefined;
            }
            captured = {
              id: crypto.randomUUID(),
              actionId: entry.id,
              edit: { ...entry.edit, promotedDestination },
              direction,
              deletion: entry.action === 'Delete',
            };
          }
          const saved = await this.repo.applyHistory(captured);
          const evidence = await this.historyItem(
            saved,
            entry.edit.ids[0],
            true,
          );
          const where = evidence?.location;
          if (!where) throw Error('Missing note.');
          entry.edit = captured.edit;
          this.historyCursor += direction === 'undo' ? -1 : 1;
          this.retryIntent = null;
          this.clearHistoryRetry();
          const index = new Map(
            navigationEntries(saved).map((item) => [item.id, item]),
          );
          const area = where.scope === 'trash' ? 'Trash' : 'Root';
          const tail = [];
          let owner =
            where.itemId === null ? undefined : index.get(where.itemId);
          while (owner && tail.length < 2) {
            tail.unshift(itemLabel(owner));
            owner =
              owner.parentId === null || owner.deletedAt !== null
                ? undefined
                : index.get(owner.parentId);
          }
          const location = [area, ...(owner ? ['…'] : []), ...tail].join(' / ');
          this.snapshot(saved, {
            ...this.historyAvailability(),
            historyResult: { ids: entry.edit.ids },
            error: '',
            mutationRetry: this.uncertainPurgeRetries.size > 0,
            status: `${entry.action} ${direction === 'undo' ? 'undone' : 'redone'}. Notes in ${location}.`,
          });
          this.reconcileScope();
          return true;
        } catch (e) {
          const changed =
            isReplacedLibrary(e) ||
            e instanceof GroupChangedError ||
            (typeof e === 'object' &&
              e !== null &&
              'code' in e &&
              e.code === 'history_changed');
          if (changed) {
            this.resetHistory();
            this.retryIntent = null;
          } else {
            this.retryIntent = repeat;
            this.historyRetry = {
              direction,
              run: repeat,
              submitted: !!(captured || groupAttempt),
            };
          }
          if (changed)
            this.patch({ error: errorMessage(e), status: 'History cleared' });
          else this.error(e);
          this.patch({
            mutationRetry: this.pendingMutationRetry !== null,
            historyRetryDirection:
              (captured || groupAttempt) && !changed ? direction : null,
          });
          return false;
        } finally {
          this.patch({ operation: null });
        }
      }).finally(() => {
        this.historyPending = false;
      });
    };
    return repeat();
  }

  export(successStatus = 'Backup exported', kind: BackupExport = 'backup') {
    const write =
      kind === 'previous'
        ? this.repo.exportPreviousNotes?.bind(this.repo)
        : kind === 'v8'
          ? this.repo.exportV8Backup?.bind(this.repo)
          : this.repo.exportBackup.bind(this.repo);
    return this.backupAction(successStatus, async () => {
      if (!write)
        throw Error(
          kind === 'v8'
            ? 'V8 export is unavailable.'
            : 'Previous notes are unavailable.',
        );
      return write();
    });
  }
  // Archived commands are immutable and independent of current drafts.
  // Serialize the file dialog without clearing or retrying an editor error.
  exportInterruptedWork(save: () => Promise<string | null>) {
    return this.run<false | string | null>(async () => {
      this.patch({ operation: 'export' });
      try {
        return await save();
      } finally {
        this.patch({ operation: null });
      }
    });
  }
  // Previous copies use the same save barrier and lifecycle queue as
  // current exports. File handles and generation checks stay in the adapter.
  backupAction(
    successStatus: string,
    action: () => Promise<string | null | void>,
  ) {
    return this.run(async () => {
      if (!(await this.checkpoint())) return false;
      this.patch({ operation: 'export' });
      try {
        const path = await action();
        this.patch({
          status: path === null ? 'Export cancelled' : successStatus,
          error: '',
        });
        return true;
      } catch (e) {
        this.observe(() => this.health!.incident('backup'));
        this.error(e);
        return false;
      } finally {
        this.patch({ operation: null });
      }
    });
  }
  previewRestore() {
    return this.run(async () => {
      if (!(await this.checkpoint())) return false;
      this.patch({ operation: 'preview-restore' });
      try {
        const preview = await this.repo.previewRestore();
        this.patch({
          preview,
          status: preview ? 'Review replacement' : 'Restore cancelled',
          error: '',
        });
        return true;
      } catch (e) {
        this.error(e);
        return false;
      } finally {
        this.patch({ operation: null });
      }
    });
  }
  private installReplacement(s: WorkspaceSnapshot, status: string) {
    this.snapshotEpoch = this.repo.viewEpoch;
    clearTimeout(this.timer);
    this.resetHistory();
    this.sidebarSearch = new ScopedNoteSearch();
    this.snapshot(s, { query: '' });
    this.resetBuffers(s);
    this.patch({
      ownerId: null,
      location: { scope: 'live', itemId: null },
    });
    this.context(composeKey(null));
    this.completionIntent++;
    this.viewIntent++;
    this.creationIntent = null;
    this.childIntents.clear();
    this.uncertainPurgeRetries.clear();
    this.patch({ purgedItemIds: [] });
    this.retryIntent = null;
    this.patch({ mutationRetry: this.uncertainPurgeRetries.size > 0 });
    this.patch({
      query: '',
      status,
      moveConfirmation: null,
      error: '',
      completionRetry: null,
    });
  }

  private holdCatalogInput() {
    clearTimeout(this.timer);
    const sources = [
      ...this.state.pendingCaptures.map((c) => c.markdown),
      ...[...this.dirty].map((key) => this.state.buffers[key].source),
    ];
    this.patch({
      catalogRecovery: sources,
      status: 'Needs retry',
      error: sources.length
        ? 'Could not protect unsaved text. Retry or save the text as Markdown before closing.'
        : 'The updated notes could not be opened. Retry to continue.',
    });
  }

  // The incoming catalog already contains the saved drafts and a safety copy.
  // Never let a remote read overtake outstanding local input or recovery.
  adoptCatalog(
    activate: () => Promise<WorkspaceSnapshot | null>,
    options?: {
      removed?: () => string[];
      pendingComposer?: () => void;
      // A retention receipt changes no surviving source or draft.
      preserveSurvivors?: boolean;
      pendingBinding?: () =>
        (() => Promise<WorkspaceSnapshot | null>) | undefined;
      archive?: (
        buffers: { key: string; markdown: string; revision: number }[],
      ) => Promise<WorkspaceSnapshot>;
      status?: string;
    },
  ) {
    return this.run(async () => {
      if (
        this.disposed ||
        this.composing ||
        !this.state.loaded ||
        this.state.operation ||
        this.state.pendingCaptures.length ||
        this.keyboardReorder ||
        this.state.preview ||
        this.pendingRemoteOrigin ||
        this.retryIntent ||
        this.state.captureFailure ||
        this.state.mutationRetry ||
        this.state.completionRetry ||
        this.state.historyRetryDirection ||
        this.state.keyboardReorderError ||
        this.snapshotEpoch !== this.repo.viewEpoch
      )
        return false;
      if (
        options?.preserveSurvivors &&
        (this.state.location.scope !== 'live' ||
          this.state.query ||
          this.pendingMoveReads)
      )
        return false;
      // Only an uncheckpointed composer can request a later admission.
      // Save failures and dirty edits to existing notes stay actionable.
      const editing = () => {
        if (!this.dirty.size) return false;
        if (
          !this.state.error &&
          [...this.dirty].every((key) => composeOwner(key))
        )
          options?.pendingComposer?.();
        return true;
      };
      if (editing()) return false;
      const live = !!options?.preserveSurvivors;
      this.liveCleanup = live;
      this.patch({ operation: live ? 'save' : 'restore' });
      try {
        // Live editors remain writable during a Trash-only commit.
        await Promise.resolve();
        if (
          this.disposed ||
          this.composing ||
          this.state.pendingCaptures.length ||
          editing()
        )
          return false;
        // Once a generation has committed, a retry can only finish that
        // handoff. Never call the publishing worker a second time.
        let load = activate;
        const archived = new Set<string>();
        let protectedInput: { key: string; revision: number }[] = [];
        const finish = async (): Promise<boolean> => {
          let next: WorkspaceSnapshot;
          while (true) {
            try {
              const outcome = await load();
              if (!outcome) {
                // Only the exact original generation may report rollback.
                // Its dirty buffers still belong to the original editor.
                const retrying = !!this.retryCatalog;
                const checkpoint = async () => {
                  if (!(await this.checkpointBuffers())) {
                    this.retryCatalog = checkpoint;
                    this.holdCatalogInput();
                    return false;
                  }
                  this.retryCatalog = undefined;
                  this.patch({
                    catalogRecovery: undefined,
                    error: '',
                    status: 'Ready',
                  });
                  return true;
                };
                const saved = await checkpoint();
                return retrying && saved;
              }
              next = outcome;
            } catch (error) {
              const rebind = options?.pendingBinding?.();
              if (!rebind && load === activate) throw error;
              if (rebind) load = rebind;
              this.retryCatalog = finish;
              this.holdCatalogInput();
              return false;
            }
            if (this.disposed) return false;
            for (const { key } of protectedInput) archived.add(key);
            for (const { key, revision } of protectedInput)
              if (this.state.buffers[key]?.revision === revision)
                this.dirty.delete(key);
            if (
              !this.dirty.size ||
              (live &&
                !this.retryCatalog &&
                next.window &&
                next.window.epoch === this.state.snapshot.window?.epoch)
            )
              break;
            const late = [...this.dirty].map((key) => {
              const buffer = this.state.buffers[key];
              return {
                key,
                markdown: buffer.source,
                revision: buffer.revision,
              };
            });
            protectedInput = late;
            load = async () => {
              if (!options?.archive)
                throw Error('Late input requires recovery.');
              return options.archive(late);
            };
          }
          this.retryCatalog = undefined;
          const status = archived.size
            ? 'Late input saved in Recovery.'
            : (options?.status ?? 'Synced notes updated');
          this.patch({ catalogRecovery: undefined, error: '' });
          if (
            next.window &&
            this.state.snapshot.window?.epoch === next.window.epoch
          ) {
            const key = this.state.activeKey;
            const active = next.items.some((item) => item.id === key)
              ? key
              : composeKey(next.window.location);
            const composer = composeKey(next.window.location);
            const saved = next.drafts.find((d) => d.key === composer);
            const draft = next.drafts.find((d) => d.key === active);
            const note = next.items.find((item) => item.id === active);
            const source = draft?.markdown ?? note?.markdown ?? '';
            const revision =
              draft?.revision ?? this.state.buffers[active]?.revision ?? 0;
            const removed = options?.removed?.() ?? [];
            const buffers: ViewState['buffers'] = {};
            if (options?.preserveSurvivors) {
              const gone = new Set(removed);
              for (const [name, buffer] of Object.entries(this.state.buffers)) {
                if (
                  !gone.has(composeOwner(name)?.ownerId ?? name) &&
                  !archived.has(name)
                )
                  buffers[name] = buffer;
              }
            }
            this.snapshotEpoch = this.repo.viewEpoch;
            this.snapshot(next, {
              operation: 'navigation-reconcile',
              status: live && this.dirty.size ? 'Unsaved' : status,
              activeKey: active,
              source: buffers[active]?.source ?? source,
              revision: buffers[active]?.revision ?? revision,
              buffers: {
                ...buffers,
                [composer]: buffers[composer] ?? {
                  source: saved?.markdown ?? '',
                  revision: saved?.revision ?? 0,
                },
                [active]: buffers[active] ?? { source, revision },
              },
              // The view consumes purge notifications synchronously.
              purgedItemIds: removed,
            });
          } else {
            this.installReplacement(next, status);
            this.patch({ cacheGeneration: this.state.cacheGeneration + 1 });
          }
          return true;
        };
        return await finish();
      } finally {
        this.liveCleanup = false;
        this.patch({ operation: null });
      }
    });
  }

  restore(confirm = true) {
    return this.run(async () => {
      const p = this.state.preview;
      if (!p) return false;
      if (confirm && !(await this.checkpoint())) return false;
      this.patch({ operation: 'restore' });
      try {
        const s = await this.repo.confirmRestore(p.token, confirm);
        if (s) {
          this.installReplacement(s, 'Library restored');
        } else this.patch({ status: 'Restore cancelled' });
        this.patch({ preview: null });
        return true;
      } catch (e) {
        this.observe(() => this.health!.incident('recovery'));
        this.error(e);
        return false;
      } finally {
        this.patch({ operation: null });
      }
    });
  }
  dispose() {
    clearTimeout(this.timer);
    this.clearKeyboardReorder();
    this.disposed = true;
    this.indexedSearch?.abort();
    // The profile owns its worker. This controller owns only its queries.
    this.listeners.clear();
  }
}
