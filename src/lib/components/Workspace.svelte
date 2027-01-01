<script lang="ts">
  import { SearchPreviews } from '../workspace/search-preview';
  import { siblingOrder, streamSiblings } from '../workspace/window';
  import { observeActivity } from '../diagnostics/workspace-activity';
  import StorageNotice from './StorageNotice.svelte';
  import StorageView from './StorageView.svelte';
  import { storageDisplay, STORAGE_LIMIT } from '../sync/storage-usage';
  import { readSavedUsage, type SavedUsage } from '../domain/saved-usage';
  import HelpPanel from './HelpPanel.svelte';
  import DiagnosticsPanel from './DiagnosticsPanel.svelte';
  import * as health from '../diagnostics/runtime';
  import { groupDragType } from '../workspace/group-drag';
  import { onMount, tick, untrack } from 'svelte';
  import type { ColorToken, Location, Item } from '../domain/notes';
  import type { Snippet } from 'svelte';
  import BrowserBackupActions from './BrowserBackupActions.svelte';
  import type { BrowserBackupFiles } from '../platform/browser-backup-files';
  import type { EditorState } from '@codemirror/state';
  import { isTauri } from '@tauri-apps/api/core';
  import {
    providePastePreference,
    providePasteOverflow,
    readPastePreference,
    writePastePreference,
  } from '../platform/paste-preference';
  import PasteLimitDialog from './PasteLimitDialog.svelte';
  import MarkdownEditor from './MarkdownEditor.svelte';
  import ItemCard, { type PendingNote } from './ItemCard.svelte';
  import ColorPalette from './ColorPalette.svelte';
  import MoveDialog from './MoveDialog.svelte';
  import {
    createMoveDestinationCatalog,
    type MoveDestinations,
  } from '../move-search/destinations';
  import { createMoveSearch } from '../move-search/cache';
  import MoveToast from './MoveToast.svelte';
  import {
    SiblingDrag,
    siblingDragType,
    dropEdge,
    type DropPlacement,
  } from '../workspace/sibling-drag';
  import { createReorderMotion } from '../workspace/reorder-motion';
  import {
    NoteStreamLayout,
    type NoteStreamSlot,
  } from '../workspace/stream-layout';
  import type { MoveItems } from '../platform/workspace';
  import Icon from './Icon.svelte';
  import NoteGroupsRail from './NoteGroupsRail.svelte';
  import NoteGroupsPicker from './NoteGroupsPicker.svelte';
  import NoteGroupsMenu from './NoteGroupsMenu.svelte';
  import {
    workspaceGroups,
    FAVORITES_GROUP_ID,
    type GroupCommand,
  } from '../domain/groups';
  import {
    readPanelPreferences,
    writePanelPreferences,
  } from '../platform/panel-preferences';
  import TreeSidebar from './TreeSidebar.svelte';
  import ThemeSelector from './ThemeSelector.svelte';
  import SignInDialog from './SignInDialog.svelte';
  import StagingAccount from './StagingAccount.svelte';
  import type { StagingBillingPort } from '../sync/staging-account';
  import SyncStatus from './SyncStatus.svelte';
  import type { DesktopUpdateWorkspace } from '../platform/desktop-updates';
  import type {
    AuthPort,
    AuthState,
    SyncPort,
    SyncState,
  } from '../sync/service-types';
  import type { AppearancePreference } from '../platform/appearance';
  import {
    composeKey,
    composeOwner,
    directEntries,
    createHierarchyPresentation,
    navigationEntries,
    scopeIndex,
    itemLabel,
  } from '../domain/hierarchy';
  import {
    NavigationHistory,
    breadcrumbs,
    historyLocationValidator,
  } from '../workspace/navigation-history';
  import { LocationSelection } from '../workspace/selection';
  import {
    emptyMouseSelection,
    extendSelection,
    mouseSelect,
    reconcileMouseSelection,
    reorderSelected,
    type MouseSelection,
  } from '../workspace/mouse-selection';
  import {
    WorkspaceController,
    type MoveConfirmation,
    type ViewState,
  } from '../workspace/controller';
  import type { Repository } from '../platform/workspace';
  import { joinNoteSources } from '../domain/note-copy';
  import {
    copyMarkdown,
    openExternal,
    saveMarkdown,
  } from '../platform/actions';
  import { timestampPresentation } from '../domain/timestamps';
  import { markerColors } from '../workspace/colors';
  import { attachCloseGuard, type CloseAdapter } from '../platform/lifecycle';
  import { createNativeCloseAdapter } from '../platform/native-lifecycle';
  import { isLinuxDesktop } from '../platform/desktop-platform';
  import { attachMouseHistory } from '../platform/mouse-history';
  let {
    repository,
    auth,
    billing,
    sync,
    onready,
    windowAdapter,
    browserBackup,
    desktopCatalogFiles,
    webActions,
    desktopUpdateFooter,
    desktopUpdateOpen = false,
    onDesktopUpdateWorkspace,
    initialViewHidden = false,
    showStartupSync = false,
    webSuspended = false,
    appearance = 'system',
    onappearancechange = () => {},
  }: {
    repository: Repository;
    auth?: AuthPort;
    billing?: StagingBillingPort;
    sync?: SyncPort;
    windowAdapter?: CloseAdapter;
    browserBackup?: BrowserBackupFiles;
    desktopCatalogFiles?: BrowserBackupFiles;
    webActions?: Snippet;
    desktopUpdateFooter?: Snippet;
    desktopUpdateOpen?: boolean;
    onDesktopUpdateWorkspace?: (workspace: DesktopUpdateWorkspace) => void;
    initialViewHidden?: boolean;
    showStartupSync?: boolean;
    webSuspended?: boolean;
    appearance?: AppearancePreference;
    onappearancechange?: (preference: AppearancePreference) => void;
    onready?: (controller: WorkspaceController) => void;
  } = $props();
  let authState = $state<AuthState>({
    phase: 'signed-out',
    open: false,
    email: '',
    error: null,
    canCancel: true,
    authenticated: false,
    configured: false,
  });
  // Session scope is an identity token shared across status publications.
  let syncState = $state.raw<SyncState>({
    state: 'local-only',
    lastConfirmed: null,
    detail: null,
    recoveries: 0,
  });
  let startupSync = $state<'waiting' | 'checking'>();
  let syncActionActive = $state(false);
  let syncRecoveryOpen = $state(false);
  let recoveryModal = $state(false);
  let compactSync = $derived(
    !!sync &&
      (recoveryModal ||
        syncActionActive ||
        syncRecoveryOpen ||
        syncState.overflow ||
        syncState.copyConflict ||
        syncState.copyResolved ||
        syncState.state === 'needs-sync'),
  );
  let authTrigger = $state<HTMLButtonElement>();
  let dialogWasOpen = false;
  let signOutError = $state<string | null>(null);
  let signOutRetry = $state<HTMLButtonElement>();
  const previews = new SearchPreviews();
  const controller = new WorkspaceController(
    untrack(() => repository),
    {
      ...health,
      captureTransition: () => sessionActivity?.captureTransition(),
    },
  );
  const { snapshot: initialSnapshot, ...initialView } = controller.state;
  const viewState = $state(initialView);
  // Repository snapshots are immutable. Track their identity once, rather than
  // turning every saved item and its fields into reactive proxies.
  let savedSnapshot = $state.raw(initialSnapshot);
  let sessionActivity: ReturnType<typeof observeActivity> | undefined;
  let mouseSelection = $state<MouseSelection>(emptyMouseSelection());
  function selectItems(next: MouseSelection) {
    sessionActivity?.selection(
      mouseSelection,
      next,
      controller.state.snapshot.items,
    );
    mouseSelection = next;
  }
  let selected = $derived(mouseSelection.primary);
  let selectedIds = $derived(new Set(mouseSelection.ids));
  function setSelected(id: string) {
    selectItems(
      id ? { ids: [id], primary: id, anchor: id } : emptyMouseSelection(),
    );
  }
  let undoPending = $state(false);
  let undoButton = $state<HTMLButtonElement>();
  let redoButton = $state<HTMLButtonElement>();
  let undoRetry: {
    identity: object;
    epoch: number;
    interaction: number;
  } | null = null;
  const selection = new LocationSelection();
  let editHeights = $state<Record<string, number>>({});
  let expandedNotes = $state<Record<string, boolean>>({});
  $effect(() => {
    if (savedSnapshot.window) return;
    const live = new Set(savedSnapshot.items.map((n) => n.id));
    const stale = Object.keys(expandedNotes).filter((id) => !live.has(id));
    if (stale.length)
      expandedNotes = Object.fromEntries(
        Object.entries(expandedNotes).filter(([id]) => live.has(id)),
      );
  });
  type PaletteSession = {
    session: number;
    id: string;
    anchor: HTMLElement;
    returnTo: HTMLElement | null;
    pending: boolean;
    error: string;
  };
  let palette = $state<PaletteSession | null>(null);
  type MoveSession = {
    session: number;
    ids: string[];
    primary: string;
    returnTo: HTMLElement | null;
    destinations: MoveDestinations;
    search: (query: string, signal: AbortSignal) => Promise<string[] | null>;
    pending: boolean;
    error: string;
    request: MoveItems | null;
  };
  let moveSession = $state<MoveSession | null>(null);
  let moveToast = $state.raw<MoveConfirmation | null>(null);
  let openingMove = $state(false);
  let preparingMove = $state(false);
  let moveSequence = 0;
  const moveSearch = createMoveSearch();
  let paletteSequence = 0;
  let displayedRetry = $state.raw<object | null>(null);
  let paletteRetry = $state.raw<{
    session: number;
    id: string;
    label: string;
    color: ColorToken | null;
    identity: object;
    epoch: number;
  } | null>(null);
  const siblingDrag = new SiblingDrag();
  let dragGuide = $state<{ id: string; edge: DropPlacement } | null>(null);
  let draggedCard = $state('');
  function clearDrag() {
    siblingDrag.clear();
    draggedCard = '';
    dragGuide = null;
  }
  function defaultOwnedDragOver(event: DragEvent) {
    const transfer = event.dataTransfer;
    if (!transfer) return;
    if (transfer.types.includes(groupDragType)) {
      event.preventDefault();
      transfer.dropEffect = 'none';
      if (!isGroupRailTarget(event)) event.stopPropagation();
      return;
    }
    if (!siblingDrag.owns(Array.from(transfer.types))) return;
    event.preventDefault();
    transfer.dropEffect = 'none';
    dragGuide = null;
  }
  function finishOwnedDragOver(event: DragEvent) {
    const transfer = event.dataTransfer;
    // A child editor must not turn a rejected sibling move into text-copy feedback.
    if (transfer && siblingDrag.owns(Array.from(transfer.types)) && !dragGuide)
      transfer.dropEffect = 'none';
  }
  function isGroupRailTarget(event: DragEvent) {
    return (
      event.target instanceof Element &&
      !!event.target.closest('#workspace-groups')
    );
  }
  function rejectGroupDrop(event: DragEvent) {
    if (
      event.dataTransfer?.types.includes(groupDragType) &&
      !isGroupRailTarget(event)
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  }
  function rejectFileDrop(event: DragEvent) {
    const transfer = event.dataTransfer;
    if (
      !transfer ||
      (!transfer.files.length && !Array.from(transfer.types).includes('Files'))
    )
      return;
    // CodeMirror otherwise reads dropped files as source before a bubble fallback.
    event.preventDefault();
    event.stopPropagation();
    clearDrag();
  }
  function cancelUnhandledDrop(event: DragEvent) {
    // Editor text and owned card drops run first; background drops must not navigate.
    event.preventDefault();
    clearDrag();
  }
  let interaction = 0;
  let creating = false;
  let searchEnterHeld = false;
  let pendingSearchTab = $state.raw<{
    input: HTMLInputElement;
    query: string;
    scope: Location['scope'];
    request: number;
    epoch: number;
  } | null>(null);
  let searchReorderFocus: { id: string; blurred: boolean } | null = null;
  let captureRetry: {
    identity: object;
    epoch: number;
    interaction: number;
  } | null = null;
  let searchRevealRetry: { identity: object; id: string } | null = null;
  function retainCaptureRetry(request: number) {
    const identity = controller.commandRetryIdentity;
    if (identity)
      captureRetry = { identity, epoch: workspaceEpoch, interaction: request };
  }
  let keepFormatting = $state(true);
  providePastePreference(() => keepFormatting);
  let overflow = $state.raw<{ text: string; refocus: () => void } | null>(null);
  providePasteOverflow((text, refocus) => {
    if (!overflow) overflow = { text, refocus };
  });
  async function closeOverflow() {
    const previous = overflow;
    overflow = null;
    await tick();
    if (!modal && document.activeElement === document.body) previous?.refocus();
  }
  let composer = $state<MarkdownEditor>();
  let composerHeight = $state(0);
  const noteBodies = new Map<string, ItemCard>();
  function bindCard(id: string, card: ItemCard | null) {
    if (card) noteBodies.set(id, card);
    else noteBodies.delete(id);
  }
  let captureFenced = $state(false);
  let inlineFenced = $state(false);
  let selectedEditingContext = $state<{ id: string; fenced: boolean } | null>(
    null,
  );
  $effect(() => {
    if (
      selectedEditingContext &&
      selectedEditingContext.id !== selectedNote?.id
    )
      selectedEditingContext = null;
  });
  let search = $state<HTMLInputElement>();
  let stream = $state<HTMLElement>();
  let reorderMotion: ReturnType<typeof createReorderMotion> | undefined;
  let closeFailed = $state(false);
  let closeReturnFocus: HTMLElement | null = null;
  let detailsOpen = $state(false);
  let groupsOpen = $state(false);
  let helpOpen = $state(false);
  let helpPanel = $state<HelpPanel>();
  let storageNotice = $state<StorageNotice>();
  const helpAction = $derived(
    helpOpen ? 'Hide Help & support' : 'Show Help & support',
  );
  const helpIndicator = $derived.by(() => {
    const notice = storageNotice?.indicator();
    const status = helpPanel?.status();
    const description = [
      status?.saveAlert,
      notice && 'Sync storage — ' + notice.title,
      status?.running && 'Troubleshooting in progress',
    ]
      .filter(Boolean)
      .join(' · ');
    if (!description) return;
    return {
      description,
      tone: status?.saveAlert ? 'urgent' : (notice?.tone ?? 'info'),
    };
  });
  let helpToggle = $state<HTMLButtonElement>();
  let storageView = $state<StorageView>();
  let accountView = $state<StagingAccount>();
  let diagnosticsPanel = $state<DiagnosticsPanel>();
  let panelMedia: MediaQueryList;
  function savePanels() {
    writePanelPreferences({ groupsOpen, detailsOpen, helpOpen });
  }
  function togglePanel(
    panel: 'groups' | 'details' | 'help',
    event: MouseEvent,
  ) {
    const narrow = panelMedia.matches;
    const active = document.activeElement;
    // Keep a newer editor or recovery target on synthetic activation.
    if (
      event.detail > 0 ||
      (active?.closest(
        '#workspace-groups, #workspace-details, #workspace-help',
      ) &&
        (narrow || active.closest('#workspace-' + panel)))
    ) {
      (event.currentTarget as HTMLButtonElement).focus();
    }
    groupsOpen = panel === 'groups' ? !groupsOpen : !narrow && groupsOpen;
    detailsOpen = panel === 'details' ? !detailsOpen : !narrow && detailsOpen;
    helpOpen = panel === 'help' ? !helpOpen : !narrow && helpOpen;
    if (narrow) savePanels();
    else {
      // Preserve a first wide layout for narrow startup, without overwriting
      // an explicit Details choice saved by another window.
      const saved = readPanelPreferences();
      writePanelPreferences({
        detailsOpen:
          panel === 'details'
            ? detailsOpen
            : (saved.detailsOpen ?? detailsOpen),
        ...(panel === 'groups' && { groupsOpen }),
        ...(panel === 'help' && { helpOpen }),
      });
    }
  }
  function keepLeftmostPanel(target: HTMLElement | null) {
    if (
      !panelMedia.matches ||
      [groupsOpen, detailsOpen, helpOpen].filter(Boolean).length < 2
    )
      return;
    if (groupsOpen && detailsOpen) {
      if (target && detailsRail?.contains(target)) detailsToggle?.focus();
      detailsOpen = false;
    }
    if ((groupsOpen || detailsOpen) && helpOpen) {
      if (target?.closest('#workspace-help')) helpToggle?.focus();
      helpOpen = false;
    }
    savePanels();
  }
  let collapsedGroups = $state.raw(new Set<string>());
  let groupMenu = $state.raw<{ x: number; y: number; ids: string[] } | null>(
    null,
  );
  let groupPicker = $state<{
    ids: string[];
    createOnly: boolean;
    returnTo: HTMLElement | null;
    pending: boolean;
    error: string;
    retry: object | null;
  } | null>(null);
  let noteGroups = $derived(workspaceGroups(savedSnapshot));
  let navigationRows = $derived(navigationEntries(savedSnapshot));
  let navigationById = $derived(
    new Map(navigationRows.map((item) => [item.id, item])),
  );
  let itemsById = $derived.by(() => {
    const items = new Map(savedSnapshot.items.map((item) => [item.id, item]));
    if (savedSnapshot.window)
      for (const match of viewState.searchResults?.matches ?? [])
        items.set(match.item.id, match.item);
    return items;
  });
  let favoriteIds = $derived(new Set(noteGroups[0].itemIds));
  let groupTargets = $derived(
    commandSelection().filter((id) => scopes.get(id) === 'live'),
  );
  function toggleSection(id: string) {
    const next = new Set(collapsedGroups);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    collapsedGroups = next;
    writePanelPreferences({ collapsed: [...next] });
  }
  function toggleFavorite(ids: string[]) {
    if (!ids.length) return;
    void controller.changeGroups({
      type: 'setGroupMembership',
      groupId: FAVORITES_GROUP_ID,
      itemIds: [...ids],
      present: !ids.every((id) => favoriteIds.has(id)),
    });
  }
  function showGroupMenu(id: string, x: number, y: number) {
    if (blocked || palette || scopes.get(id) !== 'live') return false;
    if (!selectedIds.has(id)) setSelected(id);
    const ids = viewState.query.trim() ? [id] : selectedGroup(id);
    groupMenu = { x, y, ids };
    return true;
  }
  function groupContextMenu(event: MouseEvent) {
    if (
      viewState.searchPending ||
      !(event.target instanceof Element) ||
      event.target.closest(
        'input,textarea,[contenteditable="true"],a,button',
      ) ||
      window.getSelection()?.toString()
    )
      return;
    const id =
      event.target.closest<HTMLElement>('[data-entry-id]')?.dataset.entryId;
    if (id && showGroupMenu(id, event.clientX, event.clientY))
      event.preventDefault();
  }
  function closeGroupMenu(restore: boolean) {
    groupMenu = null;
    if (restore) stream?.focus({ preventScroll: true });
  }
  function pickGroup(
    ids: string[],
    createOnly = false,
    returnTo: HTMLElement | null = null,
  ) {
    groupMenu = null;
    groupPicker = {
      ids: [...ids],
      createOnly,
      pending: false,
      error: '',
      retry: null,
      returnTo:
        returnTo ??
        (document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null),
    };
  }
  function closeGroupPicker() {
    if (groupPicker?.pending) return;
    const target = groupPicker?.returnTo;
    groupPicker = null;
    void tick().then(() => {
      if (
        groupPicker ||
        (document.activeElement !== document.body &&
          document.activeElement !== null)
      )
        return;
      if (target?.isConnected && target.getClientRects().length)
        target.focus({ preventScroll: true });
      else stream?.focus({ preventScroll: true });
    });
  }
  function submitGroupChoice(choice: { groupId: string } | { name: string }) {
    const picker = groupPicker;
    if (!picker || picker.pending || picker.retry) return;
    const command: GroupCommand =
      'groupId' in choice
        ? {
            type: 'setGroupMembership',
            groupId: choice.groupId,
            itemIds: [...picker.ids],
            present: true,
          }
        : {
            type: 'createGroup',
            group: {
              id: crypto.randomUUID(),
              name: choice.name,
              itemIds: [...picker.ids],
            },
          };
    void runGroupChoice(() => controller.changeGroups(command));
  }
  async function runGroupChoice(run: () => Promise<boolean>) {
    const picker = groupPicker;
    if (!picker || picker.pending) return;
    const priorRetry = controller.commandRetryIdentity;
    picker.pending = true;
    picker.error = '';
    const ok = await run();
    if (groupPicker !== picker) return;
    picker.pending = false;
    if (ok) closeGroupPicker();
    else {
      picker.error = controller.state.error;
      const retry = controller.commandRetryIdentity;
      if (retry !== priorRetry || retry === picker.retry) picker.retry = retry;
    }
  }
  function retryGroupChoice() {
    if (
      !groupPicker?.retry ||
      groupPicker.retry !== controller.mutationRetryIdentity
    )
      return;
    void runGroupChoice(() => followRetry(controller.retryMutation()));
  }
  function shiftGroup(id: string, direction: -1 | 1) {
    const before = noteGroups.map((g) => g.id),
      index = before.indexOf(id),
      next = index + direction;
    if (index <= 0 || next < 1 || next >= before.length)
      return Promise.resolve(false);
    const after = [...before];
    [after[index], after[next]] = [after[next], after[index]];
    return controller.changeGroups({ type: 'reorderGroups', before, after });
  }
  function deleteNoteGroup(id: string) {
    const group = noteGroups.find((g) => g.id === id);
    if (!group || id === FAVORITES_GROUP_ID) return Promise.resolve(false);
    return controller.changeGroups({
      type: 'deleteGroup',
      group,
      before: noteGroups.map((g) => g.id),
    });
  }
  function visitGroupItem(id: string) {
    if (scopes.get(id) !== 'live') return;
    if (navigationById.get(id)?.kind === 'tree')
      void openTree(id, undefined, 'live', true);
    else void revealSelectedResult(id, true);
  }
  let nativeChrome = $state(false);
  let linuxDesktop = $state(false);
  let closeAdapter: CloseAdapter;
  let commandKey = $derived(linuxDesktop ? 'Control' : 'Meta');
  let commandLabel = $derived(linuxDesktop ? 'Control' : 'Command');
  let commandGlyph = $derived(linuxDesktop ? 'Ctrl' : '⌘');
  let commandPrefix = $derived(linuxDesktop ? 'Ctrl+' : '⌘');
  const navigation = new NavigationHistory();
  let historyRevision = $state(0);
  let backVisit = $derived.by(() => {
    void historyRevision;
    return navigation.target(-1, validVisit);
  });
  let forwardVisit = $derived.by(() => {
    void historyRevision;
    return navigation.target(1, validVisit);
  });
  let crumbs = $derived(breadcrumbs(navigationRows, viewState.location));
  let commandHeld = $state(false);
  let hintFocus = $state.raw<EventTarget | null>(null);
  let hintTextSelected = $state(false);
  let detailsToggle = $state<HTMLButtonElement>();
  let detailsRail = $state<HTMLElement>();
  let detailsPane = $state<HTMLElement>();
  let retryLoad = $state<HTMLButtonElement>();
  const editorAttention = $derived(
    !!(
      viewState.catalogRecovery ||
      viewState.captureFailure ||
      viewState.error ||
      viewState.keyboardReorderError ||
      viewState.completionRetry ||
      viewState.mutationRetry
    ),
  );
  const compactRequested = $derived(!!compactSync || editorAttention);
  let compactSince = $state<number | null>(null);
  let followingSync = $state(false);
  let followingSave = $state(false);
  let panelRetry = $state.raw<Promise<boolean> | null>(null);
  let closingNote = $state('');

  // Time continuous demand, not individual messages. A recovery interaction
  // already open in Details must survive a responsive collapse in place.
  $effect.pre(() => {
    if (detailsOpen || !viewState.loaded) {
      compactSince = null;
      return;
    }
    if (!compactRequested || compactSince !== null) return;
    const reveal = () => {
      compactSince = performance.now();
    };
    if (
      syncActionActive ||
      syncRecoveryOpen ||
      recoveryModal ||
      detailsPane
        ?.querySelector('.workspace-feedback')
        ?.contains(document.activeElement)
    ) {
      reveal();
      return;
    }
    const timer = setTimeout(reveal, 500);
    return () => clearTimeout(timer);
  });

  // Stop following each retry independently. An unrelated save or background
  // sync must not extend a notification that is already closing.
  const syncPending = $derived(followingSync && syncState.state === 'syncing');
  const progress = $derived(
    syncPending ? 'Syncing' : panelRetry ? 'Saving…' : null,
  );

  // Only the operation started for this notification can acknowledge it.
  // This includes navigation, which does not produce a saved-note status.
  async function followRetry(
    attempt: Promise<boolean>,
    message = 'Work complete.',
  ) {
    if (compactSince === null || !editorAttention) return attempt;
    panelRetry = attempt;
    try {
      const ok = await attempt;
      if (ok && panelRetry === attempt && !editorAttention)
        closingNote = message;
      return ok;
    } finally {
      if (panelRetry === attempt) panelRetry = null;
    }
  }

  $effect.pre(() => {
    if (compactSince === null) {
      followingSync = false;
      followingSave = false;
      panelRetry = null;
      closingNote = '';
      return;
    }
    if (syncState.state === 'needs-sync') {
      followingSync = true;
      closingNote = '';
    } else if (followingSync && !syncPending) {
      followingSync = false;
      closingNote = syncState.state === 'up-to-date' ? 'Sync complete.' : '';
    }
    if (editorAttention) {
      followingSave =
        !viewState.mutationRetry &&
        !viewState.completionRetry &&
        !viewState.keyboardReorderError &&
        viewState.outcome === 'checkpoint-failed';
      closingNote = '';
    } else if (followingSave) {
      if (viewState.outcome === 'saved') closingNote = 'Save complete.';
      if (viewState.outcome === 'draft') closingNote = 'Draft saved.';
      followingSave = false;
    }
  });

  $effect(() => {
    if (compactSince === null || compactRequested || progress) return;
    // Leave time to read a late completion even after a long retry.
    const remaining = 3000 - (performance.now() - compactSince);
    const timer = setTimeout(
      () => {
        compactSince = null;
      },
      Math.max(remaining, 2000),
    );
    return () => clearTimeout(timer);
  });

  async function retryFromPanel(action: () => Promise<boolean> | void) {
    const recovery = !!controller.state.catalogRecovery;
    const focus = observeSubmissionFocus();
    try {
      await action();
      await tick();
      if (
        (!detailsOpen || recovery) &&
        focus.mayRestore() &&
        document.activeElement === document.body
      )
        stream?.focus();
    } finally {
      focus.stop();
    }
  }
  function focusDetailsFromSync() {
    if (
      detailsPane
        ?.querySelector('.sync-status')
        ?.contains(document.activeElement)
    )
      detailsToggle?.focus();
  }
  $effect.pre(() => {
    if (!detailsOpen && !compactSync) focusDetailsFromSync();
  });
  function updateSyncAction(active: boolean) {
    untrack(() => {
      if (
        !active &&
        syncActionActive &&
        !detailsOpen &&
        syncState.state !== 'needs-sync' &&
        !syncState.overflow &&
        !syncRecoveryOpen &&
        !recoveryModal
      )
        focusDetailsFromSync();
      syncActionActive = active;
    });
  }
  function updateSyncRecovery(open: boolean) {
    untrack(() => {
      if (
        !open &&
        syncRecoveryOpen &&
        !detailsOpen &&
        !syncActionActive &&
        syncState.state !== 'needs-sync' &&
        !syncState.overflow &&
        !recoveryModal
      )
        focusDetailsFromSync();
      syncRecoveryOpen = open;
    });
  }
  let workspaceEpoch = $state(0);
  let captureKey = $derived(composeKey(viewState.location));
  const failedCapture = $derived(
    viewState.captureFailure ? viewState.pendingCaptures[0] : undefined,
  );
  const savingCapture = $derived(
    !failedCapture && viewState.pendingCaptures.length > 0,
  );
  const sameLocation = (a: Location, b: Location) =>
    a.scope === b.scope && a.itemId === b.itemId;
  let metadataView = $derived(
    JSON.stringify([
      captureKey,
      viewState.location.scope,
      viewState.query,
      workspaceEpoch,
    ]),
  );
  $effect(() => {
    // A drag belongs to one exact view, including its search and replacement epoch.
    void metadataView;
    siblingDrag.invalidate();
    draggedCard = '';
    dragGuide = null;
    untrack(() => {
      if (!palette?.pending) palette = null;
    });
  });
  let currentLocation = $derived(viewState.location);
  let keyboardOrder = $derived.by(() => {
    const captured = viewState.keyboardReorderLocation;
    return captured?.scope === currentLocation.scope &&
      captured.itemId === currentLocation.itemId
      ? viewState.keyboardOrder
      : null;
  });
  let projectedPositions = $derived(
    keyboardOrder
      ? new Map(keyboardOrder.map((id, position) => [id, position]))
      : null,
  );
  let scopes = $derived(
    scopeIndex(
      savedSnapshot.window
        ? [...new Map([...navigationById, ...itemsById]).values()]
        : savedSnapshot.items,
    ),
  );
  const moveDestinationCatalog = $derived(
    createMoveDestinationCatalog(savedSnapshot.items, scopes),
  );
  let validVisit = $derived(historyLocationValidator(navigationRows, scopes));
  let hierarchy = $derived(
    createHierarchyPresentation(
      navigationRows
        .filter((x) => x.kind === 'tree' && scopes.get(x.id) === 'live')
        .map((tree) => {
          const position = projectedPositions?.get(tree.id);
          return position === undefined ? tree : { ...tree, position };
        }),
    ),
  );
  let locationHierarchy = $derived(
    createHierarchyPresentation(
      navigationRows.filter(
        (x) =>
          x.kind === 'tree' && scopes.get(x.id) === viewState.location.scope,
      ),
      viewState.location.scope === 'trash' ? 'Trash' : 'Root',
    ),
  );
  let deletionRoot = $derived.by(() => {
    let item = selectedNote ?? currentTree;
    while (item && item.deletedAt === null && item.parentId !== null)
      item = navigationById.get(item.parentId);
    return item?.deletedAt !== null ? item : undefined;
  });
  let currentTree = $derived(
    viewState.ownerId === null
      ? undefined
      : navigationById.get(viewState.ownerId),
  );
  let destination = $derived(locationHierarchy.label(viewState.ownerId).text);
  let editorStates = $state.raw(new Map<string, EditorState>());
  const focusRequestCleanups = new Set<() => void>();
  let disposed = false;
  let savedSiblings = $derived(streamSiblings(savedSnapshot, currentLocation));
  let siblingEntries = $derived.by(() => {
    if (!keyboardOrder) return savedSiblings;
    if (keyboardOrder.length !== savedSiblings.length) return savedSiblings;
    const entries = new Map(savedSiblings.map((item) => [item.id, item]));
    const projected = keyboardOrder.map((id) => entries.get(id));
    return projected.every((item) => item !== undefined)
      ? projected
      : savedSiblings;
  });
  let savedSiblingIds = $derived(savedSiblings.map((item) => item.id));
  let siblingOrdinals = $derived(
    new Map(siblingEntries.map((item, index) => [item.id, index])),
  );
  let searchResults = $derived(viewState.searchResults);
  let visibleNotes = $derived(
    viewState.query.trim()
      ? (searchResults?.matches.map((match) => match.item) ?? [])
      : siblingEntries,
  );
  let visibleOrdinals = $derived(
    visibleNotes === siblingEntries
      ? siblingOrdinals
      : new Map(visibleNotes.map((item, index) => [item.id, index])),
  );
  let matchedLines = $derived(
    new Map(
      (searchResults?.matches ?? viewState.refreshingMatches)?.map((match) => [
        match.item.id,
        match.lineIndex,
      ]),
    ),
  );
  let selectedSearchIndex = $derived(
    viewState.query.trim() ? (visibleOrdinals.get(selected) ?? -1) : -1,
  );
  let activeNote = $derived(itemsById.get(viewState.activeKey));
  let shownEntries = $derived(
    activeNote && !visibleOrdinals.has(activeNote.id)
      ? [activeNote, ...visibleNotes]
      : visibleNotes,
  );
  const shownOrdinals = $derived(
    shownEntries === visibleNotes
      ? visibleOrdinals
      : new Map(shownEntries.map((item, index) => [item.id, index])),
  );
  let streamEntries = $derived.by(() => {
    // Retain keyed cards and their disclosure controls until the current
    // revision arrives. Selection, commands, and counts use current results.
    if (viewState.refreshingMatches) {
      const entries = viewState.refreshingMatches.map(({ item }) => item);
      if (activeNote && !entries.some((item) => item.id === activeNote.id))
        entries.unshift(activeNote);
      return entries;
    }
    if (viewState.query.trim() || !viewState.pendingCaptures.length)
      return shownEntries;
    // Pending cards follow the saved siblings and never participate in selection.
    const pending: PendingNote[] = viewState.pendingCaptures
      .filter(
        (c) =>
          sameLocation(c.location, viewState.location) &&
          !shownOrdinals.has(c.id),
      )
      .map((c) => ({
        id: c.id,
        markdown: c.markdown,
        pending: true,
        status:
          c.id === failedCapture?.id
            ? 'failed'
            : c.id === viewState.pendingCaptures[0].id
              ? 'saving'
              : 'waiting',
      }));
    return [...shownEntries, ...pending];
  });
  type StreamEntry = (typeof streamEntries)[number];
  const LARGE_STREAM = 64;
  const cardNodes = new Map<string, HTMLElement>();
  const cardIds = new WeakMap<Element, string>();
  const measuredHeights = new Map<string, number>();
  let cardObserver: ResizeObserver | undefined;
  let measuredRevision = $state(0);
  let viewportTop = $state(0);
  let viewportAtEnd = $state(false);
  let viewportMetrics = $state.raw({ height: 600, inset: 0 });
  let rowEstimate = $state(50);
  let textSelection = $state.raw<{ first: string; last: string } | null>(null);
  let revealTarget = $state('');
  let revealRevision = 0;
  const deferredExpansions = new Set<string>();
  const searchQuery = $derived(viewState.query.trim());
  let previousStreamLayout: NoteStreamLayout<StreamEntry> | null = null;
  const streamLayout = $derived.by(() => {
    previousStreamLayout =
      !searchQuery && streamEntries.length > LARGE_STREAM
        ? new NoteStreamLayout(
            streamEntries,
            rowEstimate,
            measuredHeights,
            previousStreamLayout ?? undefined,
          )
        : null;
    return previousStreamLayout;
  });
  let streamTail: string | undefined;
  $effect.pre(() => {
    const tail = streamLayout?.entries.at(-1)?.id;
    // Pin the same tail through height corrections. Independently appended
    // siblings leave the current viewport at the previously visible notes.
    if (tail !== streamTail) {
      // A mounted card can resize before the observer measures it.
      // Refresh the layout while the end pin still suppresses scroll
      // corrections, then capture the current offset for the append.
      if (streamTail && streamLayout?.indices.has(streamTail)) {
        untrack(() => {
          if (viewportAtEnd && stream) {
            measureStreamCards([...cardNodes.values()]);
            viewportTop = stream.scrollTop;
          }
        });
      }
      viewportAtEnd = false;
    }
    streamTail = tail;
  });
  const streamSlots = $derived.by((): NoteStreamSlot<StreamEntry>[] => {
    const layout = streamLayout;
    // Search already caps the result set. Publish its cards together with the count.
    if (!layout)
      return streamEntries.map((entry) => ({ key: entry.id, entry }));
    void measuredRevision;
    const retained: { start: number; end: number }[] = [];
    const focused =
      hintFocus instanceof Element
        ? hintFocus.closest<HTMLElement>('[data-entry-id]')?.dataset.entryId
        : undefined;
    for (const id of [
      selected,
      viewState.activeKey,
      focused,
      draggedCard,
      palette?.id,
      revealTarget,
    ]) {
      const index = id ? layout.indices.get(id) : undefined;
      if (index !== undefined) retained.push({ start: index, end: index + 1 });
    }
    if (textSelection) {
      const first = layout.indices.get(textSelection.first);
      const last = layout.indices.get(textSelection.last);
      if (first !== undefined && last !== undefined)
        retained.push({
          start: Math.min(first, last),
          end: Math.max(first, last) + 1,
        });
    }
    const top = viewportAtEnd
      ? layout.offset(layout.entries.length) - viewportMetrics.height
      : viewportTop - viewportMetrics.inset;
    // Keep a half-viewport on either side during wheel and trackpad scrolling.
    return layout.slots(
      top - viewportMetrics.height / 2,
      viewportAtEnd
        ? layout.offset(layout.entries.length)
        : top + viewportMetrics.height * 1.5,
      retained,
    );
  });
  // Fetch exactly the visible and retained rows, without allowing an old
  // page request to replace a later navigation or mutation.
  let hydration: Promise<boolean> | undefined;
  let retryDemand = $state.raw<ViewState['windowError']>();
  $effect(() => {
    if (!savedSnapshot.window || searchQuery) {
      return;
    }
    const ids: string[] = [];
    const missing: string[] = [];
    for (const slot of streamSlots) {
      if (!('entry' in slot) || 'pending' in slot.entry) continue;
      if ('unloaded' in slot.entry) missing.push(slot.entry.id);
      ids.push(slot.entry.id);
    }
    // The error can resize the viewport. Suppress automatic retries of
    // that same missing page, without blocking a scroll to a new page.
    const failed = viewState.windowError;
    const overlaps = !!failed && missing.some((id) => failed.ids.includes(id));
    if (
      !missing.length ||
      viewState.pendingCaptures.length ||
      (overlaps && retryDemand !== failed)
    )
      return;
    // An earlier scroll can still be reading when the new viewport already
    // has everything it needs. Do not evict those rows with the old reply.
    const page = new AbortController();
    untrack(() => {
      hydration = controller.loadVisibleRows(ids, page.signal);
    });
    return () => page.abort();
  });
  $effect(() => {
    if (streamLayout && stream)
      untrack(() => measureStreamCards([...cardNodes.values()]));
  });
  $effect(() => {
    const viewport = stream;
    if (!viewport || !streamLayout || !viewportAtEnd) return;
    void streamSlots;
    // The actual tail can get taller when its Markdown cards replace estimates.
    const frame = requestAnimationFrame(() => {
      if (viewportAtEnd && stream === viewport)
        setStreamTop(viewport, viewport.scrollHeight);
    });
    return () => cancelAnimationFrame(frame);
  });
  function observeStream(node: HTMLElement) {
    const changedCards = new Set<Element>();
    let cardFrame = 0;
    cardObserver = new ResizeObserver((entries) => {
      for (const { target } of entries) changedCards.add(target);
      if (cardFrame) return;
      cardFrame = requestAnimationFrame(() => {
        cardFrame = 0;
        measureStreamCards([...changedCards]);
        changedCards.clear();
      });
    });
    for (const card of cardNodes.values()) cardObserver.observe(card);
    let viewportFrame = 0;
    function measureViewport() {
      const rem = parseFloat(
        getComputedStyle(document.documentElement).fontSize,
      );
      const estimate = rem * (window.innerWidth <= 800 ? 4.625 : 2.875);
      const inset = parseFloat(getComputedStyle(node).paddingTop);
      const height = node.clientHeight;
      const old = viewportMetrics;
      if (height !== old.height || inset !== old.inset)
        viewportMetrics = { height, inset };
      if (estimate !== rowEstimate) {
        // Preserve the logical top row when zoom or a responsive breakpoint changes the estimate.
        const layout = streamLayout;
        const before = layout?.indexAt(Math.max(0, node.scrollTop - old.inset));
        const remainder =
          layout && before !== undefined
            ? node.scrollTop - layout.offset(before)
            : 0;
        rowEstimate = estimate;
        if (before !== undefined && streamLayout)
          setStreamTop(node, streamLayout.offset(before) + remainder);
      }
      recordStreamScroll(node);
    }
    const viewportObserver = new ResizeObserver(() => {
      if (viewportFrame) return;
      viewportFrame = requestAnimationFrame(() => {
        viewportFrame = 0;
        measureViewport();
      });
    });
    viewportObserver.observe(node);
    return {
      destroy() {
        cancelAnimationFrame(cardFrame);
        cancelAnimationFrame(viewportFrame);
        viewportObserver.disconnect();
        cardObserver?.disconnect();
        cardObserver = undefined;
      },
    };
  }
  function observeCard(node: HTMLElement, id: string) {
    cardNodes.set(id, node);
    cardIds.set(node, id);
    cardObserver?.observe(node);
    if (deferredExpansions.has(id) && !editorReadOnly)
      void tick().then(() => {
        if (cardNodes.get(id) === node) applyDeferredExpansion(id);
      });
    return () => {
      cardObserver?.unobserve(node);
      cardIds.delete(node);
      if (cardNodes.get(id) === node) cardNodes.delete(id);
    };
  }
  function applyDeferredExpansion(id: string) {
    if (disposed || editorReadOnly) return;
    const card = noteBodies.get(id);
    if (card && deferredExpansions.delete(id)) card.toggleExpanded();
  }
  function measureStreamCards(nodes: readonly Element[]) {
    const layout = streamLayout;
    const viewport = stream;
    if (!layout || !viewport) return;
    const top = viewport.scrollTop;
    const anchor = layout.indexAt(Math.max(0, top - viewportMetrics.inset));
    let changed = false;
    let correction = 0;
    for (const node of nodes) {
      const id = cardIds.get(node);
      const index = id === undefined ? undefined : layout.indices.get(id);
      if (index === undefined || id === undefined) continue;
      const rect = node.getBoundingClientRect();
      if (rect.height === 0) continue;
      const height =
        rect.height + parseFloat(getComputedStyle(node).marginBottom);
      const delta = layout.measure(index, height);
      if (delta === 0) continue;
      changed = true;
      measuredHeights.delete(id);
      measuredHeights.set(id, height);
      // Keep estimates for recently visited cards across snapshot changes.
      if (measuredHeights.size > 2048)
        measuredHeights.delete(measuredHeights.keys().next().value!);
      if (index < anchor) correction += delta;
    }
    if (changed) measuredRevision++;
    if (correction && !viewportAtEnd) setStreamTop(viewport, top + correction);
  }
  function recordStreamScroll(viewport: HTMLElement, explicit = false) {
    const top = viewport.scrollTop;
    const limit = viewport.scrollHeight - viewport.clientHeight;
    // A delayed scroll event can arrive after the last page replaces
    // estimated rows. Growth alone is not a user scroll away from the end.
    const grewAtEnd =
      !explicit &&
      viewportAtEnd &&
      top >= viewportTop &&
      !!savedSnapshot.window;
    // Likewise, a shrinking scroll range may clamp scrollTop while an
    // earlier keyboard selection is being revealed. Only a downward scroll
    // or a deliberate jump to the end should start following the tail.
    const follow =
      !savedSnapshot.window || explicit || viewportAtEnd || top > viewportTop;
    viewportTop = top;
    viewportAtEnd = limit > 1 && ((follow && top >= limit - 1) || grewAtEnd);
  }
  async function retryVisiblePage(button: HTMLButtonElement) {
    const viewport = stream;
    const pinned = viewportAtEnd;
    const intent = interaction;
    // Keep this button mounted and focused until the read succeeds. Another
    // failure creates a new request identity and requires a fresh retry.
    const attempted = viewState.windowError;
    const previous = hydration;
    retryDemand = attempted;
    await tick();
    const task = hydration;
    if (task === previous && attempted === viewState.windowError) {
      // Scrolling back to already-loaded notes may have resolved the demand.
      if (
        !streamSlots.some((slot) => 'entry' in slot && 'unloaded' in slot.entry)
      )
        controller.retryVisibleRows();
    } else if (!(await task)) return;
    await tick();
    if (
      disposed ||
      !viewport ||
      stream !== viewport ||
      intent !== interaction ||
      task !== hydration ||
      viewState.windowError
    )
      return;
    if (pinned) setStreamTop(viewport, viewport.scrollHeight);
    if (
      document.activeElement === button ||
      document.activeElement === document.body
    )
      viewport.focus({ preventScroll: true });
  }
  function setStreamTop(viewport: HTMLElement, top: number) {
    viewport.scrollTop = top;
    recordStreamScroll(viewport, true);
  }
  function resetStreamScroll() {
    revealRevision++;
    revealTarget = '';
    if (stream) setStreamTop(stream, 0);
  }
  async function revealStreamEntry(id: string) {
    const viewport = stream;
    if (!viewport || !id) return;
    const token = ++revealRevision;
    const layout = streamLayout;
    const index = layout?.indices.get(id);
    const card = cardNodes.get(id);
    let positioned = false;
    revealTarget = index === undefined ? '' : id;
    if (layout && index !== undefined) {
      const rect = card?.getBoundingClientRect();
      const visible = viewport.getBoundingClientRect();
      const margin = viewport.clientHeight / 3;
      if (
        !rect ||
        rect.bottom < visible.top - margin ||
        rect.top > visible.bottom + margin
      ) {
        positioned = true;
        // Mount the exact target at its estimated offset, then use its actual height.
        setStreamTop(
          viewport,
          layout.offset(index) - viewport.clientHeight / 3,
        );
      }
    }
    if (!card || positioned) await tick();
    // Scrolling to the estimated position can replace the original page
    // request. Follow its successor until the target is mounted or the
    // navigation changes. A failed page must not start a busy retry loop.
    let waited: Promise<boolean> | undefined;
    while (
      savedSnapshot.window &&
      !cardNodes.has(id) &&
      hydration &&
      waited !== hydration &&
      !disposed &&
      stream === viewport &&
      token === revealRevision
    ) {
      waited = hydration;
      await waited;
      await tick();
    }
    if (disposed || stream !== viewport || token !== revealRevision) return;
    const target = cardNodes.get(id);
    if (target) {
      if (
        savedSnapshot.window &&
        positioned &&
        streamLayout?.entries.at(-1)?.id === id
      ) {
        setStreamTop(viewport, viewport.scrollHeight);
      } else {
        revealNote(viewport, target);
        recordStreamScroll(viewport);
      }
    }
    if (revealTarget === id) revealTarget = '';
    return target;
  }
  function endpointCard(node: Node | null) {
    const element = node instanceof Element ? node : node?.parentElement;
    return element?.closest<HTMLElement>('[data-entry-id]')?.dataset.entryId;
  }
  function tabbableStreamTargets(root: HTMLElement) {
    return Array.from(
      root.querySelectorAll<HTMLElement>(
        'button, a[href], input, select, textarea, summary, [tabindex], [contenteditable="true"]',
      ),
    ).filter(
      (node) =>
        (node.tabIndex >= 0 ||
          (node.isContentEditable && !node.hasAttribute('tabindex'))) &&
        !node.matches(':disabled') &&
        !node.closest('[inert]') &&
        getComputedStyle(node).visibility !== 'hidden' &&
        node.getClientRects().length > 0,
    );
  }
  async function visitGap(index: number, backward = false) {
    const id = streamLayout?.entries[index]?.id;
    if (!id) return;
    const focus = document.activeElement;
    const target = await revealStreamEntry(id);
    if (
      !target ||
      (document.activeElement !== focus &&
        document.activeElement !== document.body)
    )
      return;
    tabbableStreamTargets(target)
      .at(backward ? -1 : 0)
      ?.focus({ preventScroll: true });
  }
  function focusGap(
    button: HTMLButtonElement,
    from: EventTarget | null,
    start: number,
    end: number,
  ) {
    if (!(from instanceof Node) || !from.isConnected) return;
    // Native Tab can enter from outside the stream, including the composer.
    const backward = !!(
      button.compareDocumentPosition(from) & Node.DOCUMENT_POSITION_FOLLOWING
    );
    void visitGap(backward ? end - 1 : start, backward);
  }
  function streamTab(event: KeyboardEvent) {
    if (
      event.key !== 'Tab' ||
      event.isComposing ||
      event.defaultPrevented ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      !stream ||
      !streamLayout
    )
      return;
    const stops = tabbableStreamTargets(stream);
    const current = stops.indexOf(event.target as HTMLElement);
    if (current < 0 && (event.shiftKey || event.target !== stream)) return;
    const next = stops[current + (event.shiftKey ? -1 : 1)];
    if (next?.dataset.gapStart === undefined) return;
    event.preventDefault();
    void visitGap(
      Number(event.shiftKey ? next.dataset.gapEnd : next.dataset.gapStart),
      event.shiftKey,
    );
  }
  $effect(() => {
    void metadataView;
    untrack(() => {
      if (mouseSelection.ids.length > 1) setSelected(selected);
    });
  });
  $effect(() => {
    // A pending refresh after a save is not an empty result set.
    if (viewState.searchPending) return;
    const valid = shownEntries.map((entry) => entry.id);
    untrack(() => {
      const next = reconcileMouseSelection(mouseSelection, valid);
      if (JSON.stringify(next) !== JSON.stringify(mouseSelection))
        selectItems(next);
    });
  });
  let windowClosePending = $state(false);
  let billingOpen = $state(false);
  let storageOpen = $state(false);
  const catalogBuild =
    import.meta.env.MODE === 'mac-sync' ||
    import.meta.env.MODE === 'public-web-sync' ||
    import.meta.env.MODE === 'public-web-catalog' ||
    import.meta.env.MODE === 'native-catalog';
  const localCatalog = $derived(catalogBuild && !auth);
  // The ordinary V8 editor cannot yet honor a 36 MB plan. Show actual
  // measurements there and exercise the proposed terms only in test builds.
  const showAllowance =
    catalogBuild ||
    import.meta.env.DEV ||
    import.meta.env.MODE === 'public-web-staging' ||
    import.meta.env.MODE === 'native-sync-probe';
  const showStorage = $derived(
    localCatalog || (!!auth && authState.configured),
  );
  let measured = $state.raw<{
    snapshot: typeof savedSnapshot;
    usage?: SavedUsage;
    withTrash: boolean;
  }>();
  $effect(() => {
    if (
      !showStorage ||
      !viewState.loaded ||
      (!storageOpen && (localCatalog || !authState.authenticated))
    )
      return;
    const snapshot = savedSnapshot;
    const withTrash = storageOpen;
    let active = true;
    void readSavedUsage(snapshot, withTrash).then((usage) => {
      if (active) measured = { snapshot, usage, withTrash };
    });
    return () => {
      active = false;
    };
  });
  // A pending measurement must never authorize checkout for a different snapshot.
  const usage = $derived(
    measured?.snapshot === savedSnapshot ? measured.usage : undefined,
  );
  const storageSignedIn = $derived(
    authState.authenticated && authState.phase === 'signed-in',
  );
  const confirmedBytes = $derived.by(() => {
    const sample = syncState.confirmedStorage;
    if (savedSnapshot.window && savedSnapshot.window.epoch !== sample?.epoch)
      return null;
    return sample?.bytes ?? null;
  });
  // Keep the warning until the smaller library has actually been confirmed.
  let overLimit = $state.raw<{
    scope?: object;
    prior?: SyncState['confirmedStorage'];
  }>();
  $effect(() => {
    if (
      !storageSignedIn ||
      (overLimit && overLimit.scope !== syncState.scope)
    ) {
      overLimit = undefined;
    }
    if (!storageSignedIn || !usage) return;
    if (usage.localBytes > STORAGE_LIMIT) {
      // Capture the prior receipt once. The new confirmation may arrive
      // before the controller publishes its smaller snapshot.
      if (!overLimit)
        overLimit = {
          scope: syncState.scope,
          prior: syncState.confirmedStorage,
        };
    } else if (
      overLimit &&
      syncState.confirmedStorage !== overLimit.prior &&
      syncState.state === 'up-to-date' &&
      !syncState.pending &&
      confirmedBytes === usage.localBytes
    ) {
      overLimit = undefined;
    }
  });
  const storage = $derived(
    storageDisplay(
      usage,
      storageSignedIn,
      confirmedBytes,
      !!overLimit && overLimit.scope === syncState.scope,
      syncState.pending,
    ),
  );
  const stagedSetup = $derived(
    (!!billing || catalogBuild) && authState.phase === 'syncing',
  );
  let diagnosticsOpen = $state(false);
  let backupRestoreOpen = $state(false);
  let otherWorkspaceModal = $derived(
    diagnosticsOpen ||
      storageOpen ||
      !!overflow ||
      !!viewState.preview ||
      !!groupPicker ||
      closeFailed ||
      !!moveSession ||
      authState.open ||
      billingOpen ||
      authState.phase === 'signing-out' ||
      recoveryModal,
  );
  let workspaceModal = $derived(otherWorkspaceModal || backupRestoreOpen);
  let modal = $derived(desktopUpdateOpen || workspaceModal);
  let backupActionsBlocked = $derived(
    webSuspended ||
      (viewState.operation !== null && viewState.operation !== 'save') ||
      desktopUpdateOpen ||
      otherWorkspaceModal,
  );
  let operationBlocked = $derived(backupActionsBlocked || backupRestoreOpen);
  $effect(() => {
    onDesktopUpdateWorkspace?.({
      ready: viewState.loaded,
      blocked: operationBlocked || windowClosePending,
      beforeInstall: checkpointForDesktopUpdate,
      focusStream: () => stream?.focus({ preventScroll: true }),
    });
  });
  let blocked = $derived(operationBlocked || keyboardOrder !== null);
  let undoAvailable = $derived(
    viewState.historyRetryDirection !== 'redo' &&
      (!!viewState.undoAction ||
        (keyboardOrder !== null && !viewState.keyboardReorderError)),
  );
  let redoAvailable = $derived(
    viewState.historyRetryDirection !== 'undo' &&
      !!viewState.redoAction &&
      keyboardOrder === null,
  );
  let selectionBlocked = $derived(
    operationBlocked ||
      (keyboardOrder !== null &&
        !viewState.query.trim() &&
        !viewState.keyboardReorderError),
  );
  let navigationBlocked = $derived(
    webSuspended ||
      modal ||
      (viewState.operation !== null &&
        !['save', 'navigate', 'promote'].includes(viewState.operation)),
  );
  let editorReadOnly = $derived(
    !!viewState.catalogRecovery ||
      webSuspended ||
      modal ||
      (viewState.operation !== null && viewState.operation !== 'save'),
  );
  $effect(() => {
    if (editorReadOnly || !deferredExpansions.size) return;
    // A card mounted behind a modal can apply the earlier V after it is writable.
    void tick().then(() => {
      for (const id of cardNodes.keys()) applyDeferredExpansion(id);
    });
  });
  let selectedNote = $derived(
    viewState.searchPending && !shownOrdinals.has(selected)
      ? undefined
      : itemsById.get(selected),
  );
  let showCommandHints = $derived(
    commandHeld && viewState.loaded && !operationBlocked && !palette,
  );
  let streamCommandHint = $derived.by(() => {
    const hints = keyboardOrder
      ? []
      : [
          browserBackup
            ? 'Space Write a note'
            : `${commandPrefix}N Write a note`,
        ];
    const selectedVisible = shownOrdinals.has(selected);
    const typing = isTyping(hintFocus);
    // Handles have their own Command-arrow binding; other controls use the
    // existing window command's typing guard, including for Delete.
    const handleId =
      hintFocus instanceof Element && hintFocus.closest('.drag-handle')
        ? hintFocus.closest('[data-entry-id]')?.getAttribute('data-entry-id')
        : null;
    if (
      !hintTextSelected &&
      !viewState.query.trim() &&
      !viewState.keyboardReorderError
    ) {
      const id = handleId ?? (!typing && selectedVisible ? selected : null);
      const before = siblingEntries.map((item) => item.id);
      const ids = id
        ? selectedIds.has(id)
          ? before.filter((entry) => selectedIds.has(entry))
          : [id]
        : [];
      const up = reorderSelected(before, ids, -1).some(
        (entry, index) => entry !== before[index],
      );
      const down = reorderSelected(before, ids, 1).some(
        (entry, index) => entry !== before[index],
      );
      if (
        (up || down) &&
        (!keyboardOrder || (id && viewState.keyboardReorderIds?.includes(id)))
      )
        hints.push(
          `${commandPrefix}${up && down ? '↑/↓' : up ? '↑' : '↓'} Reorder`,
        );
    }
    if (!keyboardOrder && selectedVisible && !typing && !hintTextSelected)
      hints.push(
        viewState.location.scope === 'trash'
          ? `${commandPrefix}⌫ Permanently delete`
          : `${commandPrefix}⌫ Delete`,
      );
    return hints.join(' · ');
  });
  function updateHintContext() {
    // DOM removal/reordering can emit blur during a Svelte render. Observe
    // the settled focus outside that render, without retaining stale targets.
    queueMicrotask(() => {
      if (disposed) return;
      hintFocus = document.activeElement;
      const range = window.getSelection();
      hintTextSelected = !!range?.toString();
      const first =
        range && !range.isCollapsed
          ? endpointCard(range.anchorNode)
          : undefined;
      const last = first && range ? endpointCard(range.focusNode) : undefined;
      if (first && last) {
        if (textSelection?.first !== first || textSelection.last !== last)
          textSelection = { first, last };
      } else if (textSelection) textSelection = null;
    });
  }
  function scrollSelection() {
    void revealStreamEntry(selected);
  }
  function revealNote(viewport: HTMLElement, card: HTMLElement) {
    const rect = card.getBoundingClientRect();
    const style = getComputedStyle(viewport);
    const top = viewport.getBoundingClientRect().top + viewport.clientTop;
    const above = rect.top - top - (parseFloat(style.scrollPaddingTop) || 0);
    const below =
      rect.bottom -
      top -
      viewport.clientHeight +
      (parseFloat(style.scrollPaddingBottom) || 0);
    if (above >= 0 && below > 0) viewport.scrollTop += Math.min(above, below);
    else if (above < 0 && below <= 0)
      viewport.scrollTop += Math.max(above, below);
  }
  async function openTree(
    id: string | null,
    preferred?: string,
    scope: Location['scope'] = 'live',
    exact = false,
    traversing = false,
  ) {
    if (navigationBlocked) return false;
    if (!traversing) navigation.cancel();
    const request = ++interaction,
      focus = observeSubmissionFocus();
    selection.remember(viewState.location, selected);
    const hint = savedSnapshot.window
      ? (preferred ?? selection.remembered({ scope, itemId: id }))
      : undefined;
    try {
      if (
        await (id === null || exact
          ? controller.openLocation({ scope, itemId: id }, hint)
          : controller.enterItem(id, hint))
      ) {
        if (request !== interaction) return false;
        // A successful visit to an equal-valued root has no location-change patch.
        if (traversing && navigation.acknowledge(controller.state.location))
          historyRevision++;
        setSelected(
          selection.open(
            controller.state.location,
            siblingOrder(controller.state.snapshot, controller.state.location),
            preferred,
          ),
        );
        await tick();
        scrollSelection();
        if (focus.mayRestore()) {
          if (selected && failedCapture?.draft.key !== captureKey)
            stream?.focus();
          else composer?.focus();
        }
        return true;
      }
      return false;
    } finally {
      focus.stop();
    }
  }
  async function openMoveDestination(move: MoveConfirmation) {
    if (openingMove || moveToast !== move) return;
    const { itemId, scope } = move.destination;
    openingMove = true;
    try {
      if (
        (await openTree(itemId, move.firstId, scope, true)) &&
        moveToast === move
      )
        moveToast = null;
    } finally {
      openingMove = false;
    }
  }
  async function revealSelectedResult(id: string, fromGroup = false) {
    if (
      navigationBlocked ||
      (!fromGroup &&
        (!viewState.query.trim() ||
          !visibleNotes.some((item) => item.id === id)))
    )
      return;
    navigation.cancel();
    const request = ++interaction,
      epoch = workspaceEpoch,
      focus = observeSubmissionFocus();
    try {
      const retryBefore = controller.commandRetryIdentity;
      const revealed = await controller.revealSearchResult(id);
      if (epoch !== workspaceEpoch) return;
      if (revealed) await finishSearchReveal(id, request, focus.mayRestore);
      else {
        const identity = controller.commandRetryIdentity;
        if (identity && identity !== retryBefore)
          searchRevealRetry = { identity, id };
      }
    } finally {
      focus.stop();
    }
  }
  async function finishSearchReveal(
    id: string,
    request: number,
    mayFocus: () => boolean,
  ) {
    const { query, snapshot, location } = controller.state;
    if (
      request !== interaction ||
      query ||
      !directEntries(snapshot, location).some((item) => item.id === id)
    )
      return;
    setSelected(id);
    selection.remember(location, id);
    await tick();
    if (request !== interaction) return;
    if (mayFocus()) stream?.focus({ preventScroll: true });
    if (!savedSnapshot.window || !stream) return scrollSelection();
    const viewport = stream;
    const visit = revealStreamEntry(id);
    const token = revealRevision;
    const current = () =>
      !disposed &&
      request === interaction &&
      token === revealRevision &&
      selected === id &&
      viewport === stream;
    await visit;
    // The destination can already be retained while surrounding rows
    // are still estimates. Use the mounted card after that page settles.
    let previous: Promise<boolean> | undefined;
    for (let page = 0; page < 4 && current(); page++) {
      await tick();
      if (!hydration || hydration === previous) break;
      previous = hydration;
      await previous;
    }
    if (!current()) return;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!current()) return;
        const latest = cardNodes.get(id);
        if (latest) {
          revealNote(viewport, latest);
          recordStreamScroll(viewport);
        }
      }),
    );
  }
  async function writeNote() {
    if (blocked || creating) return;
    const target = shownEntries.find((entry) => entry.id === selected);
    if (!target) return compose();
    navigation.cancel();
    creating = true;
    const request = ++interaction,
      focus = observeSubmissionFocus();
    selection.remember(viewState.location, selected);
    try {
      if (await controller.enterItem(target.id)) {
        if (request !== interaction) return;
        setSelected('');
        await tick();
        if (focus.mayRestore()) composer?.focus();
      } else retainCaptureRetry(request);
    } finally {
      creating = false;
      focus.stop();
    }
  }
  function focusChoice(node: HTMLButtonElement) {
    node.focus();
  }
  onMount(() => {
    // Native composition can outlive the last CodeMirror change event.
    // Postpone an incoming generation until the final input has settled.
    let compositionEnd: ReturnType<typeof setTimeout> | undefined;
    let composingTarget: Node | null = null;
    const settled = (event: Event) => {
      if (
        !composingTarget ||
        !(event.target instanceof Node) ||
        !event.target.contains(composingTarget)
      )
        return;
      composingTarget = null;
      clearTimeout(compositionEnd);
      compositionEnd = setTimeout(
        () => controller.setCatalogComposition(false),
        0,
      );
    };
    const started = (event: Event) => {
      if (!(event.target instanceof Node)) return;
      composingTarget = event.target;
      clearTimeout(compositionEnd);
      controller.setCatalogComposition(true);
    };
    if (catalogBuild) {
      window.addEventListener('compositionstart', started, true);
      window.addEventListener('compositionend', settled, true);
      window.addEventListener('scratchtree-composition-settled', settled, true);
      window.addEventListener('focusout', settled, true);
    }
    let startupSyncTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribeAuth = auth?.subscribe((next) => {
      const closed = dialogWasOpen && !next.open;
      if (authState.phase === 'signing-out' && next.phase !== 'signing-out') {
        signOutError = next.authenticated ? next.error : null;
        void tick().then(() => {
          if (
            !blocked &&
            (document.activeElement === document.body ||
              document.activeElement === authTrigger)
          ) {
            if (signOutError) signOutRetry?.focus();
            else authTrigger?.focus();
          }
        });
      } else if (next.phase === 'signing-out') signOutError = null;
      dialogWasOpen = next.open;
      authState = next;
      if (closed) void tick().then(() => authTrigger?.focus());
    });
    const unsubscribeSync = sync?.subscribe((next) => {
      health.syncResult(next);
      syncState = next;
      if (next.state !== 'syncing') {
        clearTimeout(startupSyncTimer);
        startupSync = undefined;
      }
    });
    if (showStartupSync && syncState.state === 'syncing')
      startupSync = 'waiting';
    const detachMouseHistory = attachMouseHistory(window, traverseHistory);
    reorderMotion = createReorderMotion(() => stream);
    sessionActivity = observeActivity(health.diagnostics());
    let previous = controller.state;
    navigation.reset(previous.location);
    const unsubscribe = controller.subscribe((next) => {
      const replaced = next.cacheGeneration !== previous.cacheGeneration;
      if (next.moveConfirmation !== previous.moveConfirmation)
        moveToast = next.moveConfirmation;
      if (replaced) {
        groupPicker = null;
        groupMenu = null;
        editorStates = new Map();
        editHeights = {};
        expandedNotes = {};
        previews.clear();
        measuredHeights.clear();
        previousStreamLayout = null;
        deferredExpansions.clear();
        resetStreamScroll();
        selectedEditingContext = null;
        paletteRetry = null;
        undoRetry = null;
        captureRetry = null;
        searchRevealRetry = null;
        palette = null;
        moveSession = null;
        selection.clear();
        setSelected('');
        clearDrag();
        moveSearch.clear();
        workspaceEpoch++;
        navigation.reset(next.location);
      }
      const locationChanged =
        next.location.scope !== previous.location.scope ||
        next.location.itemId !== previous.location.itemId;
      // Keyboard taps capture their own projected motion. Drag and M still
      // animate the acknowledged order before Svelte moves the keyed cards.
      if (
        locationChanged ||
        next.query !== previous.query ||
        next.activeKey !== previous.activeKey ||
        next.buffers !== previous.buffers
      )
        reorderMotion?.cancel();
      if (
        previous.keyboardOrder &&
        !next.keyboardOrder &&
        next.keyboardReorderError
      )
        reorderMotion?.cancel();
      if (
        next.snapshot !== previous.snapshot &&
        next.keyboardOrder === null &&
        previous.keyboardOrder === null
      ) {
        const before = directEntries(previous.snapshot, previous.location);
        const after = directEntries(next.snapshot, next.location);
        const old = new Map(before.map((item) => [item.id, item]));
        const siblingReorder =
          (next.operation === 'reorder' || next.operation === 'move') &&
          !next.query.trim() &&
          !locationChanged &&
          before.length === after.length &&
          after.every((item) => {
            const prior = old.get(item.id);
            return (
              prior &&
              prior.markdown === item.markdown &&
              prior.kind === item.kind &&
              prior.parentId === item.parentId &&
              prior.done === item.done &&
              prior.color === item.color &&
              prior.deletedAt === item.deletedAt
            );
          });
        if (siblingReorder)
          reorderMotion?.reorder(after.map((item) => item.id));
        else reorderMotion?.cancel();
      }
      // Subscribe sees each patch synchronously; Svelte effects can coalesce the
      // operation/location/finally patches and lose the structural cause.
      if (
        !replaced &&
        locationChanged &&
        next.operation !== 'navigation-reconcile'
      ) {
        const structural =
          next.operation === 'delete' ||
          next.operation === 'purge' ||
          next.operation === 'move' ||
          next.operation === 'restore-item' ||
          (next.location.itemId !== null &&
            next.location.itemId === previous.location.itemId &&
            next.location.scope !== previous.location.scope);
        if (structural) navigation.reconcile(next.location);
        else if (!navigation.acknowledge(next.location))
          navigation.visit(next.location);
      }
      if (
        next.purgedItemIds !== previous.purgedItemIds &&
        next.purgedItemIds.length
      ) {
        previews.clear();
        const removed = new Set(next.purgedItemIds);
        for (const id of removed) {
          editorStates.delete(id);
          editorStates.delete(`compose:${id}`);
          measuredHeights.delete(id);
          deferredExpansions.delete(id);
        }
        editHeights = Object.fromEntries(
          Object.entries(editHeights).filter(([id]) => !removed.has(id)),
        );
        expandedNotes = Object.fromEntries(
          Object.entries(expandedNotes).filter(([id]) => !removed.has(id)),
        );
        if (selectedEditingContext && removed.has(selectedEditingContext.id))
          selectedEditingContext = null;
      }
      // Reassigning an unchanged raw snapshot would create a new Svelte proxy
      // and invalidate every tree and breadcrumb on each search keystroke.
      savedSnapshot = next.snapshot;
      displayedRetry = next.mutationRetry
        ? controller.mutationRetryIdentity
        : null;
      for (const key of Object.keys(next) as (keyof ViewState)[]) {
        if (key !== 'snapshot' && next[key] !== previous[key])
          Reflect.set(viewState, key, next[key]);
      }
      if (previous.refreshingMatches && next.searchResults)
        preserveSearchCardFocus(next.searchResults, next.activeKey);
      if (locationChanged || next.query.trim() !== previous.query.trim())
        resetStreamScroll();
      previous = next;
      historyRevision++;
    });
    linuxDesktop = isLinuxDesktop();
    nativeChrome = isTauri() && !linuxDesktop;
    closeAdapter = windowAdapter ?? createNativeCloseAdapter(linuxDesktop);
    void controller.start().then(() => {
      if (disposed) return;
      if (startupSync === 'waiting')
        startupSyncTimer = setTimeout(() => (startupSync = 'checking'), 750);
      if (repository.cleanupFailed) health.incident('cleanup');
      onready?.(controller);
    });
    // CSS can drop activeElement to body before the breakpoint event arrives.
    // Remember only the current focus, and let any newer real target take precedence.
    panelMedia = window.matchMedia('(max-width: 1050px)');
    let narrow = panelMedia.matches;
    keepFormatting = readPastePreference();
    const panelPrefs = readPanelPreferences();
    detailsOpen = panelPrefs.detailsOpen ?? !narrow;
    groupsOpen = panelPrefs.groupsOpen ?? false;
    helpOpen = panelPrefs.helpOpen ?? false;
    keepLeftmostPanel(null);
    collapsedGroups = new Set(panelPrefs.collapsed ?? []);
    let focused: HTMLElement | null = null;
    function rememberFocus(event: FocusEvent) {
      if (
        closeFailed &&
        event.target instanceof HTMLElement &&
        event.target !== document.body &&
        !event.target.closest('[data-close-recovery]')
      )
        closeReturnFocus = event.target;
      if (
        event.target instanceof HTMLElement &&
        (event.target !== document.body || panelMedia.matches === narrow)
      )
        focused = event.target;
    }
    function forgetFocus(event: FocusEvent) {
      if (event.target !== focused) return;
      if (event.relatedTarget instanceof HTMLElement)
        focused = event.relatedTarget;
      else if (
        panelMedia.matches === narrow &&
        focused?.getClientRects().length
      )
        focused = null;
    }
    function respondToPanelWidth() {
      const active = document.activeElement;
      const target =
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement
          ? active
          : focused;
      keepLeftmostPanel(target);
      narrow = panelMedia.matches;
    }
    // Capture only global navigation keys before CodeMirror's comment keymap.
    window.addEventListener('keydown', globalCommands, true);
    window.addEventListener('keyup', releaseKeys);
    window.addEventListener('blur', clearHeldKeys);
    window.addEventListener('dragend', clearDrag);
    window.addEventListener('dragover', defaultOwnedDragOver, true);
    window.addEventListener('dragover', finishOwnedDragOver);
    window.addEventListener('drop', rejectFileDrop, true);
    window.addEventListener('drop', rejectGroupDrop, true);
    window.addEventListener('drop', cancelUnhandledDrop);
    document.addEventListener('visibilitychange', clearHeldKeys);
    updateHintContext();
    document.addEventListener('focusin', updateHintContext);
    document.addEventListener('focusout', updateHintContext);
    document.addEventListener('selectionchange', updateHintContext);
    document.addEventListener('focusin', rememberFocus);
    document.addEventListener('focusout', forgetFocus);
    panelMedia.addEventListener('change', respondToPanelWidth);
    let detach = () => {};
    if (windowAdapter || isTauri())
      detach = attachCloseGuard(
        {
          onCloseRequested: (handler) =>
            closeAdapter.onCloseRequested(async (event) => {
              if (desktopUpdateOpen || windowClosePending) {
                event.preventDefault();
                return;
              }
              windowClosePending = true;
              try {
                await handler(event);
              } finally {
                windowClosePending = false;
              }
            }),
          finishClose,
        },
        () => controller.flush(),
        showCloseFailure,
      );
    return () => {
      disposed = true;
      window.removeEventListener('compositionstart', started, true);
      window.removeEventListener('compositionend', settled, true);
      window.removeEventListener(
        'scratchtree-composition-settled',
        settled,
        true,
      );
      window.removeEventListener('focusout', settled, true);
      clearTimeout(compositionEnd);
      clearTimeout(startupSyncTimer);
      detachMouseHistory();
      reorderMotion?.destroy();
      clearHeldKeys();
      clearDrag();
      window.removeEventListener('dragend', clearDrag);
      window.removeEventListener('dragover', defaultOwnedDragOver, true);
      window.removeEventListener('dragover', finishOwnedDragOver);
      window.removeEventListener('drop', rejectFileDrop, true);
      window.removeEventListener('drop', rejectGroupDrop, true);
      window.removeEventListener('drop', cancelUnhandledDrop);
      window.removeEventListener('keydown', globalCommands, true);
      window.removeEventListener('keyup', releaseKeys);
      window.removeEventListener('blur', clearHeldKeys);
      document.removeEventListener('visibilitychange', clearHeldKeys);
      for (const cleanup of focusRequestCleanups) cleanup();
      document.removeEventListener('focusin', updateHintContext);
      document.removeEventListener('focusout', updateHintContext);
      document.removeEventListener('selectionchange', updateHintContext);
      document.removeEventListener('focusin', rememberFocus);
      document.removeEventListener('focusout', forgetFocus);
      panelMedia.removeEventListener('change', respondToPanelWidth);
      detach();
      unsubscribeAuth?.();
      unsubscribeSync?.();
      unsubscribe();
      moveSearch.clear();
      sessionActivity?.destroy();
      health.resetSyncTiming();
      controller.dispose();
    };
  });
  async function compose() {
    if (blocked) return;
    const request = ++interaction,
      focus = observeSubmissionFocus();
    try {
      if (await controller.newNote()) {
        await tick();
        if (request === interaction && focus.mayRestore()) composer?.focus();
      } else retainCaptureRetry(request);
    } finally {
      focus.stop();
    }
  }
  async function edit(id: string, end = false) {
    if (blocked) return;
    const request = ++interaction,
      focus = observeSubmissionFocus();
    const body = stream?.querySelector(`[data-note-id="${id}"] .note-body`);
    if (body)
      editHeights = {
        ...editHeights,
        [id]: body.getBoundingClientRect().height,
      };
    try {
      if (savedSnapshot.window && !itemsById.has(id)) {
        await revealStreamEntry(id);
        if (request !== interaction || !itemsById.has(id)) return;
      }
      if (await controller.selectNote(id)) {
        if (request !== interaction) return;
        setSelected(id);
        await tick();
        if (focus.mayRestore()) {
          focusInline({ end });
          if (savedSnapshot.window && end) {
            // Entering edit can change the card height. Reveal the actual
            // editor after the virtual rows above it have been measured.
            const viewport = stream;
            if (!viewport) return;
            const revealEditor = () => {
              if (
                disposed ||
                request !== interaction ||
                stream !== viewport ||
                controller.state.activeKey !== id
              )
                return;
              const target = cardNodes.get(id);
              if (!target || !target.contains(document.activeElement)) return;
              const rect = target.getBoundingClientRect();
              const visible = viewport.getBoundingClientRect();
              if (rect.bottom <= visible.top || rect.top >= visible.bottom) {
                revealNote(viewport, target);
                recordStreamScroll(viewport);
              }
            };
            revealEditor();
            // CodeMirror measures the caret and adjacent cards can finish
            // collapsing on the next frame. Keep the keyboard target visible.
            requestAnimationFrame(() => {
              revealEditor();
              requestAnimationFrame(revealEditor);
            });
          }
        }
      }
    } finally {
      focus.stop();
    }
  }
  // Blur owns no focus continuation: the newly clicked control/card owns it.
  function leaveEdit(key: string) {
    if (searchReorderFocus?.id === key) {
      searchReorderFocus.blurred = true;
      return;
    }
    void controller.finishEdit(key, 'blur');
  }
  function preserveSearchCardFocus(
    results: NonNullable<ViewState['searchResults']>,
    activeKey: string,
  ) {
    const target = document.activeElement;
    if (!(target instanceof HTMLElement) || !stream?.contains(target)) return;
    const id = target.closest<HTMLElement>('[data-entry-id]')?.dataset.entryId;
    if (
      !id ||
      (id !== activeKey && !results.matches.some(({ item }) => item.id === id))
    )
      return;
    // Reordering a keyed DOM node can blur its control or editor even though
    // the element survives. Wait for that layout before treating it as a departure.
    const captured = { id, blurred: false };
    const request = interaction;
    const focus = observeSubmissionFocus();
    searchReorderFocus = captured;
    void tick().then(() => {
      focus.stop();
      if (searchReorderFocus !== captured) return;
      searchReorderFocus = null;
      const active = document.activeElement;
      if (
        focus.mayRestore() &&
        interaction === request &&
        controller.state.searchResults === results &&
        !modal &&
        !webSuspended &&
        target.isConnected &&
        (active === document.body || active === document.documentElement)
      )
        target.focus({ preventScroll: true });
      if (captured.blurred && document.activeElement !== target && !disposed)
        leaveEdit(id);
    });
  }
  function observeSubmissionFocus() {
    const original = document.activeElement;
    let moved = false;
    function observe(event: FocusEvent) {
      // Disabled submit buttons and removed inline editors can fall back to body.
      // A newer focus on an actual target, including Search, owns the continuation.
      if (
        event.target instanceof Element &&
        event.target !== original &&
        event.target !== document.body &&
        event.target !== document.documentElement
      )
        moved = true;
    }
    function stop() {
      document.removeEventListener('focusin', observe);
      focusRequestCleanups.delete(stop);
    }
    document.addEventListener('focusin', observe);
    focusRequestCleanups.add(stop);
    return { mayRestore: () => !moved && !disposed, stop };
  }
  async function submit(key: string) {
    const compose = composeOwner(key);
    if (blocked) return;
    if (compose) composer?.focus();
    const request = interaction;
    const epoch = workspaceEpoch;
    const focus = observeSubmissionFocus();
    try {
      const { capture, saved } = controller.submit(key);
      if (capture) composer?.startDraft();
      let preview:
        | {
            viewport: HTMLElement;
            scrollTop: number | null;
          }
        | undefined;
      if (capture && stream && !searchQuery) {
        const viewport = stream;
        const scrollTop = viewport.scrollTop;
        preview = { viewport, scrollTop: null };
        await tick();
        if (
          viewport === stream &&
          viewport.scrollTop === scrollTop &&
          request === interaction &&
          epoch === workspaceEpoch &&
          focus.mayRestore()
        ) {
          const card = await revealStreamEntry(capture.id);
          if (card) preview.scrollTop = viewport.scrollTop;
        }
      }
      if (!(await saved) || disposed || epoch !== workspaceEpoch) return;
      if (capture) {
        if (
          request === interaction &&
          sameLocation(controller.state.location, capture.location) &&
          focus.mayRestore() &&
          visibleNotes.some((note) => note.id === capture.id)
        )
          setSelected(capture.id);
      }
      await tick();
      if (capture) {
        if (
          request !== interaction ||
          epoch !== workspaceEpoch ||
          !sameLocation(controller.state.location, capture.location) ||
          !focus.mayRestore()
        )
          return;
        if (selected === capture.id) {
          if (!preview) scrollSelection();
          // Another writer may have inserted a sibling ahead of this card.
          // Adjust only if the original reveal still owns the viewport.
          else if (
            preview.viewport === stream &&
            preview.scrollTop === stream.scrollTop
          )
            scrollSelection();
        }
        composer?.focus();
      } else if (focus.mayRestore()) {
        if (controller.state.activeKey === key) focusInline();
        else stream?.focus();
      }
    } finally {
      focus.stop();
    }
  }
  async function finishEdit() {
    if (blocked) return;
    const key = viewState.activeKey;
    const focus = observeSubmissionFocus();
    try {
      if (await controller.finishEdit(key)) {
        await tick();
        if (focus.mayRestore()) stream?.focus();
      }
    } finally {
      focus.stop();
    }
  }
  async function copy(id: string) {
    const entries = shownEntries.filter((entry) =>
      selectedIds.has(id) ? selectedIds.has(entry.id) : entry.id === id,
    );
    if (!entries.length) return;
    const loaded = entries.filter(
      (entry): entry is Item => !('unloaded' in entry),
    );
    if (loaded.length !== entries.length) {
      controller.feedback(
        '',
        'The selection contains notes that are still loading.',
      );
      return;
    }
    // Capture source and displayed order before the platform clipboard await.
    const source = joinNoteSources(
      loaded.map((entry) =>
        entry.id === viewState.activeKey
          ? controller.sourceFor(entry.id)
          : entry.markdown,
      ),
    );
    try {
      await copyMarkdown(source);
      controller.feedback('Markdown copied');
    } catch {
      controller.feedback(
        '',
        'Copy failed. Your source is unchanged; retry Copy Markdown.',
      );
    }
  }
  // A user can focus Export while Retry is saving. If that control goes
  // away, keep keyboard focus in the workspace unless it moved elsewhere.
  $effect.pre(() => {
    if (
      viewState.catalogRecovery ||
      !document.activeElement?.hasAttribute('data-recovery-export')
    )
      return;
    void tick().then(() => {
      if (!disposed && document.activeElement === document.body)
        stream?.focus({ preventScroll: true });
    });
  });
  let recoveryExport = $state<'ready' | 'started' | 'failed'>('ready');
  $effect(() => {
    if (!viewState.catalogRecovery) recoveryExport = 'ready';
  });
  async function saveRecoverySource(text: string) {
    const held = viewState.catalogRecovery;
    recoveryExport = 'ready';
    try {
      if (
        (await saveMarkdown(text, 'recovery')) &&
        held === viewState.catalogRecovery
      )
        recoveryExport = 'started';
    } catch {
      if (held === viewState.catalogRecovery) recoveryExport = 'failed';
    }
  }
  async function copyCode(code: string) {
    try {
      await copyMarkdown(code);
      controller.feedback('Code copied');
    } catch {
      controller.feedback(
        '',
        'Copy failed. Your code is unchanged; retry Copy code.',
      );
    }
  }
  async function open(url: string) {
    if (modal) return;
    try {
      await openExternal(url);
      controller.feedback('Opened external link');
    } catch {
      controller.feedback('', 'The external link could not be opened.');
    }
  }
  function cardClick(event: MouseEvent, id: string) {
    if (
      selectionBlocked ||
      (event.target as Element).closest(
        'a,button,input,textarea,[contenteditable="true"]',
      ) ||
      window.getSelection()?.toString()
    )
      return;
    selectCard(event, id);
  }
  function selectionPointer(event: PointerEvent) {
    if (
      (primaryModifier(event) || event.shiftKey) &&
      !selectionBlocked &&
      !viewState.searchPending &&
      (!(event.target as Element).closest('button') ||
        !!(event.target as Element).closest('.note-select,.drag-handle')) &&
      !(event.target as Element).closest(
        'a,input,textarea,[contenteditable="true"]',
      ) &&
      !window.getSelection()?.toString()
    )
      event.preventDefault();
  }
  function selectCard(event: MouseEvent, id: string) {
    if (selectionBlocked || viewState.searchPending) return;
    ++interaction;
    const siblings = siblingEntries.map((entry) => entry.id);
    selectItems(
      viewState.query.trim() || !siblings.includes(id)
        ? { ids: [id], primary: id, anchor: id }
        : mouseSelect(mouseSelection, siblings, id, {
            metaKey: primaryModifier(event),
            shiftKey: event.shiftKey,
          }),
    );
    selection.remember(viewState.location, selected);
    if (activeNote && activeNote.id !== id) leaveEdit(activeNote.id);
    stream?.focus();
  }
  function cardDoubleClick(event: MouseEvent, id: string) {
    if (
      viewState.searchPending ||
      (event.target as Element).closest(
        'a,button,input,textarea,[contenteditable="true"]',
      )
    )
      return;
    if (viewState.query.trim() && visibleNotes.some((item) => item.id === id)) {
      if (navigationBlocked) return;
      // The pointer's word selection would suppress shortcuts after the reveal.
      window.getSelection()?.removeAllRanges();
      void revealSelectedResult(id);
    } else void edit(id);
  }
  function currentEntries() {
    const state = controller.state;
    return state.query.trim()
      ? (state.searchResults?.matches.map((match) => match.item) ?? [])
      : streamSiblings(state.snapshot, state.location);
  }
  async function remove(id = selected, ids = [id]) {
    if (!id || blocked || !ids.length) return;
    const targets = new Set(ids);
    const ordinal = shownEntries.findIndex((x) => targets.has(x.id)),
      request = ++interaction,
      focus = observeSubmissionFocus();
    try {
      const removal =
        scopes.get(id) === 'trash'
          ? savedSnapshot.window
            ? controller.purgeSelection(ids)
            : controller.purgeItem(controller.capturePurgeGroup(ids))
          : ids.length > 1
            ? controller.removeGroup(ids)
            : controller.remove(id);
      if (!(await removal) || request !== interaction) return;
      if (controller.state.searchPending) {
        if (
          !(await controller.waitForCurrentSearch()) ||
          request !== interaction ||
          disposed
        )
          return;
      }
      const entries = currentEntries();
      setSelected(
        entries[Math.min(Math.max(ordinal, 0), entries.length - 1)]?.id ?? '',
      );
      selection.remember(controller.state.location, selected);
      await tick();
      if (focus.mayRestore()) {
        if (selected) stream?.focus();
        else composer?.focus();
      }
      scrollSelection();
    } catch (error) {
      controller.feedback(
        '',
        error instanceof Error
          ? error.message
          : 'These notes could not be deleted.',
      );
    } finally {
      focus.stop();
    }
  }
  async function clearStreamSelection(event: MouseEvent) {
    if (
      (event.target !== event.currentTarget &&
        !(
          event.target instanceof HTMLElement &&
          event.target.classList.contains('stream-gap')
        )) ||
      blocked ||
      window.getSelection()?.toString()
    )
      return;
    const request = ++interaction,
      focus = observeSubmissionFocus();
    try {
      if (!(await controller.finishEdit()) || request !== interaction) return;
      setSelected('');
      await tick();
      if (focus.mayRestore()) stream?.focus();
    } finally {
      focus.stop();
    }
  }
  let retryingKeyboardReorder = $state(false);
  async function retryKeyboardReorder() {
    if (operationBlocked || retryingKeyboardReorder) return;
    const focus = observeSubmissionFocus();
    const intent = interaction;
    const origin = controller.state.location;
    const query = controller.state.query;
    retryingKeyboardReorder = true;
    try {
      if (!(await followRetry(controller.flush()))) return;
      await tick();
      if (
        interaction === intent &&
        controller.state.location === origin &&
        controller.state.query === query &&
        focus.mayRestore() &&
        document.activeElement === document.body
      )
        stream?.focus();
    } finally {
      focus.stop();
      retryingKeyboardReorder = false;
    }
  }
  async function retryAction() {
    if (blocked || undoPending) return;
    clearDrag();
    const ordinal = shownEntries.findIndex((x) => x.id === selected),
      before = JSON.stringify(controller.state.location),
      request = ++interaction,
      focus = observeSubmissionFocus();
    let undoing = false;
    try {
      const undo =
        undoRetry?.identity === controller.mutationRetryIdentity &&
        undoRetry.epoch === workspaceEpoch
          ? undoRetry
          : null;
      const ownsUndoSelection = undo?.interaction === request - 1;
      const capture =
        captureRetry?.identity === controller.mutationRetryIdentity &&
        captureRetry.epoch === workspaceEpoch
          ? captureRetry
          : null;
      const ownsCapture = capture?.interaction === request - 1;
      const reveal =
        searchRevealRetry?.identity === controller.mutationRetryIdentity
          ? searchRevealRetry
          : null;
      if (undo) undoPending = undoing = true;
      const retry =
        paletteRetry?.identity === controller.mutationRetryIdentity &&
        paletteRetry.epoch === workspaceEpoch
          ? paletteRetry
          : null;
      if (retry && palette?.session === retry.session) {
        palette.pending = true;
        palette.error = '';
      }
      const ok = await followRetry(controller.retryMutation());
      if (reveal && searchRevealRetry === reveal) {
        const identity = controller.commandRetryIdentity;
        searchRevealRetry = !ok && identity ? { ...reveal, identity } : null;
        if (ok) await finishSearchReveal(reveal.id, request, focus.mayRestore);
        return;
      }
      if (capture) {
        if (ok) captureRetry = null;
        else if (controller.commandRetryIdentity)
          captureRetry = {
            ...capture,
            identity: controller.commandRetryIdentity,
            interaction: ownsCapture ? request : capture.interaction,
          };
      }
      if (undo) {
        if (ok) undoRetry = null;
        else if (controller.commandRetryIdentity)
          undoRetry = {
            ...undo,
            identity: controller.commandRetryIdentity,
            interaction: ownsUndoSelection ? request : undo.interaction,
          };
      }
      if (retry) {
        if (palette?.session === retry.session) {
          palette.pending = false;
          palette.error = ok ? '' : controller.state.error;
        }
        if (ok) {
          paletteRetry = null;
          if (palette?.session === retry.session)
            closePalette(focus.mayRestore(), retry.session);
        } else if (controller.mutationRetryIdentity) {
          paletteRetry = {
            ...retry,
            identity: controller.mutationRetryIdentity,
          };
        }
        // Color retry owns no selection, navigation, or focus continuation.
        return;
      }
      if (!ok || request !== interaction) return;
      if (navigation.acknowledge(controller.state.location)) historyRevision++;
      const entries = currentEntries();
      const restored = ownsUndoSelection
        ? controller.state.historyResult?.ids.find((id) =>
            entries.some((entry) => entry.id === id),
          )
        : undefined;
      if (ownsCapture) setSelected('');
      else if (restored) setSelected(restored);
      else if (before !== JSON.stringify(controller.state.location))
        setSelected(
          selection.open(
            controller.state.location,
            entries.map((x) => x.id),
          ),
        );
      else if (!entries.some((x) => x.id === selected))
        setSelected(
          entries[Math.min(Math.max(ordinal, 0), entries.length - 1)]?.id ?? '',
        );
      await tick();
      // An unrelated retry must not dismiss the open palette by moving focus.
      if (focus.mayRestore() && !palette) {
        if (selected) stream?.focus();
        else composer?.focus();
      }
      scrollSelection();
    } finally {
      if (undoing) undoPending = false;
      focus.stop();
    }
  }
  async function restoreSelected() {
    if (!selectedNote || blocked) return;
    clearDrag();
    const id = selectedNote.id,
      ordinal = shownEntries.findIndex((x) => x.id === id),
      request = ++interaction,
      focus = observeSubmissionFocus();
    try {
      if (!(await controller.restoreItem(id)) || request !== interaction)
        return;
      const entries = currentEntries();
      if (!entries.some((x) => x.id === selected))
        setSelected(
          entries[Math.min(Math.max(ordinal, 0), entries.length - 1)]?.id ?? '',
        );
      selection.remember(controller.state.location, selected);
      await tick();
      if (focus.mayRestore()) {
        if (controller.state.activeKey === selected && selected) focusInline();
        else if (selected) stream?.focus();
        else composer?.focus();
      }
      scrollSelection();
    } finally {
      focus.stop();
    }
  }
  async function changeWorkspaceHistory(
    direction: 'undo' | 'redo',
    fromButton = false,
  ) {
    if (
      operationBlocked ||
      undoPending ||
      !(direction === 'undo' ? undoAvailable : redoAvailable)
    )
      return;
    undoPending = true;
    clearDrag();
    const epoch = workspaceEpoch,
      ordinal = shownEntries.findIndex((x) => x.id === selected),
      request = ++interaction,
      focus = observeSubmissionFocus();
    try {
      const retrying = controller.isHistoryRetry(direction);
      const attempt =
        direction === 'undo' ? controller.undoRemove() : controller.redo();
      const ok = await (retrying ? followRetry(attempt) : attempt);
      if (!ok && epoch === workspaceEpoch && controller.commandRetryIdentity)
        undoRetry = {
          identity: controller.commandRetryIdentity,
          epoch,
          interaction: request,
        };
      if (!ok || epoch !== workspaceEpoch || request !== interaction) return;
      undoRetry = null;
      const entries = currentEntries();
      const restored = controller.state.historyResult?.ids.find((id) =>
        entries.some((x) => x.id === id),
      );
      if (restored) setSelected(restored);
      else if (!entries.some((x) => x.id === selected))
        setSelected(
          entries[Math.min(Math.max(ordinal, 0), entries.length - 1)]?.id ?? '',
        );
      selection.remember(controller.state.location, selected);
      undoPending = false;
      await tick();
      scrollSelection();
      if (request === interaction && focus.mayRestore()) {
        const controls =
          direction === 'undo'
            ? [undoButton, redoButton]
            : [redoButton, undoButton];
        const button = fromButton
          ? controls.find((control) => control && !control.disabled)
          : undefined;
        if (button) button.focus();
        else if (selected) stream?.focus();
        else composer?.focus();
      }
    } finally {
      undoPending = false;
      focus.stop();
    }
  }
  function openPalette(invoker?: HTMLElement) {
    if (blocked || !selectedNote || !shownOrdinals.has(selected)) return;
    const anchor = stream?.querySelector<HTMLElement>(
      `[data-entry-id="${selectedNote.id}"]`,
    );
    if (!anchor) return;
    palette = {
      anchor,
      session: ++paletteSequence,
      id: selectedNote.id,
      pending: false,
      error: '',
      returnTo:
        invoker ??
        (document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null),
    };
  }
  function closePalette(returnFocus: boolean, session = palette?.session) {
    const previous = palette;
    if (!previous || previous.session !== session || previous.pending) return;
    palette = null;
    if (returnFocus && previous) {
      if (
        previous.returnTo?.isConnected &&
        previous.returnTo.getClientRects().length
      )
        previous.returnTo.focus();
      else stream?.focus();
    }
  }
  async function chooseColor(color: ColorToken | null) {
    const current = palette;
    if (!current || current.pending || blocked) return;
    const session = current.session,
      epoch = workspaceEpoch;
    const label = itemLabel(
      savedSnapshot.items.find((x) => x.id === current.id)!,
    );
    const focus = observeSubmissionFocus();
    current.pending = true;
    current.error = '';
    try {
      const ok = await controller.setItemColor(current.id, color);
      if (epoch !== workspaceEpoch) return;
      if (ok) {
        paletteRetry = null;
        if (palette?.session === session) {
          palette.pending = false;
          closePalette(focus.mayRestore(), session);
        }
      } else {
        if (controller.commandRetryIdentity)
          paletteRetry = {
            session,
            id: current.id,
            label,
            color,
            identity: controller.commandRetryIdentity,
            epoch,
          };
        if (palette?.session === session) {
          palette.pending = false;
          palette.error = controller.state.error;
        }
      }
    } finally {
      focus.stop();
    }
  }
  function commandSelection() {
    if (!shownOrdinals.has(selected)) return [];
    return viewState.query.trim() ? [selected] : selectedGroup(selected);
  }
  function selectedGroup(id: string) {
    if (!selectedIds.has(id)) return [id];
    const order = siblingOrdinals;
    return mouseSelection.ids
      .filter((selectedId) => order.has(selectedId))
      .sort((a, b) => order.get(a)! - order.get(b)!);
  }
  function captureMove(ids: string[], to: Location, toIndex: number) {
    try {
      return controller.captureMove(ids, to, toIndex);
    } catch {
      controller.feedback(
        '',
        'These notes can no longer move to that destination.',
      );
      return null;
    }
  }
  async function executeMove(
    request: MoveItems,
    {
      primary = selected,
      session,
      path,
    }: { primary?: string; session?: MoveSession; path?: string } = {},
  ) {
    if ((blocked && moveSession !== session) || viewState.query.trim()) return;
    const intent = ++interaction,
      epoch = workspaceEpoch,
      before = JSON.stringify(controller.state.location),
      query = controller.state.query,
      ordinal = shownEntries.findIndex((item) => item.id === primary),
      original = document.activeElement,
      focus = observeSubmissionFocus();
    if (session) {
      session.pending = true;
      session.error = '';
    }
    try {
      const ok = await controller.moveItems($state.snapshot(request), path);
      if (epoch !== workspaceEpoch) return;
      if (!ok) {
        if (session && moveSession?.session === session.session) {
          session.pending = false;
          session.error = controller.state.error;
        }
        return;
      }
      if (session && moveSession?.session === session.session) {
        session.pending = false;
        moveSession = null;
      }
      if (
        intent !== interaction ||
        before !== JSON.stringify(controller.state.location) ||
        query !== controller.state.query
      )
        return;
      const entries = currentEntries(),
        valid = entries.map((item) => item.id),
        moving = new Set(request.ids),
        ids = valid.filter((id) => moving.has(id));
      if (ids.length)
        selectItems({
          ids,
          primary: ids.includes(primary) ? primary : ids[0],
          anchor: ids.includes(mouseSelection.anchor)
            ? mouseSelection.anchor
            : ids[0],
        });
      else
        setSelected(
          entries[Math.min(Math.max(ordinal, 0), entries.length - 1)]?.id ?? '',
        );
      selection.remember(controller.state.location, selected);
      await tick();
      scrollSelection();
      if (focus.mayRestore()) {
        if (
          session?.returnTo?.isConnected &&
          session.returnTo.getClientRects().length
        )
          session.returnTo.focus();
        else if (
          original instanceof HTMLButtonElement &&
          original.classList.contains('drag-handle') &&
          original.isConnected
        )
          original.focus();
        else if (selected) stream?.focus();
        else composer?.focus();
      }
    } finally {
      focus.stop();
    }
  }
  async function openMove() {
    if (blocked || !selected || viewState.query.trim()) {
      if (viewState.query.trim())
        controller.feedback('Open the containing tree to move search results.');
      return;
    }
    const primary = selected;
    const ids = selectedGroup(primary);
    if (!ids.length) {
      controller.feedback('Open the containing tree to move this note.');
      return;
    }
    const snapshot = savedSnapshot;
    const session = ++moveSequence;
    const returnTo =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const indexed = controller.openIndexedMove(ids);
    function open(
      destinations: MoveDestinations,
      search: MoveSession['search'],
    ) {
      palette = null;
      moveSession = {
        session,
        ids,
        primary,
        destinations,
        search,
        pending: false,
        error: '',
        request: null,
        returnTo,
      };
    }
    if (!indexed) {
      open(moveDestinationCatalog.capture(ids), (query, signal) =>
        moveSearch.search(snapshot.items, query, signal),
      );
      return;
    }
    const original = controller.state;
    const request = interaction;
    const focus = observeSubmissionFocus();
    const ownsOpen = () => {
      const current = controller.state;
      const currentIds = selectedGroup(primary);
      return (
        session === moveSequence &&
        request === interaction &&
        current.cacheGeneration === original.cacheGeneration &&
        current.snapshot.window?.revision === snapshot.window?.revision &&
        sameLocation(current.location, original.location) &&
        current.query === original.query &&
        selected === primary &&
        currentIds.length === ids.length &&
        currentIds.every((id, i) => id === ids[i]) &&
        !blocked &&
        focus.mayRestore()
      );
    };
    preparingMove = true;
    try {
      const { destinations, search } = await indexed;
      if (ownsOpen()) open(destinations, search);
    } catch (error) {
      if (ownsOpen())
        controller.feedback(
          '',
          error instanceof Error
            ? error.message
            : 'Move destinations are unavailable.',
        );
    } finally {
      focus.stop();
      if (session === moveSequence) preparingMove = false;
    }
  }
  function cancelMove() {
    const session = moveSession;
    if (!session || session.pending) return;
    const focus = observeSubmissionFocus();
    moveSession = null;
    void tick().then(() => {
      try {
        if (moveSession || !focus.mayRestore()) return;
        if (
          session.returnTo?.isConnected &&
          session.returnTo.getClientRects().length
        )
          session.returnTo.focus();
        else stream?.focus();
      } finally {
        focus.stop();
      }
    });
  }
  async function confirmMove(to: Location) {
    const session = moveSession;
    if (!session || session.pending) return;
    let request = session.request;
    if (!request && savedSnapshot.window) {
      session.pending = true;
      session.error = '';
      try {
        request = await controller.prepareMove(session.ids, to, 'append');
      } catch {
        session.error =
          'This destination is no longer available. Choose another destination or cancel.';
        return;
      } finally {
        session.pending = false;
      }
      if (disposed || moveSession?.session !== session.session) return;
    } else if (!request) {
      const moving = new Set(session.ids);
      const remaining = directEntries(savedSnapshot, to).filter(
        (item) => !moving.has(item.id),
      );
      request = captureMove(session.ids, to, remaining.length);
    }
    if (!request) {
      session.error =
        'This destination is no longer available. Choose another destination or cancel.';
      return;
    }
    session.request = request;
    const destination = session.destinations.get(
      request.to.itemId ?? request.to.scope,
    );
    const path = destination
      ? [destination.path, destination.label].filter(Boolean).join(' / ')
      : undefined;
    void executeMove(request, { primary: session.primary, session, path });
  }
  async function moveKey(event: KeyboardEvent, id: string) {
    if (
      !primaryModifier(event) ||
      event.altKey ||
      secondaryModifier(event) ||
      event.shiftKey ||
      event.repeat ||
      event.isComposing ||
      event.defaultPrevented ||
      operationBlocked ||
      palette ||
      window.getSelection()?.toString() ||
      !['ArrowUp', 'ArrowDown'].includes(event.key)
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    if (viewState.query.trim()) {
      controller.feedback(
        'Open the containing tree to reorder search results.',
      );
      return;
    }
    const ids = selectedGroup(id);
    const order = controller.stageKeyboardReorder(
      ids,
      event.key === 'ArrowUp' ? -1 : 1,
    );
    if (!order) return;
    const intent = ++interaction;
    const location = controller.state.location;
    const original = document.activeElement;
    const focus = observeSubmissionFocus();
    try {
      if (!selectedIds.has(id)) setSelected(id);
      selection.remember(location, selected);
      reorderMotion?.reorder(order);
      await tick();
      if (
        interaction !== intent ||
        controller.state.location !== location ||
        controller.state.query.trim() ||
        !focus.mayRestore()
      )
        return;
      scrollSelection();
      // Keyed DOM moves may blur a focused grip. Leave any later focus alone.
      if (
        original instanceof HTMLButtonElement &&
        original.classList.contains('drag-handle') &&
        original.isConnected &&
        document.activeElement === document.body
      )
        original.focus({ preventScroll: true });
    } finally {
      focus.stop();
    }
  }
  function startDrag(event: DragEvent, id: string) {
    reorderMotion?.cancel();
    if (blocked || viewState.query.trim() || !event.dataTransfer) {
      event.preventDefault();
      return;
    }
    ++interaction;
    if (!selectedIds.has(id)) setSelected(id);
    selection.remember(viewState.location, selected);
    const token = siblingDrag.begin(
      selectedGroup(id),
      controller.state.location,
    );
    draggedCard = id;
    event.dataTransfer.clearData();
    event.dataTransfer.setData(siblingDragType, token);
    event.dataTransfer.effectAllowed = 'move';
    event.stopPropagation();
  }
  function dropPosition(event: DragEvent): 'before' | 'after' {
    return dropEdge(event.currentTarget as HTMLElement, event.clientY);
  }
  function dragOver(
    event: DragEvent,
    id: string,
    edge: DropPlacement = dropPosition(event),
  ) {
    const transfer = event.dataTransfer;
    if (
      blocked ||
      !transfer ||
      !siblingDrag.preview(
        controller.state.snapshot,
        controller.state.location,
        controller.state.query,
        id,
        edge,
        Array.from(transfer.types),
      )
    ) {
      dragGuide = null;
      return;
    }
    event.preventDefault();
    transfer.dropEffect = 'move';
    dragGuide = { id, edge };
  }
  function leaveDropTarget(event: DragEvent, id: string, inside = false) {
    if (
      dragGuide?.id === id &&
      (dragGuide.edge === 'inside') === inside &&
      (!(event.relatedTarget instanceof Node) ||
        !(event.currentTarget as HTMLElement).contains(event.relatedTarget))
    )
      dragGuide = null;
  }
  function dropItem(
    event: DragEvent,
    id: string,
    edge: DropPlacement = dropPosition(event),
  ) {
    const transfer = event.dataTransfer;
    const request =
      transfer && !blocked
        ? siblingDrag.drop(
            controller.state.snapshot,
            controller.state.location,
            controller.state.query,
            id,
            edge,
            Array.from(transfer.types),
            transfer.getData(siblingDragType),
          )
        : null;
    clearDrag();
    // Never let files, URLs, or foreign HTML replace the workspace document.
    event.preventDefault();
    event.stopPropagation();
    if (request) {
      const tree = edge === 'inside' ? hierarchy.index.get(id) : undefined;
      const path = tree
        ? `${hierarchy.label(tree.parentId).text} / ${itemLabel(tree)}`
        : undefined;
      if (savedSnapshot.window) {
        const token = ++interaction;
        void controller
          .prepareMove(
            [...request.ids],
            request.group,
            edge === 'inside' ? 'append' : request.toIndex,
          )
          .then(
            (captured) => {
              if (!disposed && token === interaction)
                void executeMove(captured, { path });
            },
            () => {
              if (!disposed && token === interaction)
                controller.feedback(
                  '',
                  'These notes can no longer move to that destination.',
                );
            },
          );
        return;
      }
      const captured = captureMove(
        [...request.ids],
        request.group,
        request.toIndex,
      );
      if (captured) void executeMove(captured, { path });
    }
  }
  function focusInline(options?: { end?: boolean }) {
    noteBodies.get(controller.state.activeKey)?.focus(options);
  }
  function captureEmptyStream() {
    if (blocked || shownEntries.length || !stream) return false;
    ++interaction;
    stream.focus();
    return true;
  }
  function capturePrevious() {
    if (blocked) return false;
    const note =
      shownEntries.find((entry) => entry.id === selected) ??
      shownEntries.findLast((x) =>
        'unloaded' in x
          ? navigationById.get(x.id)?.kind !== 'tree'
          : x.kind === 'note',
      );
    if (!note) return captureEmptyStream();
    ++interaction;
    setSelected(note.id);
    selection.remember(viewState.location, selected);
    stream?.focus();
    scrollSelection();
    return true;
  }
  function primaryModifier(event: MouseEvent | KeyboardEvent) {
    return linuxDesktop ? event.ctrlKey : event.metaKey;
  }
  function secondaryModifier(event: KeyboardEvent) {
    return linuxDesktop ? event.metaKey : event.ctrlKey;
  }
  function clearHeldKeys() {
    commandHeld = false;
    searchEnterHeld = false;
    pendingSearchTab = null;
  }
  function releaseKeys(event: KeyboardEvent) {
    if (event.key === commandKey || !primaryModifier(event))
      commandHeld = false;
    if (event.key === 'Enter') searchEnterHeld = false;
  }
  function globalCommands(event: KeyboardEvent) {
    if (groupMenu || groupPicker) return;
    if (event.key === commandKey && !event.isComposing) commandHeld = true;
    if (
      event.defaultPrevented ||
      event.isComposing ||
      !viewState.loaded ||
      (operationBlocked &&
        !(/^[1-9]$/.test(event.key) && !navigationBlocked)) ||
      palette ||
      !primaryModifier(event) ||
      event.altKey ||
      secondaryModifier(event) ||
      event.shiftKey
    )
      return;
    if (event.key === '/') {
      event.preventDefault();
      event.stopPropagation();
      search?.focus();
      void controller.flush();
    } else if (!browserBackup && /^[1-9]$/.test(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === '1') void openTree(null);
      else {
        const tree = hierarchy.rows(new Set()).at(Number(event.key) - 2)?.tree;
        if (tree) void openTree(tree.id);
      }
    }
  }
  function commands(event: KeyboardEvent) {
    if (groupMenu || groupPicker) return;
    if (
      !blocked &&
      !palette &&
      event.target === stream &&
      !event.isComposing &&
      !event.defaultPrevented &&
      !event.repeat &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !window.getSelection()?.toString() &&
      groupTargets.length
    ) {
      const key = event.key.toLowerCase();
      if (key === 'contextmenu' || (key === 'f10' && event.shiftKey)) {
        const rect = stream
          ?.querySelector('[data-entry-id="' + selected + '"]')
          ?.getBoundingClientRect();
        if (rect && showGroupMenu(selected, rect.left + 12, rect.top + 12))
          event.preventDefault();
        return;
      }
      if (!event.shiftKey && (key === 'f' || key === 'g')) {
        event.preventDefault();
        if (key === 'f') toggleFavorite(groupTargets);
        else pickGroup(groupTargets, false, stream ?? null);
        return;
      }
    }
    if (
      event.isComposing ||
      palette ||
      event.defaultPrevented ||
      !viewState.loaded ||
      event.altKey ||
      secondaryModifier(event)
    )
      return;
    const key = event.key.toLowerCase();
    if (primaryModifier(event) && key === 'z') {
      if (
        !operationBlocked &&
        !undoPending &&
        viewState.operation === null &&
        !event.repeat &&
        !isTyping(event.target) &&
        !window.getSelection()?.toString() &&
        (event.shiftKey ? redoAvailable : undoAvailable)
      ) {
        event.preventDefault();
        void changeWorkspaceHistory(event.shiftKey ? 'redo' : 'undo');
      }
      return;
    }
    if (
      primaryModifier(event) &&
      !event.shiftKey &&
      (key === 'arrowup' || key === 'arrowdown') &&
      !isTyping(event.target)
    ) {
      void moveKey(event, selected);
      return;
    }
    if (
      blocked &&
      (navigationBlocked || !['arrowleft', 'arrowright', 'enter'].includes(key))
    )
      return;
    if (event.shiftKey) {
      if (
        !primaryModifier(event) &&
        !viewState.query.trim() &&
        event.target === stream &&
        !window.getSelection()?.toString() &&
        (key === 'arrowup' || key === 'arrowdown')
      ) {
        event.preventDefault();
        const next = extendSelection(
          mouseSelection,
          savedSiblingIds,
          key === 'arrowup' ? -1 : 1,
        );
        if (next === mouseSelection) return;
        ++interaction;
        selectItems(next);
        selection.remember(viewState.location, next.primary);
        scrollSelection();
      }
      return;
    }
    if (primaryModifier(event)) {
      if (
        key === 'c' &&
        event.target === stream &&
        selectedNote &&
        !event.repeat &&
        !window.getSelection()?.toString()
      ) {
        event.preventDefault();
        void copy(selected);
      } else if (key === 'n') {
        event.preventDefault();
        void writeNote();
      } else if (key === 'f') {
        event.preventDefault();
        search?.focus();
      } else if (
        key === 'backspace' &&
        !event.repeat &&
        !isTyping(event.target) &&
        !window.getSelection()?.toString()
      ) {
        event.preventDefault();
        void remove(selected, commandSelection());
      }
      return;
    }
    if (
      isTyping(event.target) ||
      (blocked &&
        (navigationBlocked ||
          !['arrowleft', 'arrowright', 'enter'].includes(key))) ||
      window.getSelection()?.toString()
    )
      return;
    if (key === ' ') {
      event.preventDefault();
      void compose();
    } else if (key === '/') {
      event.preventDefault();
      search?.focus();
    } else if (
      key === 'e' &&
      (selectedNote || (savedSnapshot.window && shownOrdinals.has(selected)))
    ) {
      event.preventDefault();
      void edit(selected, true);
    } else if (key === 'm' && selectedNote && !event.repeat) {
      event.preventDefault();
      void openMove();
    } else if (key === 'l' && selectedNote && !event.repeat) {
      event.preventDefault();
      openPalette();
    } else if (key === 'x' && selectedNote && !event.repeat) {
      event.preventDefault();
      const ids = commandSelection();
      const targets = new Set(ids);
      const done = shownEntries.some(
        (item) => targets.has(item.id) && !('unloaded' in item) && !item.done,
      );
      if (ids.length) void controller.toggleNotesDone(ids, done);
    } else if (
      key === 'v' &&
      event.target === stream &&
      selectedNote &&
      !event.repeat
    ) {
      for (const id of commandSelection()) {
        if (noteBodies.get(id)?.toggleExpanded()) event.preventDefault();
        else if (!cardNodes.has(id) && streamLayout?.indices.has(id)) {
          // Classify the card's rendered height at the current width when it next mounts.
          if (!deferredExpansions.delete(id)) deferredExpansions.add(id);
          event.preventDefault();
        }
      }
    } else if (key === 'c' && selectedNote) {
      event.preventDefault();
      void copy(selected);
    } else if ((key === 'enter' || key === 'arrowright') && selectedNote) {
      event.preventDefault();
      const reveal = key === 'enter' && !!viewState.query.trim();
      if (key === 'enter' && event.repeat && (reveal || searchEnterHeld))
        return;
      if (reveal) {
        searchEnterHeld = true;
        void revealSelectedResult(selectedNote.id);
      } else void openTree(selectedNote.id);
    } else if (key === 'arrowleft' && viewState.ownerId !== null) {
      event.preventDefault();
      void openTree(
        currentTree?.parentId ?? null,
        viewState.ownerId,
        viewState.location.scope,
      );
    } else if (key === 'arrowup' || key === 'arrowdown') {
      event.preventDefault();
      const entries = viewState.query.trim() ? visibleNotes : shownEntries;
      const order = viewState.query.trim() ? visibleOrdinals : shownOrdinals;
      const index = order.get(selected) ?? -1;
      const next =
        entries[
          Math.max(
            0,
            Math.min(entries.length - 1, index + (key === 'arrowup' ? -1 : 1)),
          )
        ];
      if (next) {
        ++interaction;
        setSelected(next.id);
        selection.remember(viewState.location, selected);
        scrollSelection();
      }
    }
  }
  function isTyping(target: EventTarget | null) {
    return (
      target instanceof Element &&
      !!target.closest(
        'input,textarea,select,button,a,summary,.sync-detail-activity,[role="status"][tabindex="-1"],[contenteditable="true"],[role="textbox"]',
      )
    );
  }
  function updateSearchQuery(query: string) {
    pendingSearchTab = null;
    ++interaction;
    controller.setQuery(query);
  }
  function focusSearchResults() {
    if (visibleNotes.length && stream) {
      if (selectedSearchIndex === -1) setSelected(visibleNotes[0].id);
      stream.focus({ preventScroll: true });
      scrollSelection();
    }
  }
  $effect(() => {
    const pending = pendingSearchTab;
    if (!pending) return;
    if (
      pending.query !== viewState.query ||
      pending.scope !== viewState.location.scope ||
      pending.epoch !== workspaceEpoch ||
      pending.request !== interaction ||
      selectionBlocked ||
      document.activeElement !== pending.input
    ) {
      pendingSearchTab = null;
    } else if (!viewState.searchPending) {
      pendingSearchTab = null;
      untrack(focusSearchResults);
    }
  });
  function searchKey(
    event: KeyboardEvent & { currentTarget: HTMLInputElement },
  ) {
    pendingSearchTab = null;
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      updateSearchQuery('');
      stream?.focus();
    } else if (
      event.key === 'Tab' &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !selectionBlocked &&
      viewState.query.trim() &&
      (viewState.searchPending || visibleNotes.length) &&
      stream
    ) {
      event.preventDefault();
      const request = ++interaction;
      if (viewState.searchPending) {
        pendingSearchTab = {
          input: event.currentTarget,
          query: viewState.query,
          scope: viewState.location.scope,
          request,
          epoch: workspaceEpoch,
        };
      } else focusSearchResults();
    }
  }
  function traverseHistory(direction: -1 | 1) {
    if (navigationBlocked) return;
    const visit = navigation.begin(direction, validVisit);
    if (visit)
      void openTree(
        visit.location.itemId,
        undefined,
        visit.location.scope,
        true,
        true,
      );
  }
  function desktopInstallBlocked() {
    return (
      !viewState.loaded ||
      workspaceModal ||
      windowClosePending ||
      !!authState.pendingRecovery ||
      syncActionActive ||
      !!syncState.overflow ||
      !!syncState.readOnlyRecovery ||
      viewState.mutationRetry ||
      !!viewState.completionRetry ||
      (viewState.operation !== null && viewState.operation !== 'save')
    );
  }
  async function checkpointForDesktopUpdate() {
    await tick();
    if (desktopInstallBlocked()) return 'blocked';
    if (!(await controller.flush())) return 'save-failed';
    return desktopInstallBlocked() ? 'blocked' : 'ready';
  }
  function showCloseFailure() {
    if (!closeFailed)
      closeReturnFocus =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    closeFailed = true;
  }
  async function dismissCloseFailure() {
    const active = document.activeElement;
    const target = closeReturnFocus;
    const restore =
      closeFailed &&
      (active === document.body || active?.closest('[data-close-recovery]'));
    const focus = observeSubmissionFocus();
    closeFailed = false;
    closeReturnFocus = null;
    try {
      // The recovery panel makes editors read-only; re-enable before focusing.
      await tick();
      if (restore && target?.isConnected && focus.mayRestore())
        target.focus({ preventScroll: true });
    } finally {
      focus.stop();
    }
  }
  async function finishClose() {
    await closeAdapter.finishClose();
    await dismissCloseFailure();
  }
  async function retryClose() {
    try {
      if (
        controller.state.captureFailure &&
        !(await controller.retryCaptures())
      )
        return;
      if (await controller.flush()) await finishClose();
    } catch {
      showCloseFailure();
    }
  }
  async function hideWithoutSaving() {
    try {
      await finishClose();
    } catch {
      showCloseFailure();
    }
  }
</script>

<svelte:window onkeydown={commands} />
{#snippet activity(compact: boolean)}
  {@const settling = compact && compactSince !== null && !compactRequested}
  {@const orderUnsaved =
    keyboardOrder && !viewState.query.trim() && !viewState.keyboardReorderError}
  <p
    class:sr-only={!settling &&
      (compact ||
        (!savingCapture &&
          !orderUnsaved &&
          ['Ready', 'Saved', 'Draft saved'].includes(viewState.status)))}
    role="status"
    aria-live={!settling &&
    !savingCapture &&
    !orderUnsaved &&
    (viewState.status === viewState.moveConfirmation?.message ||
      viewState.status === viewState.groupFeedback?.message)
      ? 'off'
      : 'polite'}
  >
    {#if settling}
      {#if progress}{progress}
      {:else}
        {#if closingNote}<strong>{closingNote}</strong>{' '}{/if}This
        notification will close automatically.
      {/if}
    {:else if compact && editorAttention}
      <!-- The delayed alert owns actionable errors. -->
    {:else if failedCapture}
      Saving paused
    {:else if savingCapture}
      {viewState.pendingCaptures.length === 1
        ? 'Saving note…'
        : 'Saving ' + viewState.pendingCaptures.length + ' notes…'}
    {:else if orderUnsaved}
      Order unsaved
    {:else}
      {viewState.status}
    {/if}
  </p>
  {#if !compact && viewState.moveConfirmation && (viewState.status !== viewState.moveConfirmation.message || savingCapture || orderUnsaved)}
    <p>Last move: {viewState.moveConfirmation.message}</p>
  {/if}
{/snippet}
{#snippet syncActivity()}{@render activity(false)}{/snippet}
{#snippet feedback(compact: boolean)}
  <section
    class="workspace-feedback"
    style:--composer-height={compact ? composerHeight + 'px' : undefined}
    class:compact
    class:sr-only={compact && compactSince === null}
    class:passive={compact && !compactRequested}
    aria-label="Editor status"
  >
    <h2 class:sr-only={compact}><Icon name="info" /> Status</h2>
    {#if !compact && (!sync || syncState.state === 'local-only')}<p>
        {authState.authenticated
          ? 'Local saves and cloud sync.'
          : browserBackup
            ? 'Notes and drafts are saved in this browser. Export a backup before clearing site data.'
            : linuxDesktop
              ? 'Notes and drafts on this device.'
              : 'Notes and drafts on this Mac.'}
      </p>{/if}
    {#if sync && (!compact || (compactSince !== null && compactSync))}<SyncStatus
        {sync}
        browserBackup={!!browserBackup}
        activity={compact ? undefined : syncActivity}
        value={syncState}
        syncingLabel={startupSync && (compact || startupSync === 'waiting')
          ? null
          : startupSync === 'checking'
            ? 'Checking sync…'
            : undefined}
        onactionchange={updateSyncAction}
        onrecoverychange={updateSyncRecovery}
        onmodalchange={(active) => (recoveryModal = active)}
        onrestorefocus={() => detailsToggle?.focus()}
      />{/if}
    {#if !sync || compact}{@render activity(compact)}{/if}
    {#if !compact || compactSince !== null}
      <p role="alert">
        {viewState.catalogRecovery
          ? viewState.catalogRecovery.length
            ? 'Could not protect unsaved text. Retry or save the text as Markdown before closing.'
            : 'The updated notes could not be opened. Retry to continue.'
          : viewState.captureFailure?.message ||
            viewState.keyboardReorderError ||
            viewState.error}
      </p>
      {#if failedCapture && viewState.captureFailure}
        <button
          disabled={blocked || !!viewState.operation}
          onclick={() =>
            void retryFromPanel(() =>
              followRetry(controller.retryCaptures(), 'Note saved.'),
            )}>Retry save</button
        >
        {#if viewState.captureFailure.absent && !viewState.buffers[failedCapture.draft.key]?.source}
          <button
            disabled={blocked || !!viewState.operation}
            onclick={() => {
              if (controller.returnFailedCapture()) composer?.focus();
            }}>Return to composer</button
          >
        {:else if viewState.captureFailure.absent && failedCapture.draft.key !== captureKey}
          {@const destination = failedCapture.location}
          <button
            disabled={blocked || !!viewState.operation}
            onclick={() =>
              void openTree(destination.itemId, undefined, destination.scope)}
            >Go to composer</button
          >
        {/if}
      {:else if paletteRetry && viewState.mutationRetry && paletteRetry.epoch === workspaceEpoch && paletteRetry.identity === displayedRetry}
        <p role="status">
          Retry color: {paletteRetry.color
            ? paletteRetry.color[0].toUpperCase() + paletteRetry.color.slice(1)
            : 'Reset'} for {paletteRetry.label}.
        </p>
      {/if}
      {#if viewState.catalogRecovery}
        <button
          disabled={blocked}
          onclick={() => void retryFromPanel(() => controller.flush())}
          >Retry saving changes</button
        >
        {#each viewState.catalogRecovery as text, i (i)}
          <button
            data-recovery-export
            onclick={() => void saveRecoverySource(text)}
          >
            {viewState.catalogRecovery.length > 1
              ? 'Save unsaved text ' + (i + 1) + ' as Markdown…'
              : 'Save unsaved text as Markdown…'}
          </button>
        {/each}
        {#if recoveryExport === 'started'}<p role="status">
            Markdown export started. Check the file before closing.
          </p>
        {:else if recoveryExport === 'failed'}<p role="alert">
            Could not save the Markdown file. Your text is still here.
          </p>{/if}
      {:else if viewState.keyboardReorderError}
        {#if keyboardOrder}<button
            disabled={operationBlocked}
            aria-disabled={retryingKeyboardReorder}
            onclick={() => void retryKeyboardReorder()}>Retry reorder</button
          >
        {:else}<button
            disabled={operationBlocked}
            onclick={() =>
              void retryFromPanel(() =>
                controller.dismissKeyboardReorderConflict(),
              )}>Dismiss reorder conflict</button
          >{/if}
      {:else if viewState.completionRetry}<button
          disabled={blocked}
          onclick={() =>
            void retryFromPanel(() =>
              followRetry(controller.retryCompletion()),
            )}>Retry completion</button
        >
      {:else if viewState.mutationRetry}<button
          disabled={blocked}
          onclick={() => void retryAction()}>Retry action</button
        >
      {:else if viewState.error && !failedCapture}
        {#if !compact || viewState.outcome !== 'capture-failed'}
          <button
            disabled={blocked}
            onclick={() => void retryFromPanel(() => controller.flush())}
            >Retry saving changes</button
          >
        {/if}
        <button disabled={blocked} onclick={() => submit(viewState.activeKey)}
          >Retry save</button
        >{/if}
    {/if}
  </section>
{/snippet}
<main
  inert={webSuspended}
  class:native-chrome={nativeChrome}
  class:workspace-starting={initialViewHidden}
  class:color-save-pending={viewState.operation === 'color' && !modal}
>
  <header class="app-header">
    <div class="native-controls-inset" aria-hidden="true"></div>
    <button
      class="toolbar-button"
      aria-label="Back"
      title="Back"
      disabled={navigationBlocked || !backVisit}
      data-unavailable={!backVisit ? '' : undefined}
      onclick={() => traverseHistory(-1)}><Icon name="back" /></button
    >
    <button
      class="toolbar-button"
      aria-label="Forward"
      title="Forward"
      disabled={navigationBlocked || !forwardVisit}
      data-unavailable={!forwardVisit ? '' : undefined}
      onclick={() => traverseHistory(1)}><Icon name="chevron" /></button
    >
    <h1 class="sr-only" title={destination}>{destination}</h1>
    <nav class="breadcrumbs" aria-label="Breadcrumbs">
      {#each crumbs as crumb, index}
        {#if index}<span class="breadcrumb-separator" aria-hidden="true">/</span
          >{/if}
        {#if crumb.location}
          <button
            aria-label={'Go to ' + crumb.label}
            aria-current={crumb.current ? 'page' : undefined}
            disabled={navigationBlocked}
            title={crumb.label}
            onclick={() =>
              void openTree(
                crumb.location!.itemId,
                undefined,
                crumb.location!.scope,
                true,
              )}>{crumb.label}</button
          >
        {:else}<span
            class="breadcrumb-omission"
            aria-label={crumb.label}
            title={crumb.label}>…</span
          >{/if}
      {/each}
    </nav>
    <div class="titlebar-drag" data-tauri-drag-region aria-hidden="true"></div>
    {#if viewState.loaded}<button
        class="toolbar-button"
        title={groupsOpen ? 'Hide open tabs' : 'Show open tabs'}
        aria-label={groupsOpen ? 'Hide open tabs' : 'Show open tabs'}
        aria-expanded={groupsOpen}
        aria-controls="workspace-groups"
        onclick={(event) => togglePanel('groups', event)}
        ><Icon name="list" /></button
      ><button
        class="details-toggle toolbar-button"
        bind:this={detailsToggle}
        aria-label={detailsOpen ? 'Hide Details' : 'Show Details'}
        title={detailsOpen ? 'Hide Details' : 'Show Details'}
        aria-expanded={detailsOpen}
        aria-controls="workspace-details"
        onclick={(event) => togglePanel('details', event)}
        ><Icon name="panel" /></button
      ><button
        class="toolbar-button help-toggle"
        data-indicator={helpIndicator?.tone}
        bind:this={helpToggle}
        title={helpIndicator
          ? helpAction + ' · ' + helpIndicator.description
          : helpAction}
        aria-label={helpAction}
        aria-describedby={helpIndicator ? 'help-status' : undefined}
        aria-expanded={helpOpen}
        aria-controls="workspace-help"
        onclick={(event) => togglePanel('help', event)}
        ><Icon name="help" /></button
      >
      {#if helpIndicator}<span class="sr-only" id="help-status"
          >{helpIndicator.description}</span
        >{/if}
    {/if}
  </header>
  {#if !viewState.loaded}
    <section
      aria-label="Library loading"
      class:workspace-load-error={viewState.error}
    >
      {#if viewState.error}
        <div role="alert">
          <h2>Couldn’t load your notes</h2>
          <p>{viewState.error}</p>
        </div>
        {#if !syncState.readOnlyRecovery}<button
            class="workspace-load-retry"
            bind:this={retryLoad}
            onclick={() => controller.start()}>Retry loading library</button
          >{/if}
      {:else}
        <p role="status">{viewState.status}</p>
      {/if}
      {#if sync && (syncState.overflow || syncState.copyConflict || syncState.copyResolved || syncActionActive)}
        <SyncStatus
          {sync}
          browserBackup={!!browserBackup}
          value={syncState}
          onactionchange={updateSyncAction}
          onmodalchange={(active) => (recoveryModal = active)}
          onrestorefocus={() => retryLoad?.focus()}
        />
      {/if}
    </section>
  {:else}
    <div
      class="workspace"
      class:details-open={detailsOpen}
      class:groups-open={groupsOpen}
      class:help-open={helpOpen}
    >
      <aside class="sidebar" aria-label="Editor navigation">
        <div class="sidebar-search">
          <label class="sr-only" for="search">Search saved notes</label>
          <Icon name="search" />
          <input
            id="search"
            type="search"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            placeholder="Search"
            bind:this={search}
            value={viewState.query}
            oninput={(event) => updateSearchQuery(event.currentTarget.value)}
            onblur={() => (pendingSearchTab = null)}
            onpointerdown={() => (pendingSearchTab = null)}
            onkeydown={searchKey}
            disabled={modal}
          />
          {#if showCommandHints}<span class="command-hint" aria-hidden="true"
              >{commandPrefix}/</span
            >{/if}
        </div>
        <div class="navigation-hint-anchor">
          <TreeSidebar
            presentation={hierarchy}
            showCommandHints={showCommandHints && !browserBackup}
            {commandPrefix}
            currentId={viewState.ownerId}
            live={viewState.location.scope === 'live'}
            disabled={navigationBlocked}
            onopen={(id) => void openTree(id)}
            dropTargetId={dragGuide?.edge === 'inside' ? dragGuide.id : null}
            ondragover={(event, id) => dragOver(event, id, 'inside')}
            ondragleave={(event, id) => leaveDropTarget(event, id, true)}
            ondrop={(event, id) => dropItem(event, id, 'inside')}
          />
          {#if showCommandHints && !browserBackup}<span
              class="command-hint home-command-hint"
              aria-hidden="true">{commandPrefix}1</span
            >{/if}
        </div>
        <div class="backup-actions">
          <button
            onclick={() => void openTree(null, undefined, 'trash')}
            aria-current={viewState.location.scope === 'trash'
              ? 'page'
              : undefined}
            disabled={navigationBlocked}><Icon name="trash" /> Trash</button
          >
          {#if browserBackup || desktopCatalogFiles}<BrowserBackupActions
              backup={(browserBackup ?? desktopCatalogFiles)!}
              blocked={backupActionsBlocked}
              onmodalchange={(open) => (backupRestoreOpen = open)}
              {controller}
            />{:else}<button
              onclick={() => controller.export()}
              disabled={operationBlocked}
              ><Icon name="upload" /> Export backup</button
            ><button
              onclick={() => controller.previewRestore()}
              disabled={operationBlocked}
              ><Icon name="download" /> Restore backup</button
            >{/if}
          <div
            class="workspace-history-actions"
            role="group"
            aria-label="Workspace history"
          >
            <button
              type="button"
              aria-label="Undo"
              bind:this={undoButton}
              onclick={() => void changeWorkspaceHistory('undo', true)}
              disabled={!undoAvailable || undoPending || operationBlocked}
              data-unavailable={!undoAvailable || undoPending ? '' : undefined}
              title={undoAvailable
                ? `Undo ${(keyboardOrder ? 'Reorder' : viewState.undoAction)?.toLowerCase()} (${commandLabel}+Z)`
                : 'Nothing to undo'}><Icon name="undo" /></button
            >
            <button
              type="button"
              aria-label="Redo"
              bind:this={redoButton}
              onclick={() => void changeWorkspaceHistory('redo', true)}
              disabled={!redoAvailable || undoPending || operationBlocked}
              data-unavailable={!redoAvailable || undoPending ? '' : undefined}
              title={redoAvailable
                ? `Redo ${viewState.redoAction?.toLowerCase()} (${commandLabel}+Shift+Z)`
                : 'Nothing to redo'}><Icon name="redo" /></button
            >
          </div>
        </div>
        <DiagnosticsPanel
          bind:this={diagnosticsPanel}
          focusHelp={() => helpToggle?.focus()}
          snapshot={savedSnapshot}
          generation={viewState.cacheGeneration}
          authenticated={authState.authenticated &&
            authState.phase === 'signed-in'}
          replyAddress={() => auth?.replyAddress?.()}
          blocked={operationBlocked && !diagnosticsOpen}
          onmodalchange={(v) => (diagnosticsOpen = v)}
        />
        {@render desktopUpdateFooter?.()}
        {#if webActions}<div class="auth-footer">
            {@render webActions()}
          </div>
        {/if}
        {#if billing && authState.authenticated}
          <StagingAccount
            bind:this={accountView}
            focusHelp={() => helpToggle?.focus()}
            {billing}
            {showAllowance}
            savedMarkdownBytes={usage?.localBytes}
            blocked={operationBlocked}
            onmodalchange={(open) => (billingOpen = open)}
          />
        {/if}
        {#if auth || !webActions}<div class="auth-footer">
            <button
              bind:this={authTrigger}
              disabled={!auth ||
                !authState.configured ||
                authState.phase === 'signing-out' ||
                operationBlocked}
              data-unavailable={!auth || !authState.configured ? '' : undefined}
              title={!auth || !authState.configured
                ? 'Sign in is not configured'
                : undefined}
              aria-describedby={!auth || !authState.configured
                ? 'auth-unavailable'
                : undefined}
              onclick={() => {
                if (
                  operationBlocked ||
                  !auth ||
                  !authState.configured ||
                  authState.phase === 'signing-out'
                )
                  return;
                if (authState.authenticated && !stagedSetup)
                  void auth.signOut();
                else auth.showSignIn();
              }}
              ><Icon name="account" />
              {stagedSetup
                ? 'Finish sync setup'
                : authState.authenticated
                  ? 'Sign out'
                  : (billing || catalogBuild) &&
                      !authState.registrationAvailable
                    ? 'Sign in'
                    : 'Sign in / sign up'}</button
            >
            {#if authState.phase === 'signing-out'}
              <p role="status">Signing out…</p>
            {/if}
            {#if signOutError && !authState.open}
              <p role="alert">{signOutError}</p>
              <button
                type="button"
                bind:this={signOutRetry}
                disabled={operationBlocked}
                onclick={() => void auth?.signOut()}>Retry sign out</button
              >
            {/if}
            {#if !auth || !authState.configured}<span
                id="auth-unavailable"
                class="auth-unavailable">Sign in is not configured.</span
              >{/if}
          </div>
        {/if}<ThemeSelector
          preference={appearance}
          onchange={onappearancechange}
        />
      </aside>
      <section class="notes-column" aria-label="Notes editor">
        <div class="stream-header">
          {#if showCommandHints}<span
              class="command-hint stream-command-hint"
              aria-hidden="true">{streamCommandHint}</span
            >{/if}
          {#if viewState.windowError && !searchQuery}
            <span role="alert">Could not load these notes.</span>
            <button
              disabled={blocked}
              onclick={(event) => void retryVisiblePage(event.currentTarget)}
              >Retry loading notes</button
            >
          {:else if viewState.searchPending}
            <span role="status">Searching saved notes…</span>
          {:else if viewState.searchError}
            <span role="status">{viewState.searchError}</span>
          {:else if searchResults}
            <span role="status"
              >{searchResults.total}
              {searchResults.total === 1 ? 'result' : 'results'} found · {visibleNotes.length}
              shown</span
            >
          {/if}
          {#if preparingMove}<span role="status"
              >Preparing move destinations…</span
            >{/if}
          {#if moveToast}
            {@const move = moveToast}
            {#key move}
              <MoveToast
                {move}
                hidden={modal || !!palette || webSuspended}
                canOpen={!openingMove &&
                  !navigationBlocked &&
                  validVisit(move.destination)}
                onopen={() => void openMoveDestination(move)}
                onexpire={() => {
                  if (moveToast === move) moveToast = null;
                }}
              />
            {/key}
          {/if}
        </div>
        <p
          class="sr-only"
          id="move-status"
          aria-live="polite"
          aria-atomic="true"
        >
          {#key viewState.moveConfirmation}{viewState.moveConfirmation
              ?.message}{/key}
        </p>
        <p
          class="sr-only"
          id="group-status"
          aria-live="polite"
          aria-atomic="true"
        >
          {#key viewState.groupFeedback}{viewState.groupFeedback?.message}{/key}
        </p>
        <p
          id="note-selection"
          class="sr-only"
          aria-live="polite"
          aria-atomic="true"
        >
          {#if selectedSearchIndex !== -1}
            {@const result = visibleNotes[selectedSearchIndex]}
            {#if !('unloaded' in result)}
              Result {selectedSearchIndex + 1} of {visibleNotes.length}.
              {itemLabel(result)}. {locationHierarchy.label(result.parentId)
                .text}.
            {/if}
          {:else if !viewState.searchPending}
            {mouseSelection.ids.length}
            {mouseSelection.ids.length === 1
              ? 'note selected'
              : 'notes selected'}
          {/if}
        </p>
        {#if viewState.query.trim() && visibleNotes.length}
          <span id="search-results-keys" hidden>
            Search results. Use Up and Down to select a result, and Enter to go
            to it.
          </span>
        {/if}
        <!-- The focusable region is the keyboard navigation surface; card selection has named controls. -->
        <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
        <section
          oncontextmenu={groupContextMenu}
          class="note-stream"
          class:windowed-stream={!!streamLayout}
          aria-label="Note stream"
          aria-busy={viewState.searchPending || undefined}
          aria-describedby={viewState.query.trim() && visibleNotes.length
            ? 'search-results-keys note-selection'
            : undefined}
          tabindex="0"
          bind:this={stream}
          use:observeStream
          onscroll={(event) => recordStreamScroll(event.currentTarget)}
          onkeydown={streamTab}
          onclick={(event) => void clearStreamSelection(event)}
        >
          {#each streamSlots as slot (slot.key)}
            {#if 'gap' in slot}
              <div class="stream-gap" style:height={`${slot.gap.height}px`}>
                <button
                  type="button"
                  data-gap-start={slot.gap.start}
                  data-gap-end={slot.gap.end - 1}
                  aria-label={`Show notes ${slot.gap.start + 1} through ${slot.gap.end}`}
                  onfocus={(event) =>
                    focusGap(
                      event.currentTarget,
                      event.relatedTarget,
                      slot.gap.start,
                      slot.gap.end,
                    )}
                  onclick={() => void visitGap(slot.gap.start)}
                ></button>
              </div>
            {:else if 'unloaded' in slot.entry}
              {@const ordinal = streamLayout?.indices.get(slot.entry.id)}
              {@const height =
                streamLayout && ordinal !== undefined
                  ? streamLayout.offset(ordinal + 1) -
                    streamLayout.offset(ordinal)
                  : rowEstimate}
              <div aria-hidden="true" style:height={`${height}px`}></div>
            {:else}
              {@const entry = slot.entry}
              {@const item = 'pending' in entry ? null : entry}
              <ItemCard
                {commandLabel}
                {observeCard}
                bind:this={
                  () => noteBodies.get(entry.id),
                  (card) => bindCard(entry.id, card)
                }
                item={entry}
                previews={savedSnapshot.window ? previews : undefined}
                matchedLine={matchedLines.get(entry.id)}
                reorderable={!viewState.query.trim()}
                reorderDisabled={operationBlocked ||
                  (keyboardOrder !== null &&
                    (!viewState.keyboardReorderIds?.includes(entry.id) ||
                      !!viewState.keyboardReorderError))}
                dragDisabled={keyboardOrder !== null}
                selectionDisabled={selectionBlocked}
                dropEdge={dragGuide?.id === entry.id &&
                dragGuide.edge !== 'inside'
                  ? dragGuide.edge
                  : null}
                ondragstart={(event) => startDrag(event, entry.id)}
                ondragend={clearDrag}
                ondragover={(event) => dragOver(event, entry.id)}
                ondragleave={(event) => leaveDropTarget(event, entry.id)}
                ondrop={(event) => dropItem(event, entry.id)}
                onmovekey={(event) => moveKey(event, entry.id)}
                selected={selectedIds.has(entry.id)}
                primary={selected === entry.id}
                permanent={scopes.get(entry.id) === 'trash'}
                editing={viewState.activeKey === entry.id}
                source={viewState.buffers[entry.id]?.source ?? entry.markdown}
                baseline={editHeights[entry.id]}
                states={editorStates}
                readOnly={editorReadOnly}
                allowPlainPreview={!viewState.catalogRecovery}
                disabled={blocked}
                expanded={expandedNotes[entry.id] ?? false}
                outsideSearch={viewState.activeKey === entry.id &&
                  !viewState.searchPending &&
                  !visibleOrdinals.has(entry.id)}
                location={item && viewState.query.trim()
                  ? locationHierarchy.label(item.parentId).text
                  : ''}
                onselect={(event) => cardClick(event, entry.id)}
                ondoubleclick={(event) => cardDoubleClick(event, entry.id)}
                onselectbutton={(event) => selectCard(event, entry.id)}
                onhandleselect={(event) => {
                  if (
                    primaryModifier(event) ||
                    event.shiftKey ||
                    !selectedIds.has(entry.id)
                  )
                    selectCard(event, entry.id);
                }}
                onselectionpointer={selectionPointer}
                onedit={() => !viewState.searchPending && void edit(entry.id)}
                ondelete={() =>
                  !viewState.searchPending && void remove(entry.id)}
                oncopy={() => !viewState.searchPending && void copy(entry.id)}
                oncopycode={(code) =>
                  !viewState.searchPending && void copyCode(code)}
                ondone={() => {
                  if (item && !viewState.searchPending)
                    void controller.setNoteDone(item.id, !item.done);
                }}
                onsource={(source) => controller.editContext(entry.id, source)}
                onsubmit={() => void submit(entry.id)}
                onfinish={() => void finishEdit()}
                onblur={() => !overflow && leaveEdit(entry.id)}
                onfocus={() => controller.retainEdit(entry.id)}
                oncontext={(fenced) => {
                  inlineFenced = fenced;
                  selectedEditingContext = { id: entry.id, fenced };
                }}
                onopen={(url) => !viewState.searchPending && void open(url)}
                onexpand={(expanded) => (expandedNotes[entry.id] = expanded)}
              />
            {/if}
          {/each}
          {#if !streamEntries.length && !viewState.searchPending && !viewState.searchError}<p
              class="empty-stream"
            >
              {viewState.query
                ? 'No saved notes match your search.'
                : 'Capture your first note below.'}
            </p>{/if}
        </section>
        <section
          class="composer"
          aria-label="Capture note"
          bind:offsetHeight={composerHeight}
        >
          <MarkdownEditor
            bind:this={composer}
            label="New note Markdown"
            contextKey={captureKey}
            states={editorStates}
            source={viewState.buffers[captureKey]?.source ?? ''}
            readOnly={editorReadOnly}
            onchange={(source) => controller.editContext(captureKey, source)}
            onsubmit={() => submit(captureKey)}
            oncancel={() => stream?.focus()}
            onup={capturePrevious}
            onleft={captureEmptyStream}
            oncontext={(fenced) => (captureFenced = fenced)}
          />
          <div class="composer-footer">
            <p class="hint">
              {#if captureFenced}
                Enter adds a code line · Move outside code to save
              {:else}
                <span
                  ><span class="sr-only">Enter saves</span><span
                    aria-hidden="true"><kbd>Enter</kbd> saves</span
                  ></span
                >
                ·
                <span
                  ><span class="sr-only">Shift Enter adds a line</span><span
                    aria-hidden="true"
                    ><span class="shortcut-keys"
                      ><kbd>Shift</kbd><kbd>Enter</kbd></span
                    > adds a line</span
                  ></span
                >
              {/if}
              ·
              <span
                ><span class="sr-only">Escape returns to notes</span><span
                  aria-hidden="true"><kbd>Esc</kbd> returns to notes</span
                ></span
              >
            </p>
            <div class="composer-toolbar">
              <!-- Forward label activation without moving the current editor selection. The native checkbox handles keyboard activation. -->
              <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
              <label
                class="paste-choice"
                onclick={(event) => {
                  if (
                    event.target === event.currentTarget &&
                    document.activeElement?.matches('.cm-content')
                  ) {
                    event.preventDefault();
                    event.currentTarget.control?.click();
                  }
                }}
                onpointerdown={(event) => {
                  if (document.activeElement?.matches('.cm-content'))
                    event.preventDefault();
                }}
              >
                <input
                  type="checkbox"
                  checked={keepFormatting}
                  onchange={(event) => {
                    keepFormatting = event.currentTarget.checked;
                    writePastePreference(keepFormatting);
                  }}
                />
                Keep formatting on paste
              </label>
              <button
                onclick={() => submit(captureKey)}
                disabled={blocked}
                aria-label="Save note"
                title={captureFenced ? 'Save note' : 'Save note (Enter)'}
                >➤</button
              >
            </div>
          </div>
        </section>
      </section>
      {#if groupsOpen}<NoteGroupsRail
          groups={noteGroups}
          items={navigationById}
          {scopes}
          collapsed={collapsedGroups}
          currentItemId={viewState.location.itemId}
          selectedId={selected}
          {blocked}
          ontogglesection={toggleSection}
          onopenitem={visitGroupItem}
          onremoveitem={(groupId, itemId) =>
            controller.changeGroups({
              type: 'setGroupMembership',
              groupId,
              itemIds: [itemId],
              present: false,
            })}
          {commandLabel}
          {commandKey}
          epoch={workspaceEpoch}
          onmovemembership={(command) => controller.changeGroups(command)}
          oncreategroup={() => pickGroup([], true)}
          onmovegroup={shiftGroup}
          ondeletegroup={deleteNoteGroup}
        />{/if}
      <div
        class="details-pane"
        class:open={detailsOpen}
        bind:this={detailsPane}
      >
        <aside
          id="workspace-details"
          class="details-rail"
          bind:this={detailsRail}
          tabindex="-1"
          class:open={detailsOpen}
          hidden={!detailsOpen}
          aria-label="Note details"
        >
          <h2>Details and shortcuts</h2>
          <p>
            {visibleNotes.length}
            {visibleNotes.length === 1 ? 'note' : 'notes'}
          </p>
          <div class="details-selection">
            <div class="details-created">
              {#if selectedNote}
                {@const created = timestampPresentation(
                  selectedNote.createdAt,
                  'created',
                )}
                <span>Created</span>
                {#if created.lines}
                  <time datetime={created.datetime}>
                    <span>{created.lines.date}</span>
                    <span>{created.lines.time}</span>
                  </time>
                {:else}
                  <span>{created.label}</span>
                {/if}
              {:else}
                <span>Select a note to see its details.</span>
              {/if}
            </div>
            <div class="details-color-slot">
              {#if selectedNote}
                {@const color = selectedNote.color}
                <button
                  class="details-color"
                  aria-haspopup="dialog"
                  onclick={(event) => openPalette(event.currentTarget)}
                  disabled={blocked}
                >
                  <span
                    class="details-swatch"
                    class:uncolored={!color}
                    style:background-color={color
                      ? markerColors[color]
                      : undefined}
                    aria-hidden="true"
                  ></span>
                  <span
                    >{color
                      ? color[0].toUpperCase() + color.slice(1)
                      : 'No color'}</span
                  >
                  <span class="details-color-action">Assign color</span>
                  <Icon name="chevron" />
                </button>
              {/if}
            </div>
          </div>
          {#if viewState.query.trim()}<p>
              Open the containing tree to reorder search results.
            </p>{/if}
          {#if viewState.location.scope === 'trash'}
            <section aria-label="Trash details">
              <h2>Trash</h2>
              <p>
                Automatic cleanup permanently deletes eligible notes after more
                than 180 days in Trash. A tree stays while a younger descendant
                remains.
              </p>
              <p>
                {#if browserBackup}
                  Scratchtree checks Trash when the web editor opens.
                {:else}
                  Scratchtree checks Trash at startup for a library that has
                  never been connected to sync. Synced Trash is checked daily at
                  midnight UTC when scheduled cleanup is configured.
                {/if}
              </p>
              <p>
                Deleting here permanently removes the note and its children,
                with no Undo.
              </p>
              {#if deletionRoot}{@const deleted = timestampPresentation(
                  deletionRoot.deletedAt!,
                  'full',
                )}
                <p>
                  {selectedNote && selectedNote.id !== deletionRoot.id
                    ? `Inherited from ${itemLabel(deletionRoot)} · Deleted`
                    : 'Deleted'}
                  <time datetime={deleted.datetime}>{deleted.label}</time>
                </p>
              {/if}
              {#if selectedNote && scopes.get(selectedNote.id) === 'trash'}
                <button
                  onclick={() => void restoreSelected()}
                  disabled={blocked}>Restore note</button
                >
                <p>
                  {selectedNote.deletedAt === null
                    ? 'Restore this note and its children to Root.'
                    : 'Restore to its remembered live parent, or Root if unavailable.'}
                </p>
              {/if}
            </section>
          {/if}
          <div class="group-shortcuts">
            <button
              disabled={blocked || !groupTargets.length}
              onclick={() => toggleFavorite(groupTargets)}
              >{groupTargets.length &&
              groupTargets.every((id) => favoriteIds.has(id))
                ? 'Remove from Favorites'
                : 'Add to Favorites'} <kbd>F</kbd></button
            >
            <button
              disabled={blocked || !groupTargets.length}
              onclick={() => pickGroup(groupTargets)}
              >Add to group… <kbd>G</kbd></button
            >
          </div>
          <div class="shortcut-list" aria-label="Keyboard shortcuts">
            {#if !browserBackup}<div>
                <span>Write a note in selection</span><span
                  class="shortcut-keys"
                  ><kbd>{commandGlyph}</kbd><kbd>N</kbd></span
                >
              </div>
              <div>
                <span>Root</span><span class="shortcut-keys"
                  ><kbd>{commandGlyph}</kbd><kbd>1</kbd></span
                >
              </div>{/if}
            <div>
              <span>Bold / Italic</span><span class="shortcut-keys"
                ><kbd>{commandGlyph}</kbd><kbd>B</kbd><span>/</span><kbd
                  >{commandGlyph}</kbd
                ><kbd>I</kbd></span
              >
            </div>
            <div><span>Write a note</span><kbd>Space</kbd></div>
            <div>
              <span aria-hidden="true">Search</span><span class="sr-only"
                >{browserBackup
                  ? 'Search saved notes'
                  : `Search: ${commandLabel} slash, ${commandLabel} F, or slash`}</span
              ><span class="shortcut-keys" aria-hidden="true"
                ><kbd>{commandGlyph}</kbd><kbd>/</kbd><span aria-hidden="true"
                  >/</span
                ><kbd>/</kbd></span
              >
            </div>
            <div>
              <span aria-hidden="true">Select note</span><span class="sr-only"
                >Select note: up or down arrow</span
              ><span class="shortcut-keys" aria-hidden="true"
                ><kbd>↑</kbd><kbd>↓</kbd></span
              >
            </div>
            <div>
              <span>Extend selection</span><span class="shortcut-keys"
                ><kbd>Shift</kbd><kbd>↑</kbd><kbd>↓</kbd></span
              >
            </div>
            <div><span>Expand / Collapse selected notes</span><kbd>V</kbd></div>
            <div>
              <span>Edit note</span><kbd>E</kbd>
            </div>
            <div>
              <span>Copy notes</span><span class="shortcut-keys"
                ><kbd>C</kbd> or <kbd>{commandGlyph}</kbd><kbd>C</kbd></span
              >
            </div>
            <div>
              <span>Paste plain text</span><span class="shortcut-keys"
                ><kbd>{commandGlyph}</kbd><kbd>Shift</kbd><kbd>V</kbd></span
              >
            </div>
            <div><span>Mark done / not done</span><kbd>X</kbd></div>
            <div><span>Assign color</span><kbd>L</kbd></div>
            <div><span>Move selected notes</span><kbd>M</kbd></div>
            <div>
              <span aria-hidden="true">Reorder siblings</span><span
                class="sr-only"
                >Reorder siblings: {commandLabel} Up or {commandLabel} Down</span
              ><span class="shortcut-keys" aria-hidden="true"
                ><kbd>{commandGlyph}</kbd><kbd>↑</kbd><kbd>↓</kbd></span
              >
            </div>
            <div>
              <span aria-hidden="true"
                >{viewState.location.scope === 'trash'
                  ? 'Permanently delete selected'
                  : 'Delete selected'}</span
              ><span class="sr-only"
                >{viewState.location.scope === 'trash'
                  ? `Permanently delete selected: ${commandLabel} Backspace`
                  : `Delete selected: ${commandLabel} Backspace`}</span
              ><span class="shortcut-keys" aria-hidden="true"
                ><kbd>{commandGlyph}</kbd><kbd>⌫</kbd></span
              >
            </div>
            <div>
              <span aria-hidden="true">Undo</span><span class="sr-only"
                >Workspace Undo outside text editing: {commandLabel} Z</span
              ><span class="shortcut-keys" aria-hidden="true"
                ><kbd>{commandGlyph}</kbd><kbd>Z</kbd></span
              >
            </div>
            <div>
              <span aria-hidden="true">Redo</span><span class="sr-only"
                >Workspace Redo outside text editing: {commandLabel} Shift Z</span
              ><span class="shortcut-keys" aria-hidden="true"
                ><kbd>{commandGlyph}</kbd><kbd>Shift</kbd><kbd>Z</kbd></span
              >
            </div>
          </div>
          {#if activeNote || (selectedNote && selectedEditingContext?.id === selectedNote.id)}<p
              class="inline-hint"
              aria-label="Inline editing keys"
            >
              <strong
                >{activeNote
                  ? 'Editing shortcuts'
                  : 'Selected note editing'}</strong
              ><br />
              {(activeNote ? inlineFenced : selectedEditingContext?.fenced)
                ? 'Enter adds a code line · Move outside code to finish editing'
                : 'Enter finishes editing · Shift Enter adds a line'}
            </p>{/if}
        </aside>
        {@render feedback(!detailsOpen)}
      </div>
      <HelpPanel
        bind:this={helpPanel}
        visible={helpOpen}
        onstorage={storageView
          ? (source) => storageView?.show(source)
          : undefined}
        onaccount={accountView
          ? (source) => accountView?.show(source)
          : undefined}
        blocked={operationBlocked}
        onopen={(source, target) => diagnosticsPanel?.open(source, target)}
      >
        {#snippet footer()}
          {#if storageView && showAllowance}
            <StorageNotice
              bind:this={storageNotice}
              {storage}
              localKnown={!!usage}
              scope={syncState.scope}
              blocked={operationBlocked}
              focusHelp={() => helpToggle?.focus()}
              onstorage={(source) => storageView?.show(source)}
            />
          {/if}
        {/snippet}
      </HelpPanel>
    </div>
    {#if showStorage}
      <StorageView
        bind:this={storageView}
        focusHelp={() => helpToggle?.focus()}
        {storage}
        {localCatalog}
        {showAllowance}
        localKnown={!!usage}
        trashKnown={!!usage && !!measured?.withTrash}
        blocked={operationBlocked && !storageOpen}
        onmodalchange={(open) => (storageOpen = open)}
      />
    {/if}
    {#if viewState.preview}<section
        class="confirmation"
        aria-label="Replace library?"
      >
        <h2>Replace library?</h2>
        <p>
          {viewState.preview.notes}
          {viewState.preview.notes === 1 ? 'note' : 'notes'}, including
          {viewState.preview.trees}
          {viewState.preview.trees === 1 ? 'tree' : 'trees'}, and
          {viewState.preview.drafts}
          {viewState.preview.drafts === 1 ? 'draft' : 'drafts'}.
        </p>
        <p id="restore-library-warning">{viewState.preview.warning}</p>
        <button
          use:focusChoice
          aria-describedby="restore-library-warning"
          onclick={async () => {
            await controller.restore(false);
            await tick();
            composer?.focus();
          }}
          disabled={viewState.operation !== null}>Cancel restore</button
        ><button
          aria-describedby="restore-library-warning"
          onclick={async () => {
            if (await controller.restore(true)) {
              selectedEditingContext = null;
              expandedNotes = {};
              editHeights = {};
              moveSearch.clear();
              workspaceEpoch++;
              navigation.reset(controller.state.location);
              historyRevision++;
              setSelected('');
              editorStates = new Map();
              await tick();
              selection.clear();
              composer?.focus();
            }
          }}
          disabled={viewState.operation !== null}>Replace library</button
        >
      </section>{/if}
    {#each palette ? [palette] : [] as session (session.session)}
      {@const target = savedSnapshot.items.find((x) => x.id === session.id)}
      {#if target}<ColorPalette
          anchor={session.anchor}
          color={target.color}
          disabled={session.pending || blocked}
          error={session.error}
          onchoose={chooseColor}
          onclose={(returnFocus) => closePalette(returnFocus, session.session)}
        />{/if}
    {/each}
    {#if closeFailed}<section
        data-close-recovery
        class="confirmation"
        aria-labelledby="close-failure-heading"
      >
        <h2 id="close-failure-heading">
          Could not {linuxDesktop ? 'close' : 'hide'} window
        </h2>
        <p>
          {#if linuxDesktop}
            Your notes and drafts are still here. Retry saving and closing, or
            keep the window open.
          {:else}
            Your notes and drafts are still here. Retry saving and hiding, or
            keep the window open. If you hide without saving, unsaved input
            stays in memory until you quit.
          {/if}
        </p>
        <button use:focusChoice onclick={retryClose}
          >Retry and {linuxDesktop ? 'close' : 'hide'}</button
        ><button onclick={dismissCloseFailure}>Keep window open</button>
        {#if !linuxDesktop}<button onclick={hideWithoutSaving}
            >Hide without saving</button
          >{/if}
      </section>{/if}
  {/if}
</main>
{#if groupMenu}
  {#key groupMenu}<NoteGroupsMenu
      x={groupMenu.x}
      y={groupMenu.y}
      count={groupMenu.ids.length}
      allFavorites={groupMenu.ids.every((id) => favoriteIds.has(id))}
      onclose={closeGroupMenu}
      onfavorite={() => {
        const ids = groupMenu!.ids;
        closeGroupMenu(true);
        toggleFavorite(ids);
      }}
      onaddtogroup={() => pickGroup(groupMenu!.ids, false, stream ?? null)}
    />{/key}
{/if}
{#if groupPicker}
  <NoteGroupsPicker
    groups={noteGroups}
    itemIds={groupPicker.ids}
    createOnly={groupPicker.createOnly}
    pending={groupPicker.pending}
    error={groupPicker.error}
    locked={!!groupPicker.retry}
    onretry={retryGroupChoice}
    onclose={closeGroupPicker}
    onadd={(id) => submitGroupChoice({ groupId: id })}
    oncreate={(name) => submitGroupChoice({ name })}
  />
{/if}

{#if overflow}
  <PasteLimitDialog text={overflow.text} onclose={closeOverflow} />
{/if}

{#if moveSession}
  <MoveDialog
    searchDestinations={moveSession.search}
    destinations={moveSession.destinations}
    count={moveSession.ids.length}
    pending={moveSession.pending}
    error={moveSession.error}
    locked={!!moveSession.request}
    onconfirm={confirmMove}
    oncancel={cancelMove}
  />
{/if}

{#if auth && authState.open}<SignInDialog
    supportFallback={linuxDesktop}
    browser={!!browserBackup}
    catalog={catalogBuild}
    staged={!!billing || catalogBuild}
    {auth}
    value={authState}
    native={nativeChrome}
    setupRestart={syncState.setupRestart}
    onrestartsetup={sync?.restartSetup
      ? () => void sync?.restartSetup?.()
      : undefined}
  />{/if}

<style>
  .windowed-stream {
    overflow-anchor: none;
  }
  .stream-gap {
    position: relative;
  }
  .stream-gap button {
    position: absolute;
    inset: 0 auto auto 0;
  }
  .stream-gap button:focus::before {
    content: attr(aria-label);
    user-select: none;
  }
  .stream-gap button:not(:focus) {
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    border: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
