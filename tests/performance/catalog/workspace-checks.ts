type Action =
  | { action: 'tree' | 'edit' | 'trash'; id: string }
  | { action: 'move' }
  | { action: 'search' | 'save'; text: string };

interface Timing {
  ms: number;
  complete?: number;
  id?: string;
  siblings?: number;
  hits?: number;
  shown?: number;
  reserved?: number;
  committed?: number;
  acknowledged?: number;
  duringIndex: boolean;
  startedDuringIndex: boolean;
}

declare global {
  interface Window {
    full: typeof import('./workspace-main').full;
    workspaceMeasurement: Promise<Timing | { error: string }>;
    startMeasurement?: (event: Event) => void;
    buildingIndex: boolean;
  }
}

// Install before mounting Workspace so even its first capture listener runs
// inside the measured interval.
export function installClock() {
  for (const type of ['keydown', 'pointerdown', 'input'])
    window.addEventListener(
      type,
      (event) => window.startMeasurement?.(event),
      true,
    );
}

// Playwright serializes this function into the page. Use the browser's clock
// from the input event through two frames after the matching UI appears.
export function arm(request: Action) {
  const { action } = request;
  const stream = document.querySelector<HTMLElement>('.note-stream')!;
  const primary = () => stream.querySelector<HTMLElement>('article.primary');
  const visible = (el: HTMLElement | null) => {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const viewport = stream.getBoundingClientRect();
    return (
      rect.height > 0 &&
      rect.bottom > viewport.top &&
      rect.top < viewport.bottom
    );
  };
  let captureId: string | undefined;
  let acknowledged: number | undefined;
  function ready(complete: boolean) {
    const state = window.full.state();
    const focus = document.activeElement;
    switch (request.action) {
      case 'tree':
        return (
          state.location.itemId === request.id &&
          state.location.scope === 'live' &&
          focus === stream &&
          visible(primary())
        );
      case 'edit':
        return (
          state.activeKey === request.id &&
          focus instanceof HTMLElement &&
          focus.isContentEditable &&
          focus.matches('article.primary .cm-content') &&
          primary()?.dataset.entryId === request.id &&
          visible(primary())
        );
      case 'move':
        return (
          focus?.matches('dialog[open] #move-search:enabled') &&
          document.querySelector(
            'dialog[open] [role="option"][aria-selected="true"]',
          )
        );
      case 'trash':
        return (
          !state.operation &&
          state.snapshot.undoDeleteIds.includes(request.id) &&
          !stream.querySelector('[data-entry-id="' + request.id + '"]') &&
          focus === stream &&
          visible(primary())
        );
      case 'search': {
        const result = state.searchResults;
        if (
          state.query !== request.text ||
          state.searchPending ||
          !result?.total
        )
          return false;
        const count = result.matches.length;
        const status = document.querySelector(
          '.stream-header [role=status]',
        )?.textContent;
        const cards = stream.querySelectorAll<HTMLElement>('[data-entry-id]');
        return (
          status?.trim().replace(/\s+/g, ' ') ===
            result.total +
              (result.total === 1 ? ' result' : ' results') +
              ' found · ' +
              count +
              ' shown' &&
          (complete
            ? cards.length === count
            : cards.length >= Math.min(count, 8)) &&
          visible(cards[0]) &&
          result.matches
            .slice(0, cards.length)
            .every(({ item }, i) => cards[i].dataset.entryId === item.id)
        );
      }
      case 'save': {
        const pending = stream.querySelector<HTMLElement>(
          '[data-pending-capture]',
        );
        if (complete && (pending || acknowledged === undefined)) return false;
        const card = pending ?? primary();
        if (
          !card
            ?.querySelector('.note-body')
            ?.textContent?.includes(request.text) ||
          !focus?.matches('.composer .cm-content') ||
          !visible(card)
        )
          return false;
        const id = card.dataset.pendingCapture ?? card.dataset.entryId;
        return id && id === captureId;
      }
    }
  }

  window.workspaceMeasurement = new Promise((resolve) => {
    const events = new AbortController();
    let start = 0;
    let startedDuringIndex = false;
    const two = action === 'search' || action === 'save';
    const elapsed: number[] = [];
    const scheduled = new Set<number>();
    // The controller publishes Saved before Svelte paints the acknowledged
    // card. A status from an earlier edit cannot acknowledge this capture.
    const unsubscribe =
      request.action === 'save'
        ? window.full.subscribe((state) => {
            if (!start || acknowledged !== undefined) return;
            const pending = state.pendingCaptures[0];
            if (pending?.markdown === request.text) captureId ??= pending.id;
            if (
              captureId &&
              !pending &&
              (state.status === 'Saved' || state.outcome === 'saved') &&
              state.snapshot.window?.order.at(-1) === captureId
            )
              acknowledged = performance.now() - start;
          })
        : undefined;
    const observer = new MutationObserver(check);
    const timeout = setTimeout(
      () => finish('Timed out waiting for ' + action),
      15000,
    );
    function finish(error?: string) {
      clearTimeout(timeout);
      observer.disconnect();
      events.abort();
      unsubscribe?.();
      delete window.startMeasurement;
      if (error) return resolve({ error });
      const { reserved, committed } = window.full.timings;
      const { snapshot, searchResults } = window.full.state();
      resolve({
        ms: elapsed[0],
        ...(two && { complete: elapsed[1] }),
        ...(action === 'tree' && { siblings: snapshot.window?.order.length }),
        ...(action === 'search' && {
          sourceTiming: window.full.searchTiming(),
          hits: searchResults?.total,
          shown: searchResults?.matches.length,
        }),
        ...(action === 'save' && {
          id: captureId,
          reserved: reserved - start,
          committed: committed - start,
          acknowledged,
        }),
        startedDuringIndex,
        duringIndex: startedDuringIndex && window.buildingIndex,
      });
    }
    function check() {
      const { error, searchError } = window.full.state();
      if (error || searchError) return finish(error || searchError);
      for (const i of two ? [0, 1] : [0]) {
        if (scheduled.has(i) || !ready(i === 1)) continue;
        scheduled.add(i);
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (!ready(i === 1)) {
              scheduled.delete(i);
              return;
            }
            elapsed[i] = performance.now() - start;
            if (elapsed[0] !== undefined && (!two || elapsed[1] !== undefined))
              finish();
          }),
        );
      }
    }
    const type =
      action === 'tree'
        ? 'pointerdown'
        : action === 'search'
          ? 'input'
          : 'keydown';
    const options = { capture: true, signal: events.signal };
    window.startMeasurement = (event) => {
      // Meta itself is not the deletion command.
      if (
        start ||
        event.type !== type ||
        (action === 'trash' && (event as KeyboardEvent).key !== 'Backspace')
      )
        return;
      start = performance.now();
      startedDuringIndex = window.buildingIndex;
      observer.observe(document.body, {
        childList: true,
        attributes: true,
        characterData: true,
        subtree: true,
      });
      document.addEventListener('focusin', check, options);
      document.addEventListener('scroll', check, options);
    };
  });
}

export function searchSample() {
  const result = window.full.state().searchResults!;
  const cards = document.querySelectorAll<HTMLElement>(
    '.note-stream [data-entry-id]',
  );
  if (
    cards.length !== result.matches.length ||
    result.matches.some(({ item }, i) => item.id !== cards[i].dataset.entryId)
  )
    throw Error('Rendered result IDs changed');
  return {
    total: result.total,
    matches: result.matches.map(({ item, lineIndex }) => ({
      id: item.id,
      lineIndex,
    })),
  };
}
