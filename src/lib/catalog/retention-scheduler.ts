import type { WebWorkspace } from '../platform/web-workspace';
import type { WorkspaceController } from '../workspace/controller';
import {
  advanceIndex,
  indexManifest,
  sameCatalogEpoch,
  type CatalogDatabase,
  type Manifest,
  type SnapshotHeader,
} from './database';
import { verifyManifest } from './session';
import { check } from './transfer-validation';
import type { openCatalogProfile } from './workspace';

type Binding = Awaited<ReturnType<typeof openCatalogProfile>>;

export type RetentionRequest =
  | { kind: 'start'; name: string; expected: SnapshotHeader }
  | { kind: 'allow'; id: string };
export type RetentionReply =
  | { kind: 'ready' }
  | { kind: 'skipped' }
  | { kind: 'failed' }
  | { kind: 'committed'; manifest: Manifest; more: boolean };

function sameGeneration(a: SnapshotHeader, b: SnapshotHeader) {
  return (
    sameCatalogEpoch(a, b) &&
    a.revision === b.revision &&
    a.sequence === b.sequence
  );
}

// The worker is stopped before this read. IndexedDB serializes it after any
// in-flight activation transaction, even when the worker never replied.
function readOutcome(
  db: CatalogDatabase,
  expected: SnapshotHeader,
  id: string,
) {
  return db.transaction('r', [db.manifest, db.receipts], async () => {
    const [current, receipt] = await Promise.all([
      db.manifest.get('active'),
      db.receipts.get([expected.epoch, id]),
    ]);
    verifyManifest(current, expected.profile);
    if (!receipt) {
      check(sameGeneration(expected, current));
      return null;
    }
    check(
      receipt.command.id === id &&
        receipt.command.change.kind === 'retention' &&
        sameGeneration(expected, receipt.command.bound),
    );
    return indexManifest(current, advanceIndex(expected, receipt));
  });
}

async function sweep(
  db: CatalogDatabase,
  binding: Binding,
  controller: WorkspaceController,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  let expected = binding.session.bound;
  if (expected.profile.kind !== 'local') return;
  // Do not start a worker for an account-owned catalog. The worker repeats
  // the marker check both during preparation and inside its transaction.
  const markers = await db.manifest.bulkGet([
    'catalog-session-v1',
    'catalog-account-v1',
  ]);
  signal.throwIfAborted();
  if (markers.some((marker) => marker !== undefined)) return;

  const worker = new Worker(new URL('./retention.worker.ts', import.meta.url), {
    type: 'module',
  });
  const observing = new AbortController();
  let failed = false;
  let notify: (() => void) | undefined;
  worker.onerror = worker.onmessageerror = () => {
    failed = true;
    notify?.();
  };
  function exchange(request: RetentionRequest) {
    check(!failed);
    signal.throwIfAborted();
    return new Promise<RetentionReply>((resolve, reject) => {
      let timer: number;
      function cleanup() {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        worker.onmessage = null;
        notify = undefined;
      }
      function fail(error: unknown) {
        cleanup();
        reject(error);
      }
      const abort = () => fail(signal.reason);
      const lost = () => fail(Error('Trash cleanup worker was interrupted.'));
      timer = window.setTimeout(
        lost,
        request.kind === 'start' ? 5 * 60_000 : 5_000,
      );
      signal.addEventListener('abort', abort, { once: true });
      notify = lost;
      worker.onmessage = ({ data }: MessageEvent<RetentionReply>) => {
        cleanup();
        resolve(data);
      };
      try {
        worker.postMessage(request);
      } catch (error) {
        fail(error);
      }
    });
  }

  try {
    let activeUntil = 0;
    const input = () => {
      activeUntil = performance.now() + 1500;
    };
    for (const type of [
      'keydown',
      'pointerdown',
      'input',
      'compositionstart',
      'wheel',
    ])
      window.addEventListener(type, input, {
        capture: true,
        passive: true,
        signal: observing.signal,
      });
    const reply = await exchange({ kind: 'start', name: db.name, expected });
    if (!sameGeneration(expected, binding.session.bound)) return 'busy';
    if (reply.kind === 'skipped') return;
    check(reply.kind === 'ready');
    for (;;) {
      // A live Search or modal owns its index. User activity between
      // commits also yields to the foreground, even before a draft changes.
      if (
        controller.state.query ||
        document.querySelector('dialog[open], [role="dialog"]') ||
        activeUntil > performance.now()
      )
        return 'busy';
      if (!sameGeneration(expected, binding.session.bound)) return 'busy';
      if (failed) throw Error('Trash cleanup worker stopped.');
      const handoff = binding.adoptionOptions('Expired Trash removed', true);
      let next: Manifest | undefined;
      let more = false;
      const applied = await controller.adoptCatalog(
        async () => {
          signal.throwIfAborted();
          if (!sameGeneration(expected, binding.session.bound)) return null;
          const id = crypto.randomUUID();
          let outcome: RetentionReply;
          try {
            outcome = await exchange({ kind: 'allow', id });
            check(outcome.kind === 'committed' || outcome.kind === 'failed');
          } catch {
            worker.terminate();
            if (signal.aborted) return null;
            return handoff.interrupted(() => readOutcome(db, expected, id));
          }
          if (outcome.kind === 'failed')
            throw Error('Trash cleanup was deferred.');
          next = outcome.manifest;
          more = outcome.more;
          return handoff.incoming(outcome.manifest);
        },
        { ...handoff, preserveSurvivors: true },
      );
      if (!applied)
        return controller.state.catalogRecovery ? undefined : 'busy';
      if (!more || !next) return;
      const current = binding.session.bound;
      if (current.epoch !== next.epoch || current.revision !== next.revision)
        return 'busy';
      expected = current;
      // Let the editor process input and paint between independent commits.
      await new Promise((resolve) => setTimeout(resolve, 32));
      signal.throwIfAborted();
    }
  } finally {
    observing.abort();
    worker.terminate();
    // On-demand queries can always rebuild. Avoid launching full index scans
    // between consecutive maintenance commits.
    if (!signal.aborted && !controller.state.catalogRecovery)
      void binding.index.build().catch(() => {});
  }
}

/** Start one sweep after the controller has opened its first usable window. */
export function withRetention<T extends WebWorkspace>(
  workspace: T,
  db: CatalogDatabase,
  binding: Binding,
  signal: AbortSignal,
) {
  const lifetime = new AbortController();
  let attached = false;
  let frame: number | undefined;
  let timer: number | undefined;
  let unsubscribe: (() => void) | undefined;
  let complete!: () => void;
  const retention = new Promise<void>((resolve) => {
    complete = resolve;
  });
  function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    signal.removeEventListener('abort', close);
    unsubscribe?.();
    if (frame !== undefined) cancelAnimationFrame(frame);
    clearTimeout(timer);
    complete();
    workspace.close();
  }
  async function attempt(controller: WorkspaceController, retry: boolean) {
    const epoch = binding.session.bound.epoch;
    try {
      const result = await sweep(db, binding, controller, lifetime.signal);
      if (
        result === 'busy' &&
        retry &&
        !lifetime.signal.aborted &&
        !controller.state.catalogRecovery &&
        !controller.state.query &&
        !document.querySelector('dialog[open], [role="dialog"]') &&
        controller.state.location.scope === 'live'
      ) {
        // Ordinary input wins. Retry from a fresh snapshot once after the
        // editor quiets down. Never retry a held outcome or another library.
        const schedule = () => {
          clearTimeout(timer);
          if (lifetime.signal.aborted) return;
          timer = window.setTimeout(() => {
            unsubscribe?.();
            if (
              epoch === binding.session.bound.epoch &&
              controller.state.location.scope === 'live' &&
              !controller.state.catalogRecovery
            )
              void attempt(controller, false);
            else complete();
          }, 1500);
        };
        unsubscribe = controller.subscribe(schedule);
        return;
      }
    } catch {
      if (!lifetime.signal.aborted)
        console.warn('Local Trash cleanup failed. It will retry on reopen.');
    }
    complete();
  }
  signal.addEventListener('abort', close, { once: true });
  if (signal.aborted) close();
  return {
    ...workspace,
    retention,
    close,
    attachController(controller: WorkspaceController) {
      if (lifetime.signal.aborted) return;
      workspace.attachController?.(controller);
      if (attached) return;
      attached = true;
      unsubscribe = controller.subscribe(({ loaded }) => {
        if (!loaded || frame !== undefined) return;
        frame = requestAnimationFrame(() => {
          unsubscribe?.();
          // Let the loaded view paint before opening the maintenance worker.
          timer = window.setTimeout(() => {
            void attempt(controller, true);
          }, 0);
        });
      });
    },
  };
}
