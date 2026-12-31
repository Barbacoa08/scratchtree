import type { Repository } from '../platform/workspace';

export function sessionWriteQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>) => {
    const run = tail.then(work);
    tail = run.catch(() => {});
    return run;
  };
}

export const inactiveSession = () =>
  new Error('The active notes changed. Retry from the current view.');

export interface SessionCommands {
  current(): Repository;
  writes: ReturnType<typeof sessionWriteQueue>;
  closed(): boolean;
  recoveryOnly(): boolean;
  preservingInput(): boolean;
  plainLocal(): boolean;
  load(): ReturnType<Repository['loadWorkspace']>;
  /** Owns its queue turn and preserves dirty input when switching libraries. */
  refresh?: NonNullable<Repository['refreshFromRemote']>;
}

/** Bind each request to the repository serving the controller at submission.
 * The same write queue also serializes adoption, sign-out, and transport changes. */
export function bindSessionRepository(host: SessionCommands): Repository {
  type Turn = 'command' | 'load' | 'protect';

  function recoveryOnlyError() {
    return Error(
      'This saved account cache is available for recovery export only.',
    );
  }

  function check(repo: Repository, epoch: Repository['viewEpoch'], turn: Turn) {
    if (host.recoveryOnly()) throw recoveryOnlyError();
    if (
      host.closed() ||
      repo !== host.current() ||
      (epoch != null && epoch !== repo.viewEpoch) ||
      (turn !== 'load' && host.preservingInput())
    )
      throw inactiveSession();
  }

  function run<T>(work: (repo: Repository) => Promise<T>, turn: Turn) {
    if (host.recoveryOnly()) return Promise.reject(recoveryOnlyError());
    const repo = host.current();
    const epoch = repo.viewEpoch;
    const invoke = async () => {
      check(repo, epoch, turn);
      return work(repo);
    };
    // Only short, plain local protection transactions verify the active
    // binding themselves while an earlier queued operation is awaiting IO.
    if (turn === 'protect' && host.plainLocal()) return invoke();
    return host.writes(invoke);
  }

  function command<A extends unknown[], T>(
    work: (repo: Repository, ...args: A) => Promise<T>,
    turn: Turn = 'command',
  ) {
    return (...args: A) => {
      const captured = structuredClone(args);
      return run((repo) => work(repo, ...captured), turn);
    };
  }

  // Worker queries can run alongside writes. Check ownership before starting
  // and after waiting, even if a transport rebind kept the same library epoch.
  let binding:
    | {
        repo: Repository;
        epoch: Repository['viewEpoch'];
        index: NonNullable<Repository['workspaceIndex']>;
        wrapper: NonNullable<Repository['workspaceIndex']>;
      }
    | undefined;
  function boundIndex(): Repository['workspaceIndex'] {
    const repo = host.current();
    const index = repo.workspaceIndex;
    if (!index) {
      binding = undefined;
      return;
    }
    const epoch = repo.viewEpoch;
    if (
      binding?.repo === repo &&
      binding.epoch === epoch &&
      binding.index === index
    )
      return binding.wrapper;
    async function read<T>(work: () => Promise<T>) {
      check(repo, epoch, 'command');
      const result = await work();
      check(repo, epoch, 'command');
      return result;
    }
    const wrapper: NonNullable<Repository['workspaceIndex']> = {
      search: (...args) => read(() => index.search(...args)),
      async openMove(ids, revision) {
        const choices = await read(() => index.openMove([...ids], revision));
        return {
          destinations: choices.destinations,
          search: (...args) => read(() => choices.search(...args)),
        };
      },
      dispose: () => index.dispose(),
    };
    binding = { repo, epoch, index, wrapper };
    return wrapper;
  }

  function optional<A extends unknown[], T>(
    repo: Repository,
    method: ((...args: A) => Promise<T>) | undefined,
    turn: Turn,
  ) {
    if (!method) return;
    const epoch = repo.viewEpoch;
    return async (...args: A) => {
      check(repo, epoch, turn);
      const request = structuredClone(args);
      return run(() => method.apply(repo, request), turn);
    };
  }
  function boundHydration(): Repository['hydrateWindow'] {
    const repo = host.current();
    const epoch = repo.viewEpoch;
    const hydrate = repo.hydrateWindow?.bind(repo);
    if (!hydrate) return;
    // A controller may hold this capability across its own queue turn.
    // The immutable snapshot belongs to the exact repository that issued it.
    return async (snapshot, ids, edit) => {
      check(repo, epoch, 'command');
      const requested = [...ids];
      const target = edit && { ...edit };
      return run(async () => {
        const page = await hydrate(snapshot, requested, target);
        check(repo, epoch, 'command');
        return {
          snapshot: page.snapshot,
          accept() {
            check(repo, epoch, 'command');
            page.accept();
          },
        };
      }, 'command');
    };
  }

  return {
    get cleanupFailed() {
      return host.current().cleanupFailed;
    },
    get viewEpoch() {
      return host.current().viewEpoch;
    },
    get workspaceIndex() {
      return boundIndex();
    },
    get hydrateWindow() {
      return boundHydration();
    },
    get structuralPolicy() {
      return host.current().structuralPolicy;
    },
    get readStructure() {
      const repo = host.current();
      return optional(repo, repo.readStructure, 'command');
    },
    get readLiveMove() {
      const repo = host.current();
      return optional(repo, repo.readLiveMove, 'command');
    },
    get readHistoryItem() {
      const repo = host.current();
      return optional(repo, repo.readHistoryItem, 'command');
    },
    get captureGroupHistory() {
      const repo = host.current();
      return optional(repo, repo.captureGroupHistory, 'command');
    },
    get completionTarget() {
      const repo = host.current();
      return optional(repo, repo.completionTarget, 'command');
    },
    get readBoundWorkspace() {
      const repo = host.current();
      return optional(repo, repo.readBoundWorkspace, 'command');
    },
    get markCaptureReturned(): Repository['markCaptureReturned'] {
      const repo = host.current();
      const epoch = repo.viewEpoch;
      const mark = repo.markCaptureReturned;
      if (!mark) return undefined;
      return (request, revision) => {
        check(repo, epoch, 'command');
        mark.call(repo, structuredClone(request), revision);
      };
    },
    get reserveCapture() {
      const repo = host.current();
      return optional(repo, repo.reserveCapture, 'protect');
    },
    get protectCapture() {
      const repo = host.current();
      return optional(repo, repo.protectCapture, 'protect');
    },
    loadWorkspace: () => run(() => host.load(), 'load'),
    checkpointDraft: command((r, ...a) => r.checkpointDraft(...a)),
    discardDraft: command((r, ...a) => r.discardDraft(...a)),
    saveItemSource: command((r, ...a) => r.saveItemSource(...a)),
    captureItem: command((r, ...a) => r.captureItem(...a)),
    createChildTree: command((r, ...a) => r.createChildTree(...a)),
    promoteItem: command((r, ...a) => r.promoteItem(...a)),
    deleteItem: command((r, ...a) => r.deleteItem(...a)),
    purgeItem: command((r, ...a) => r.purgeItem(...a)),
    transitionLocation: command((r, ...a) => r.transitionLocation(...a)),
    moveItems: command((r, ...a) => r.moveItems(...a)),
    restoreItem: command((r, ...a) => r.restoreItem(...a)),
    undoDelete: command((r, ...a) => r.undoDelete(...a)),
    applyHistory: command((r, ...a) => r.applyHistory(...a)),
    setItemDone: command((r, ...a) => r.setItemDone(...a)),
    setItemsDone: command((r, ...a) => r.setItemsDone(...a)),
    changeGroups: command((r, ...a) => r.changeGroups(...a)),
    setItemColor: command((r, ...a) => r.setItemColor(...a)),
    reorderItem: command((r, ...a) => r.reorderItem(...a)),
    exportBackup: command((r) => r.exportBackup()),
    get exportV8Backup() {
      const repo = host.current();
      return optional(repo, repo.exportV8Backup, 'command');
    },
    get exportPreviousNotes() {
      const repo = host.current();
      return optional(repo, repo.exportPreviousNotes, 'command');
    },
    previewRestore: command((r) => r.previewRestore()),
    confirmRestore: command((r, ...a) => r.confirmRestore(...a)),
    refreshFromRemote: host.refresh,
  };
}
