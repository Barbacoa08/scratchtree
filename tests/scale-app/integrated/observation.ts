// Imported only by the temporary build. Observe the real bindings without
// changing what the editor opens, waits for, or writes.
import type { CatalogWorkspaceIndex } from '../../../src/lib/catalog/workspace-index';
import type { WorkspaceController } from '../../../src/lib/workspace/controller';

let controller: WorkspaceController;
let index: () => CatalogWorkspaceIndex;
let timings = { reserved: 0, committed: 0 };

Object.assign(window, {
  full: {
    get timings() {
      return timings;
    },
    state: () => controller?.state,
    subscribe: (listener: Parameters<WorkspaceController['subscribe']>[0]) =>
      controller.subscribe(listener),
    searchTiming: () => index().lastSearch,
  },
});

export function observeController(value: WorkspaceController) {
  controller = value;
}

export function observeIndex(
  getIndex: () => CatalogWorkspaceIndex,
  observedTimings: typeof timings,
) {
  index = getIndex;
  timings = observedTimings;
}

export function observeStartupIndex(pending: Promise<void>) {
  window.buildingIndex = true;
  const start = performance.now();
  const recorded = pending.then(
    () => ({ ms: performance.now() - start }),
    (error: unknown) => ({ error: String(error) }),
  );
  Object.assign(window, { startupIndex: recorded });
  void recorded.then(() => {
    if (window.startupIndex === recorded) window.buildingIndex = false;
  });
  return pending;
}

declare global {
  interface Window {
    startupIndex?: Promise<{ ms: number } | { error: string }>;
  }
}
