import {
  checkOverflowRows,
  checkOverflowView,
  preflightOverflow,
  priorCorrections,
  retirePriorCorrections,
} from './overflow';
import { sameProjection, sameSharedView } from './shared-view';
import { LOCAL_INPUT_PREFIX } from './local-capture';
import {
  groupHistorySuccessors,
  groupOutcomeMatches,
  membershipSuccessors,
} from './group-metadata';
import { uuid } from '../domain/validation';
import { utf8Bytes } from '../domain/utf8';
import {
  canonicalJson,
  digest,
  preservePendingIntent,
  orderedIntents,
  historyOperationId,
  metadataTarget,
  type IntentCommand,
  type PendingIntent,
} from './intents';
import { structuralItems } from '../domain/items';
import {
  historyDestination,
  historyMatches,
} from '../domain/workspace-history';
import { liveQuery } from 'dexie';
import { refreshCredentials } from './account-token';
import type { ScratchtreeDatabase } from './database';
import type { DexieRepository } from './repository';
import { LibraryCapacityError } from './backup';
import type { BackupFiles } from '../platform/backup-files';
import {
  OverflowReviewError,
  type OverflowSelection,
  type SyncPort,
  type SyncState,
} from './service-types';
import {
  classifyOutcome,
  ConfirmationInterrupted,
  ConfirmationResponseError,
  witnessMatches,
  readRemoteRow,
  readRemoteOutcome,
  readRemoteEpochRows,
  readRemoteLibrary,
  readRemoteEpoch,
  type SharedEnvelope,
  type RemoteLibrary,
} from './confirmation';
import {
  rawRecovery,
  RAW_BUFFER_PREFIX,
  ordinaryRecovery,
  resolveIntent,
  cleanupResolvedWitness,
  recoveryChunks,
  type RawBuffer,
} from './recovery';
type Publish = (value: Partial<SyncState>) => void;
type Trigger = 'automatic' | 'retry' | 'setup';
const inBackground = () =>
  typeof document !== 'undefined' && (document.hidden || !document.hasFocus());
const OFFLINE_ASSESSMENT_MS = 1500;
const OFFLINE_RECHECK_MS = 30000;
const INCOMING_GRACE_MS = 10000;
const RECEIPT_GRACE_MS = 10000;
const MAX_STRUCTURE_RECEIPTS = 10;
const MAX_METADATA_RECEIPTS = 8;
const structureDigest = (view: RemoteLibrary) =>
  digest(structuralItems({ items: view.items, drafts: [], undoDeleteIds: [] }));

function metadataMatches(command: IntentCommand, remote: RemoteLibrary) {
  switch (command.kind) {
    case 'changeGroups':
      return groupOutcomeMatches(remote, command.command);
    case 'setItemColor':
      return (
        remote.items.find((item) => item.id === command.id)?.color ===
        command.color
      );
    case 'setItemDone':
      return (
        remote.items.find((item) => item.id === command.id)?.done ===
        command.done
      );
    case 'setItemsDone': {
      const done = new Map(remote.items.map((item) => [item.id, item.done]));
      return command.ids.every((id) => done.get(id) === command.done);
    }
    default:
      return false;
  }
}

/** Find a short exact chain of subsequent local structural writes. Net-neutral
 * cycles do not need to be part of the proof of the final structure. */
function structuralSuccessors(
  current: PendingIntent,
  pending: readonly PendingIntent[],
  remote: string,
): PendingIntent[] | undefined {
  const after = current.expected.structure?.after;
  if (!after) return;
  const paths = new Map<string, PendingIntent[]>([[after, []]]);
  for (const next of pending) {
    const structure = next.expected.structure;
    if (
      !structure ||
      next.sequence <= current.sequence ||
      next.epoch !== current.epoch
    )
      continue;
    const prior = paths.get(structure.before);
    const known = paths.get(structure.after);
    if (
      prior &&
      prior.length < MAX_STRUCTURE_RECEIPTS &&
      (!known || prior.length + 1 < known.length)
    )
      paths.set(structure.after, [...prior, next]);
  }
  const chain = paths.get(remote);
  if (chain?.length) return chain;
}

export interface SyncEngineOptions {
  overflowDatabaseUrl?: () => string;
  db: ScratchtreeDatabase;
  repository: DexieRepository;
  files: BackupFiles;
  peerBuffers?: () => Promise<RawBuffer[]>;
  serialize: <T>(work: () => Promise<T>) => Promise<T>;
  onInvalidation: () => void | Promise<void>;
  /** True only after the local controller adopted a fully validated view. */
  refreshLocal?: () => Promise<boolean>;
  confirmServer?: boolean;
  pullOnResume?: () => Promise<void>;
  beforeUpToDate?: (
    epoch: string,
    signal: AbortSignal,
  ) => Promise<void> | undefined;
  fetch?: typeof fetch;
  now?: () => number;
  turnTimeoutMs?: number;
}
/** Session owns credentials, transport, the shared lifecycle queue, and database lifetime. */
export class SyncEngine implements SyncPort {
  private state: SyncState = {
    state: 'local-only',
    lastConfirmed: null,
    detail: null,
    recoveries: 0,
  };
  private listeners = new Set<(state: SyncState) => void>();
  private subscriptions: (() => void)[] = [];
  private closed = false;
  private scheduled = false;
  private rerun = false;
  private connectionRevision = 0;
  private reconnecting = false;
  private resumes = 0;
  private pullQueued = false;
  private attemptedExpiry?: number;
  private offlineTimer?: ReturnType<typeof setTimeout>;
  private receiptTimer?: ReturnType<typeof setTimeout>;
  private deliveryTimer?: ReturnType<typeof setTimeout>;
  private started = false;
  // These rows are owned by the engine. Proof updates replace rows without
  // mutating the last confirmed view.
  private baseline: SharedEnvelope | null = null;
  private active: AbortController | null = null;
  private generation = 0;
  private scanAfter = 0;
  private cleanupAfter = '';
  constructor(private options: SyncEngineOptions) {
    if (options.db.cloudEnabled) this.state.state = 'syncing';
  }
  subscribe(listener: (s: SyncState) => void) {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private clearWait() {
    clearTimeout(this.receiptTimer);
    this.receiptTimer = undefined;
  }
  private patch(value: Partial<SyncState>) {
    if (this.closed) return;
    if (value.state && value.state !== 'offline') {
      clearTimeout(this.offlineTimer);
      this.offlineTimer = undefined;
    }
    if (value.state && value.state !== 'syncing') {
      clearTimeout(this.deliveryTimer);
      this.deliveryTimer = undefined;
    }
    if (value.state) {
      // Never carry an old warning across a new check or confirmation.
      value = {
        issue: undefined,
        quiet: undefined,
        attempt: undefined,
        ...value,
      };
      if (value.state !== 'syncing' && value.issue !== 'syncWaiting')
        this.clearWait();
      if (value.state === 'up-to-date' || value.state === 'local-only')
        value.pending = false;
    }
    this.state = {
      ...this.state,
      conflict: undefined,
      incoming: undefined,
      ...value,
    };
    for (const listener of this.listeners) listener(this.state);
  }
  start() {
    if (this.started || this.closed) return;
    this.started = true;
    const local =
      !this.options.db.cloudEnabled && this.options.refreshLocal
        ? this.localObserver(this.options.refreshLocal)
        : null;
    this.subscriptions.push(
      this.options.repository.subscribeInvalidation(() => {
        if (local) return local(true);
        this.invalidate();
        this.schedule();
      }),
    );
    // Observe primary key ranges without copying draft bodies or journal
    // payloads. A write to an existing key must invalidate even at equal size.
    const changes = liveQuery(() =>
      Promise.all([
        this.options.db.pending.count(),
        this.options.db.recovery.count(),
        this.options.db.drafts.count(),
        this.options.db.undo.count(),
        this.options.db.device
          .where('key')
          .startsWith(RAW_BUFFER_PREFIX)
          .count(),
      ]),
    ).subscribe({
      next: () => (local ? local(false) : this.schedule()),
      error: () =>
        this.patch({
          state: 'needs-sync',
          detail: 'Local sync state needs retry.',
        }),
    });
    this.subscriptions.push(() => changes.unsubscribe());
    if (this.options.db.cloudEnabled) {
      if (typeof window !== 'undefined') {
        // A window can receive both focus and visibility events on return.
        // Blur or hide cancels a queued pull and permits a new one, even
        // while an older pull is finishing on the session lifecycle queue.
        let arrival: object | 'offline' | undefined;
        let renewing: object | undefined;
        const leave = () => {
          arrival = undefined;
          this.pullQueued = false;
        };
        // The browser's offline event and the SDK rejection can arrive in
        // either order, and connectivity may already be back at settlement.
        const recordInterruption = () => {
          if (!navigator.onLine && renewing) {
            this.attemptedExpiry = undefined;
            if (arrival === renewing) arrival = 'offline';
          }
        };
        const recheckQuiet = () => {
          if (this.state.state === 'offline' || this.state.quiet)
            this.schedule();
        };
        const resume = () => {
          if (inBackground()) return leave();
          this.resumes++;
          const pull = this.options.pullOnResume;
          const reconnect = arrival === 'offline' && navigator.onLine;
          if (pull && (!arrival || reconnect)) {
            const current = (arrival = {});
            let checkingConnection = reconnect;
            this.pullQueued = true;
            void this.options
              .serialize(async () => {
                if (this.closed || arrival !== current) return;
                this.pullQueued = false;
                if (inBackground()) return;
                if (navigator.onLine === false) {
                  arrival = 'offline';
                  recheckQuiet();
                  return;
                }
                // A background check can be ahead of this pull on the queue.
                // Recheck even if the SDK emits no event or focus leaves mid-pull.
                const user = this.options.db.cloud.currentUser.getValue();
                const expiry = user.accessTokenExpiration?.getTime();
                if (
                  expiry !== undefined &&
                  expiry <= (this.options.now?.() ?? Date.now())
                ) {
                  checkingConnection = true;
                  this.attemptedExpiry = expiry;
                  renewing = current;
                }
                // Confirmation uses the same queue, so this check runs
                // after the bounded pull, including when it rejects.
                if (checkingConnection) this.checkConnection();
                else recheckQuiet();
                try {
                  await pull();
                } finally {
                  recordInterruption();
                  renewing = undefined;
                }
              })
              .catch(() => {
                if (
                  !checkingConnection &&
                  !this.closed &&
                  arrival === current &&
                  !inBackground()
                )
                  this.checkConnection();
              });
          } else if (!pull) recheckQuiet();
        };
        const networkChanged = () => {
          recordInterruption();
          if (arrival === 'offline' && navigator.onLine && !inBackground())
            return resume();
          this.checkConnection();
        };
        window.addEventListener('blur', leave);
        window.addEventListener('focus', resume);
        document.addEventListener('visibilitychange', resume);
        window.addEventListener('offline', networkChanged);
        window.addEventListener('online', networkChanged);
        this.subscriptions.push(() => {
          window.removeEventListener('blur', leave);
          window.removeEventListener('focus', resume);
          document.removeEventListener('visibilitychange', resume);
          window.removeEventListener('offline', networkChanged);
          window.removeEventListener('online', networkChanged);
        });
      }
      const a = this.options.db.cloud.events.syncComplete.subscribe(() =>
        this.schedule(),
      );
      const b = this.options.db.cloud.syncState.subscribe(() =>
        this.schedule(),
      );
      let disconnected = false;
      const c = this.options.db.cloud.webSocketStatus.subscribe((status) => {
        if (status === 'error' || status === 'disconnected')
          disconnected = true;
        if (status === 'connected' && disconnected) {
          disconnected = false;
          this.checkConnection();
        } else this.schedule();
      });
      this.subscriptions.push(
        () => a.unsubscribe(),
        () => b.unsubscribe(),
        () => c.unsubscribe(),
      );
    }
    if (local) this.observeLocalInputs();
    else this.schedule();
  }
  // A peer may stop after reserving its input, without changing any note.
  // Keep ordinary in-flight saves quiet. A recovery count change alone must
  // never mark a failed adoption healthy or enqueue another full read.
  private observeLocalInputs() {
    const { db } = this.options;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = liveQuery(() =>
      db.transaction('r', [db.recovery, db.device], async () => {
        const held = await db.device
          .where('key')
          .startsWith(LOCAL_INPUT_PREFIX)
          .count();
        return { held, total: held + (await db.recovery.count()) };
      }),
    ).subscribe({
      next: ({ held, total }) => {
        clearTimeout(timer);
        const show = () => {
          if (!this.closed && this.state.recoveries !== total) {
            this.state = { ...this.state, recoveries: total };
            for (const listener of this.listeners) listener(this.state);
          }
        };
        if (held) timer = setTimeout(show, 500);
        else show();
      },
      error: () =>
        this.patch({
          state: 'needs-sync',
          detail: 'Local sync state needs retry.',
        }),
    });
    this.subscriptions.push(() => {
      clearTimeout(timer);
      observer.unsubscribe();
    });
  }
  // The plain local controller validates the entire envelope when it
  // refreshes. Both subscriptions can fire for the same commit. Combine them
  // into one refresh and keep changes during that read for the next turn.
  // Device-only changes or a failed refresh still need the full assessment.
  private beforeFirstRead?: () => Promise<void>;
  async loadWorkspace() {
    const setup = this.beforeFirstRead;
    this.beforeFirstRead = undefined;
    if (!setup) return this.options.repository.loadWorkspace();
    await setup();
    try {
      const snapshot = await this.options.repository.loadWorkspace();
      void this.publishLocalCount().catch(() => this.schedule());
      return snapshot;
    } catch (error) {
      this.schedule();
      throw error;
    }
  }
  private async publishLocalCount() {
    const { db } = this.options;
    const recoveries =
      (await db.recovery.count()) +
      (await db.device.where('key').startsWith(LOCAL_INPUT_PREFIX).count());
    if (!this.closed)
      this.patch({
        state: 'local-only',
        recoveries,
        detail: null,
        overflow: undefined,
      });
  }
  private localObserver(refresh: () => Promise<boolean>) {
    let sawDevice = false,
      sawShared = false;
    let ready!: () => void;
    const observed = new Promise<void>((resolve) => (ready = resolve));
    // Establish observation before the first full read. Only notifications
    // already seen at the start of that read are covered by its validation.
    // A slow or failed subscription cannot keep the library from opening.
    this.beforeFirstRead = async () => {
      let fallback: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        observed,
        new Promise<void>((resolve) => {
          fallback = setTimeout(resolve, 100);
        }),
      ]);
      clearTimeout(fallback);
      clearTimeout(timer);
      timer = undefined;
      requested = shared = false;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = false,
      requested = false,
      shared = false;
    const flush = async () => {
      timer = undefined;
      if (this.closed) return;
      const adopt = shared;
      shared = requested = false;
      active = true;
      try {
        if (!adopt || !(await refresh())) {
          this.schedule();
          return;
        }
        await this.publishLocalCount();
      } catch {
        this.schedule();
      } finally {
        active = false;
        if (requested) notify(false);
      }
    };
    const notify = (library: boolean) => {
      if (this.closed) return;
      if (library) sawShared = true;
      else sawDevice = true;
      if (sawDevice && sawShared) ready();
      requested = true;
      shared ||= library;
      if (!active && timer === undefined)
        timer = setTimeout(() => void flush(), 16);
    };
    this.subscriptions.push(() => clearTimeout(timer));
    return notify;
  }
  // A library epoch survives ordinary edits on other devices. After an
  // interruption, require a fresh shared view even if no writes are queued.
  private checkConnection() {
    this.connectionRevision++;
    this.reconnecting = true;
    this.baseline = null;
    this.schedule();
  }
  private invalidate() {
    if (this.closed) return;
    try {
      void Promise.resolve(this.options.onInvalidation()).catch(() =>
        this.patch({ state: 'needs-sync', detail: 'Remote notes need retry.' }),
      );
    } catch {
      this.patch({ state: 'needs-sync', detail: 'Remote notes need retry.' });
    }
  }
  private schedule() {
    if (this.closed) return;
    if (this.scheduled) {
      this.rerun = true;
      return;
    }
    this.scheduled = true;
    let more = false;
    void this.options
      .serialize(() => {
        // This turn observes all events queued before it starts, including
        // SDK status changes during a foreground pull. Only later events
        // need another confirmation.
        this.rerun = false;
        return this.confirm('automatic');
      })
      .then((value) => {
        more = value;
      })
      .catch(() =>
        this.patch({
          state: 'needs-sync',
          detail: 'Server confirmation needs retry.',
        }),
      )
      .finally(() => {
        this.scheduled = false;
        if (!this.closed && (more || this.rerun)) this.schedule();
      });
  }
  close() {
    this.closed = true;
    this.clearWait();
    clearTimeout(this.offlineTimer);
    clearTimeout(this.deliveryTimer);
    this.generation++;
    this.active?.abort();
    this.rerun = false;
    for (const unsubscribe of this.subscriptions) unsubscribe();
    this.subscriptions = [];
    this.listeners.clear();
  }
  retry(trigger: 'retry' | 'setup' = 'retry') {
    return this.options
      .serialize(() => this.confirm(trigger))
      .then((more) => {
        if (more) this.schedule();
      });
  }
  private async confirm(trigger: Trigger): Promise<boolean> {
    if (this.closed) return false;
    const controller = new AbortController(),
      generation = ++this.generation;
    this.active = controller;
    const attempt = { manual: trigger === 'retry' };
    const epoch = this.options.repository.viewEpoch;
    // A library can be replaced during a network read. Only this turn's
    // results carry its identity, never unrelated invalidation callbacks.
    const publish: Publish = (value) => {
      if (epoch !== this.options.repository.viewEpoch) {
        if (this.started) this.schedule();
        return;
      }
      this.patch(
        value.state === 'needs-sync' || value.lastConfirmed != null
          ? { ...value, attempt }
          : value,
      );
    };
    const duration = Math.min(
      10000,
      Math.max(1, this.options.turnTimeoutMs ?? 10000),
    );
    const timer = setTimeout(() => controller.abort(), duration);
    try {
      const more = await this.confirmTurn(controller.signal, trigger, publish);
      if (more === 'handled') return false;
      if (controller.signal.aborted && !this.closed) {
        publish({
          state: 'needs-sync',
          issue: 'syncTimeout',
          detail: 'Server confirmation timed out. Your work is retained.',
        });
        return false;
      }
      return (
        !controller.signal.aborted &&
        !this.closed &&
        generation === this.generation &&
        more === true
      );
    } catch {
      if (!this.closed)
        publish({
          state: 'needs-sync',
          detail: 'Server confirmation needs retry. Your work is retained.',
        });
      return false;
    } finally {
      clearTimeout(timer);
      if (this.active === controller) {
        this.active = null;
      }
    }
  }
  private async confirmTurn(
    signal: AbortSignal,
    trigger: Trigger,
    publish: Publish,
  ) {
    const resumes = this.resumes;
    const background = inBackground();
    const quiet = () =>
      trigger === 'automatic' && (background || inBackground());
    const connection = this.connectionRevision;
    const wasOffline = this.state.state === 'offline';
    const { db, repository } = this.options;
    if (this.closed) return;
    const recoveries =
      (await db.recovery.count()) +
      (db.cloudEnabled
        ? 0
        : await db.device.where('key').startsWith(LOCAL_INPUT_PREFIX).count());
    const local = await this.confirmableView(publish);
    if (!local) return false;
    if (this.closed || signal.aborted) return false;
    if (!db.cloudEnabled) {
      publish({ state: 'local-only', detail: null, recoveries });
      return;
    }
    // The writable startup cache still needs local validation. The automatic
    // binding owns server confirmation once transport is ready.
    if (this.options.confirmServer === false) {
      publish({ state: 'syncing', detail: null, recoveries });
      return;
    }
    if (
      trigger === 'automatic' &&
      typeof navigator !== 'undefined' &&
      navigator.onLine === false
    ) {
      this.baseline = null;
      this.reconnecting = true;
      this.waitForConnection(
        publish,
        recoveries,
        resumes,
        quiet(),
        local.pendingCount > 0,
      );
      return 'handled' as const;
    }
    const currentEpoch = await repository.readCurrentEpoch();
    if (this.baseline?.epoch !== currentEpoch) this.baseline = null;
    const user = db.cloud.currentUser.getValue(),
      databaseUrl = db.cloud.options?.databaseUrl;
    const now = this.options.now?.() ?? Date.now();
    const expiry = user.accessTokenExpiration?.getTime();
    const deferExpiry = (at: number) => {
      if (
        trigger !== 'automatic' ||
        (!inBackground() && !this.pullQueued) ||
        !this.options.pullOnResume ||
        !databaseUrl ||
        !user.accessToken ||
        expiry === undefined ||
        !Number.isFinite(expiry) ||
        expiry > at ||
        expiry === this.attemptedExpiry ||
        !refreshCredentials(user, at)
      )
        return false;
      // Preserve any actionable warning until the normal foreground pull
      // can renew access and confirm a fresh shared view.
      this.baseline = null;
      this.reconnecting = true;
      if (this.state.state !== 'needs-sync')
        publish({
          state: 'syncing',
          quiet: true,
          pending: local.pendingCount > 0,
          detail: null,
          recoveries,
        });
      return true;
    };
    if (deferExpiry(now)) return;
    if (
      !user.isLoggedIn ||
      !user.accessToken ||
      expiry === undefined ||
      !Number.isFinite(expiry) ||
      expiry <= now ||
      !databaseUrl
    ) {
      publish({
        state: 'needs-sync',
        issue: 'syncSignIn',
        detail:
          expiry !== undefined &&
          expiry === this.attemptedExpiry &&
          user.isLoggedIn
            ? 'Retry sync. If it still fails, sign out and sign back in.'
            : 'Sign in to confirm shared notes.',
        recoveries,
      });
      return;
    }
    const announceSync = (pending = local.pendingCount > 0) => {
      if (this.state.state !== 'syncing' || (pending && !this.state.pending))
        publish({
          state: 'syncing',
          pending: pending || this.state.pending,
          detail: null,
          recoveries,
        });
    };
    // Receipt cleanup and device-only changes can schedule a turn without
    // changing the previously confirmed shared view.
    const unchanged =
      this.state.state === 'up-to-date' &&
      local.pendingCount === 0 &&
      local.shared.epoch === currentEpoch &&
      this.baseline !== null &&
      sameSharedView(this.baseline, local.shared);
    const idle =
      trigger === 'automatic' &&
      !local.pendingCount &&
      this.state.state !== 'needs-sync' &&
      local.shared.epoch === currentEpoch;
    if (!unchanged && !(wasOffline && idle)) announceSync();
    const options = {
      databaseUrl,
      token: user.accessToken,
      fetch: this.options.fetch,
      signal,
    };
    try {
      const remoteEpoch = await readRemoteEpoch(options, repository.libraryId);
      if (remoteEpoch !== currentEpoch) {
        this.baseline = null;
        announceSync();
      }
      let proof = this.baseline;
      let serverView: RemoteLibrary | null = null;
      const ordered = orderedIntents(await db.pending.toArray()).filter(
        (p) => p.localApplied,
      );
      if (ordered.length) announceSync(true);
      let unvisited = ordered.filter((p) => p.sequence > this.scanAfter);
      if (!unvisited.length) {
        this.scanAfter = 0;
        unvisited = ordered;
      }
      const pending = unvisited.slice(0, 8);
      let more = unvisited.length > pending.length;
      let revisit: number | undefined;
      for (const p of pending) {
        if (this.closed || signal.aborted) return false;
        if (!p.localApplied) continue;
        const witness = await readRemoteRow(options, 'witnesses', p.id);
        let remote = await readRemoteOutcome(
          { ...options, libraryId: repository.libraryId, epoch: p.epoch },
          p,
        );
        let result = await classifyOutcome(p, witness, remote);
        const target = metadataTarget(p.command);
        let successors: PendingIntent[] | undefined;
        if (
          result === 'superseded' &&
          remote.epoch === p.epoch &&
          (target || p.expected.structure)
        ) {
          // A local operation can finish while the server outcome is being read.
          successors = orderedIntents(await db.pending.toArray()).filter(
            (next) =>
              next.localApplied &&
              next.epoch === p.epoch &&
              next.sequence > p.sequence,
          );
        }
        if (successors && p.command.kind === 'changeGroups') {
          const captured = p.command.command;
          const match = (view: RemoteLibrary) =>
            groupHistorySuccessors(view, captured, successors!) ??
            membershipSuccessors(view, captured, successors!);
          const needed = match(remote);
          if (needed?.length) {
            // Large batches use one epoch-filtered request rather than an unbounded
            // queue of individual reads. Unwitnessed edits retain their receipts.
            const receipts =
              needed.length > MAX_METADATA_RECEIPTS
                ? await readRemoteEpochRows(options, 'witnesses', p.epoch)
                : await Promise.all(
                    needed.map((row) =>
                      readRemoteRow(options, 'witnesses', row.id),
                    ),
                  );
            const proven = new Map(
              receipts.flatMap((row) =>
                row && typeof row === 'object' && 'id' in row
                  ? [[row.id, row] as const]
                  : [],
              ),
            );
            remote = await readRemoteLibrary({
              ...options,
              libraryId: repository.libraryId,
            });
            const final = remote.epoch === p.epoch ? match(remote) : null;
            result =
              (await classifyOutcome(p, witness, remote)) === 'matching' ||
              (final &&
                final.every((row) => witnessMatches(row, proven.get(row.id))))
                ? 'matching'
                : final
                  ? 'unknown'
                  : 'superseded';
          }
        }
        if (
          target &&
          successors &&
          result === 'superseded' &&
          !(
            p.command.kind === 'changeGroups' &&
            p.command.command.type === 'editGroupMemberships'
          )
        ) {
          const matchesObservation = (next: PendingIntent) =>
            metadataTarget(next.command) === target &&
            metadataMatches(next.command, remote);
          const candidates = successors
            .filter(matchesObservation)
            .slice(-MAX_METADATA_RECEIPTS)
            .reverse();
          if (candidates.length) result = 'unknown';
          for (const later of candidates) {
            const laterWitness = await readRemoteRow(
              options,
              'witnesses',
              later.id,
            );
            if (!witnessMatches(later, laterWitness)) continue;
            remote = await readRemoteOutcome(
              { ...options, libraryId: repository.libraryId, epoch: p.epoch },
              later,
            );
            result =
              (await classifyOutcome(later, laterWitness, remote)) ===
              'matching'
                ? 'matching'
                : await classifyOutcome(p, witness, remote);
            if (
              result === 'superseded' &&
              remote.epoch === p.epoch &&
              successors.some(matchesObservation)
            )
              revisit = p.sequence;
            break;
          }
          if (revisit !== undefined) break;
        }
        if (
          p.expected.structure &&
          successors &&
          result === 'superseded' &&
          remote.shared &&
          remote.epoch === p.epoch
        ) {
          const shape = await structureDigest(remote);
          const path = structuralSuccessors(p, successors, shape);
          if (path) {
            const proofs = await Promise.all(
              path.map((next) => readRemoteRow(options, 'witnesses', next.id)),
            );
            if (path.every((next, i) => witnessMatches(next, proofs[i]))) {
              remote = await readRemoteLibrary({
                ...options,
                libraryId: repository.libraryId,
              });
              if (remote.epoch === p.epoch) {
                const refreshedShape = await structureDigest(remote);
                if (refreshedShape === shape) result = 'matching';
                else if (structuralSuccessors(p, successors, refreshedShape)) {
                  revisit = p.sequence;
                  break;
                } else result = await classifyOutcome(p, witness, remote);
              } else result = await classifyOutcome(p, witness, remote);
            } else result = 'unknown';
          } else {
            // An unrelated insertion can change the library digest while the
            // exact groups owned by a later reversal still match.
            const action =
              p.command.kind === 'applyHistory'
                ? p.command.request.actionId
                : historyOperationId(p.command);
            const view = { items: remote.items, drafts: [], undoDeleteIds: [] };
            const paired =
              action &&
              successors.findLast(
                (next) =>
                  next.sequence > p.sequence &&
                  next.epoch === p.epoch &&
                  next.command.kind === 'applyHistory' &&
                  next.command.request.actionId === action &&
                  historyMatches(
                    view,
                    next.command.request.edit,
                    historyDestination(next.command.request),
                  ),
              );
            if (paired) {
              const pairedWitness = await readRemoteRow(
                options,
                'witnesses',
                paired.id,
              );
              if (witnessMatches(paired, pairedWitness)) {
                remote = await readRemoteLibrary({
                  ...options,
                  libraryId: repository.libraryId,
                });
                result = await classifyOutcome(paired, pairedWitness, remote);
              } else result = 'unknown';
            }
          }
        }
        if (remote.shared) {
          serverView = remote;
          this.baseline = null;
          proof = null;
        }
        // A complete view is evidence only until a later observation contradicts it.
        if (remote.observed && serverView?.shared) {
          const observed = remote.observed,
            cached = serverView.shared;
          if (
            canonicalJson(
              cached.notes.find((row) => row.id === observed.id) ?? null,
            ) !== canonicalJson(observed.note) ||
            canonicalJson(
              cached.purges.find((row) => row.id === observed.id) ?? null,
            ) !== canonicalJson(observed.purge)
          )
            serverView = null;
        }
        if (result === 'superseded') {
          this.baseline = null;
          proof = null;
          serverView = null;
        } else if (result === 'matching' && remote.observed && proof) {
          const observed = remote.observed,
            target = local.shared.notes.find((row) => row.id === observed.id),
            purge =
              local.shared.purges.find((row) => row.id === observed.id) ?? null;
          if (
            target &&
            proof.notes.some((row) => row.id === observed.id) &&
            canonicalJson(target) === canonicalJson(observed.note) &&
            canonicalJson(purge) === canonicalJson(observed.purge)
          )
            proof = {
              ...proof,
              notes: proof.notes.map((row) =>
                row.id === observed.id ? target : row,
              ),
            };
          else {
            this.baseline = null;
            proof = null;
            serverView = null;
          }
        }
        if (this.closed || signal.aborted) return false;
        const resolved = await resolveIntent(db, p, result, signal, successors);
        if (resolved === true && result === 'superseded')
          publish({ conflict: true });
        if (resolved === 'journal-changed') {
          revisit = p.sequence;
          break;
        }
      }
      if (revisit !== undefined) {
        // Retry before retiring the later writes that can prove this outcome.
        this.scanAfter = revisit - 1;
        more = true;
      } else
        this.scanAfter = more
          ? (pending.at(-1)?.sequence ?? this.scanAfter)
          : 0;
      // The queue is yielded after eight intents and eight exact receipt attempts.
      const moreWrites = more;
      const receipts = await db.device
        .where('key')
        .startsWith('resolved-witness:')
        .toArray();
      let available = receipts.filter((row) => row.key > this.cleanupAfter);
      if (!available.length) {
        this.cleanupAfter = '';
        available = receipts;
      }
      const cleanup = available.slice(0, 8);
      const moreCleanup = available.length > cleanup.length;
      more = more || moreCleanup;
      for (const row of cleanup) {
        if (this.closed || signal.aborted) return false;
        const value = row.value as { id?: unknown };
        if (typeof value.id !== 'string' || (await db.pending.get(value.id)))
          continue;
        try {
          const remote = await readRemoteRow(options, 'witnesses', value.id);
          if (this.closed || signal.aborted) return false;
          await cleanupResolvedWitness(db, value.id, remote, signal);
        } catch (error) {
          // Preserve the durable acknowledgment even when cleanup loses contact.
          if (idle && error instanceof ConfirmationInterrupted) throw error;
          if (signal.aborted)
            throw new ConfirmationInterrupted(
              'Server confirmation was stopped.',
            );
        }
      }
      this.cleanupAfter = moreCleanup
        ? (cleanup.at(-1)?.key ?? this.cleanupAfter)
        : '';
      let final = await this.confirmableView(publish);
      if (!final) return false;
      let evidenced = !!(
        this.baseline &&
        proof &&
        this.baseline.epoch === final.shared.epoch &&
        sameSharedView(proof, final.shared)
      );
      if (!evidenced) {
        if (!wasOffline || !idle) announceSync();
        const remote =
          serverView ??
          (await readRemoteLibrary({
            ...options,
            libraryId: repository.libraryId,
          }));
        final = await this.confirmableView(publish);
        if (!final) return false;
        evidenced = !!(
          remote.shared &&
          remote.epoch === final.shared.epoch &&
          sameSharedView(remote.shared, final.shared) &&
          sameProjection(remote, final)
        );
      }
      const ready =
        evidenced && !final.pendingCount
          ? this.options.beforeUpToDate?.(final.shared.epoch, signal)
          : undefined;
      if (ready) {
        await ready;
        if (this.closed || signal.aborted) return false;
        const current = await this.confirmableView(publish);
        if (!current) return false;
        evidenced = sameSharedView(current.shared, final.shared);
        final = current;
      }
      if (
        this.closed ||
        signal.aborted ||
        connection !== this.connectionRevision
      )
        return false;
      // An overlapping online/socket event supersedes a turn. Only the
      // current turn may consume the reconnect and its delivery grace.
      const reconnecting = this.reconnecting;
      this.reconnecting = false;
      this.baseline = evidenced ? final.shared : null;
      const remaining = final.pendingCount;
      // The server may already have an edit that the SDK is still applying.
      // Give delivery one bounded window before offering a manual pull.
      if (
        !remaining &&
        !evidenced &&
        idle &&
        (reconnecting || this.deliveryTimer)
      ) {
        publish({
          state: 'syncing',
          pending: false,
          incoming: true,
          detail: null,
        });
        this.deliveryTimer ??= setTimeout(() => {
          this.deliveryTimer = undefined;
          this.schedule();
        }, INCOMING_GRACE_MS);
        return more;
      }
      if (!remaining && !evidenced && quiet()) {
        publish({
          state: 'syncing',
          pending: false,
          quiet: true,
          detail: null,
        });
        if (resumes !== this.resumes && !inBackground()) this.schedule();
        return more;
      }
      // An incomplete scan or an outstanding receipt isn't a failed read.
      // Keep the first deadline across writes and server notifications.
      if (remaining && (trigger === 'automatic' || moreWrites)) {
        announceSync(true);
        if (moreWrites) return true;
        const now = Date.now();
        const entries = await db.pending.toArray();
        if (
          this.closed ||
          signal.aborted ||
          connection !== this.connectionRevision
        )
          return false;
        if (!entries.length) return true;
        const oldest = entries.reduce(
          (at, p) => Math.min(at, p.recordedAt),
          now,
        );
        const left = RECEIPT_GRACE_MS - (now - oldest);
        if (left > 0) {
          this.receiptTimer ??= setTimeout(() => {
            this.receiptTimer = undefined;
            this.schedule();
          }, left);
          return more;
        }
        if (quiet()) {
          publish({
            state: 'syncing',
            quiet: true,
            pending: true,
            detail: null,
          });
          if (resumes !== this.resumes && !inBackground()) this.schedule();
          return more;
        }
      }
      publish({
        state: remaining || !this.baseline ? 'needs-sync' : 'up-to-date',
        issue: remaining
          ? 'syncWaiting'
          : !this.baseline
            ? 'syncIncoming'
            : undefined,
        detail:
          remaining || !this.baseline
            ? 'Some changes are awaiting server confirmation.'
            : final.recoveries
              ? 'Alternative input is retained in recovery.'
              : null,
        recoveries: final.recoveries,
        ...(!remaining && this.baseline
          ? {
              confirmedStorage: {
                epoch: final.shared.epoch,
                bytes: final.items.reduce(
                  (total, row) => total + utf8Bytes(row.markdown),
                  0,
                ),
              },
            }
          : {}),
        ...(!remaining &&
        this.baseline &&
        (this.state.state === 'syncing' || wasOffline)
          ? { lastConfirmed: this.options.now?.() ?? Date.now() }
          : {}),
      });
      return more;
    } catch (error) {
      if (this.closed) return false;
      // A new connection check is already queued. A failed response from
      // the previous connection must not turn that check into a manual retry.
      if (
        connection !== this.connectionRevision &&
        (idle ||
          (trigger === 'automatic' && error instanceof ConfirmationInterrupted))
      )
        return 'handled' as const;
      if (error instanceof ConfirmationInterrupted) {
        this.baseline = null;
        this.reconnecting = true;
        if (quiet() && !idle) {
          this.waitForConnection(publish, recoveries, resumes, true);
          return 'handled' as const;
        }
        if (idle) {
          const current = await this.confirmableView(publish, { recoveries });
          if (!current || this.closed) return 'handled' as const;
          // Preserve the bounded final local assessment. An elapsed foreground
          // deadline alone says nothing about connectivity.
          if (signal.aborted && !quiet()) return false;
          // Incoming edits can change the view without queuing local work.
          if (
            !current.pendingCount &&
            current.shared.epoch === currentEpoch &&
            this.state.state !== 'needs-sync'
          ) {
            this.waitForConnection(
              publish,
              current.recoveries,
              resumes,
              quiet(),
            );
            return 'handled' as const;
          }
        }
      }
      if (signal.aborted) return false;
      const issue =
        error instanceof LibraryCapacityError
          ? 'syncCapacity'
          : error instanceof ConfirmationResponseError
            ? error.issue
            : error instanceof ConfirmationInterrupted
              ? 'syncNetwork'
              : 'syncFailed';
      // Only the credential used by the failed request was rejected.
      if (issue === 'syncSignIn' && trigger === 'automatic') {
        const current = db.cloud.currentUser.getValue();
        const at = this.options.now?.() ?? Date.now();
        if (current.accessToken === options.token) {
          if (deferExpiry(at)) return;
        } else if (
          current.isLoggedIn &&
          current.userId === user.userId &&
          current.accessToken &&
          current.accessTokenExpiration &&
          +current.accessTokenExpiration > at &&
          expiry <= at
        ) {
          this.checkConnection();
          return;
        }
      }
      publish({
        state: 'needs-sync',
        issue,
        detail:
          'Server confirmation or the merged library needs retry. Your work is retained.',
        recoveries,
      });
      return false;
    }
  }
  private waitForConnection(
    publish: Publish,
    recoveries: number,
    resumes: number,
    quiet: boolean,
    pending = this.state.pending,
  ) {
    publish({ state: 'offline', detail: null, recoveries, quiet, pending });
    if (this.closed) return;
    this.offlineTimer ??= setTimeout(() => {
      this.offlineTimer = undefined;
      if (!inBackground()) this.schedule();
    }, OFFLINE_RECHECK_MS);
    if (resumes !== this.resumes && !inBackground()) this.schedule();
  }
  private async assessAfterInterruption() {
    // The request may already have exhausted its deadline. Bound the final
    // read on the lifecycle queue, and never publish a late result.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.options.repository.assessView(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Local sync check timed out.')),
            OFFLINE_ASSESSMENT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  private async confirmableView(
    publish: Publish,
    interruption?: { recoveries: number },
  ) {
    const assessment = interruption
      ? await this.assessAfterInterruption()
      : await this.options.repository.assessView();
    if (assessment.kind === 'ready') {
      if (this.state.overflow !== undefined) publish({ overflow: undefined });
      return assessment;
    }
    const shared = assessment.kind === 'shared-capacity';
    publish({
      state: 'needs-sync',
      issue:
        assessment.kind === 'invalid-shared'
          ? 'integrity'
          : assessment.kind === 'adoption'
            ? 'syncAdoption'
            : 'syncCapacity',
      recoveries:
        interruption?.recoveries ?? (await this.options.db.recovery.count()),
      detail: shared
        ? 'The merged library exceeds its limits. Export the full raw library before removing notes.'
        : assessment.kind === 'invalid-shared'
          ? 'The shared notes contain invalid data. Export the full raw library for repair.'
          : assessment.kind === 'device-capacity'
            ? 'These notes and this Mac’s drafts and recovery exceed local capacity. Export the full raw library. A smaller shared library can reopen with your drafts intact.'
            : 'Saved input is waiting for the workspace to reopen.',
      overflow:
        assessment.kind === 'adoption'
          ? undefined
          : {
              ...(assessment.kind === 'invalid-shared' && { invalid: true }),
              epoch: assessment.shared.epoch,
              items: assessment.shared.notes.length,
              correctable: shared,
            },
    });
    return null;
  }
  inspectOverflow() {
    return this.options.serialize(() => this.inspectOverflowInTurn());
  }
  // Session already owns the lifecycle queue when resolving a recovery read.
  async inspectOverflowInTurn(expectedEpoch?: string) {
    const assessment = await this.options.repository.assessView(expectedEpoch);
    const raw = assessment.shared;
    const overflow = assessment.kind === 'shared-capacity';
    return {
      libraryId: this.options.repository.libraryId,
      epoch: raw.epoch,
      overflow,
      rows: raw.notes.filter(
        (row) => uuid(row?.id) && typeof row.markdown === 'string',
      ),
    };
  }
  private async checkOverflowSelection(selection: OverflowSelection) {
    const { repository } = this.options;
    if (this.closed || selection.libraryId !== repository.libraryId)
      throw new OverflowReviewError('access');
    const assessment = await repository.assessView();
    if (assessment.kind !== 'shared-capacity')
      throw new OverflowReviewError('stale');
    checkOverflowRows(selection, assessment.shared);
    return assessment.shared;
  }
  private async checkOverflowServer(
    cached: SharedEnvelope,
    prior: PendingIntent[],
  ) {
    if (!this.options.db.cloudEnabled) return;
    const controller = new AbortController();
    this.active = controller;
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(10000, Math.max(1, this.options.turnTimeoutMs ?? 10000)),
    );
    try {
      return await preflightOverflow(
        cached,
        prior,
        this.options,
        controller.signal,
      );
    } catch (error) {
      if (error instanceof OverflowReviewError) throw error;
      if (
        error instanceof ConfirmationResponseError &&
        (error.issue === 'syncSignIn' || error.issue === 'syncDenied')
      )
        throw new OverflowReviewError('access');
      throw new OverflowReviewError('connection');
    } finally {
      clearTimeout(timer);
      controller.abort();
      if (this.active === controller) this.active = null;
    }
  }
  async purgeOverflow(request: OverflowSelection) {
    const captured = structuredClone(request);
    await this.options.serialize(async () => {
      const { db, repository } = this.options;
      if (this.closed) throw new OverflowReviewError('access');
      const ids = captured.rows.map((row) => row.id);
      if (
        !ids.length ||
        ids.some((id) => !uuid(id)) ||
        new Set(ids).size !== ids.length
      )
        throw new Error('Select exact recovery notes.');
      const cached = await this.checkOverflowSelection(captured);
      const prior = await priorCorrections(db, captured.epoch, ids);
      // Keep reviewed source in memory only. The journal must still fit when
      // the selected notes themselves exceed the recovery capacity.
      const command = {
        kind: 'correctivePurge' as const,
        epoch: captured.epoch,
        ids,
        reviewDigest: await digest(captured),
      };
      const expected = { items: [], orders: [], purgedIds: ids };
      const fingerprint = await digest({ epoch: captured.epoch, command });
      const intent: PendingIntent = {
        id: crypto.randomUUID(),
        epoch: captured.epoch,
        fingerprint,
        digest: await digest({ command, expected }),
        recordedAt: Date.now(),
        command,
        expected,
        localApplied: true,
        sequence: 0,
      };
      if (this.closed) throw new OverflowReviewError('access');
      const server = await this.checkOverflowServer(cached, prior);
      await db.transaction('rw', db.tables, async () => {
        const current = await this.checkOverflowSelection(captured);
        if (server) {
          server.check();
          checkOverflowView(cached, current);
        }
        // Corrections have no incoming source to checkpoint. Admit the journal
        // row with its mutation so a rejected selection cannot strand a receipt.
        if (await db.pending.where('fingerprint').equals(fingerprint).first())
          throw new OverflowReviewError('stale');
        await retirePriorCorrections(db, server?.eligible ?? prior);
        await preservePendingIntent(db, intent);
        for (const id of ids) {
          await db.notes.delete([captured.epoch, id]);
          await db.purges.put({
            id,
            epoch: captured.epoch,
            purgedAt: intent.recordedAt,
          });
        }
        await db.witnesses.put({
          id: intent.id,
          epoch: intent.epoch,
          digest: intent.digest,
          recordedAt: intent.recordedAt,
        });
        await repository.settleLocalWrites();
        server?.check();
        if (this.closed) throw new OverflowReviewError('access');
      });
    });
    this.invalidate();
    this.schedule();
  }
  exportRecovery() {
    return this.options.serialize(() => this.writeRecoveryInTurn(false));
  }
  async exportOverflow() {
    await this.options.serialize(() => this.writeRecoveryInTurn(true));
  }
  // Called only inside a lifecycle turn, including the Session's cache reopen.
  async writeRecoveryInTurn(full: boolean, expectedEpoch?: string) {
    if (this.closed)
      throw Error('The connection changed. Retry the recovery export.');
    const raw = full
      ? await rawRecovery(
          this.options.db,
          this.options.repository.libraryId,
          expectedEpoch,
        )
      : await ordinaryRecovery(
          this.options.db,
          expectedEpoch === undefined
            ? undefined
            : {
                libraryId: this.options.repository.libraryId,
                epoch: expectedEpoch,
              },
        );
    if (this.options.peerBuffers)
      raw.buffers.push(...(await this.options.peerBuffers()));
    if (this.closed)
      throw Error('The connection changed. Retry the recovery export.');
    if (this.options.files.chooseRecoveryWrite)
      return this.options.files.chooseRecoveryWrite(recoveryChunks(raw));
    let text = '';
    let bytes = 0;
    for await (const chunk of recoveryChunks(raw)) {
      bytes += new TextEncoder().encode(chunk).length;
      if (bytes > 10 * 1024 * 1024)
        throw new Error(
          'This raw recovery needs the dedicated recovery file writer. Your rows are retained.',
        );
      text += chunk;
    }
    return this.options.files.chooseWrite(text);
  }
}
