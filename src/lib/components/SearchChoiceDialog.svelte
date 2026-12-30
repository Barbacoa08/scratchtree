<script module lang="ts">
  export interface SearchChoice {
    key: string;
    label: string;
    path?: string;
    disabled?: boolean;
  }

  export interface SearchChoiceList<T extends SearchChoice = SearchChoice> {
    readonly length: number;
    at(index: number): T;
    indexOf(key: string): number;
    // A dense list needs no additional index for keyboard movement.
    readonly enabled?: {
      readonly indices: readonly number[];
      rank(index: number): number;
    };
  }

  function indexChoices(rows: readonly SearchChoice[]): SearchChoiceList {
    const positions = new Map<string, number>();
    const indices: number[] = [];
    const ranks = new Map<number, number>();
    for (const [index, row] of rows.entries()) {
      positions.set(row.key, index);
      if (!row.disabled) {
        ranks.set(index, indices.length);
        indices.push(index);
      }
    }
    return {
      length: rows.length,
      at: (index) => rows[index],
      indexOf: (key) => positions.get(key) ?? -1,
      enabled: { indices, rank: (index) => ranks.get(index) ?? -1 },
    };
  }

  function isChoiceArray(
    choices: readonly SearchChoice[] | SearchChoiceList,
  ): choices is readonly SearchChoice[] {
    return Array.isArray(choices);
  }

  const emptyChoices = indexChoices([]);
</script>

<script lang="ts">
  import { flushSync } from 'svelte';
  let {
    title,
    description,
    searchLabel,
    listLabel,
    emptyMessage,
    searchFailure,
    actionLabel,
    pendingLabel,
    retryLabel,
    destinations,
    searchDestinations,
    inputType = 'search',
    searchId = undefined,
    maxlength,
    pending = false,
    error = '',
    locked = false,
    onconfirm,
    oncancel,
    onquery,
    onretry,
  }: {
    title: string;
    description: string;
    searchLabel: string;
    listLabel: string;
    emptyMessage: string | ((query: string) => string);
    searchFailure?: string;
    actionLabel: string;
    pendingLabel?: string;
    retryLabel?: string;
    destinations: readonly SearchChoice[] | SearchChoiceList;
    searchDestinations?: (
      query: string,
      signal: AbortSignal,
    ) => Promise<SearchChoiceList>;
    inputType?: 'text' | 'search';
    searchId?: string;
    maxlength?: number;
    pending?: boolean;
    error?: string;
    locked?: boolean;
    onconfirm: (key: string) => void;
    oncancel: () => void;
    onquery?: (query: string) => void;
    onretry?: () => void;
  } = $props();
  const uid = $props.id();
  const fieldId = $derived(searchId ?? `${uid}-search`);
  let query = $state('');
  let search: HTMLInputElement;
  const choices = $derived(
    isChoiceArray(destinations) ? indexChoices(destinations) : destinations,
  );
  let results = $state.raw<SearchChoiceList>(emptyChoices);
  let searching = $state(false);
  let searchError = $state('');
  let generation = 0;
  const pageSize = 40;
  let first = $state(0);
  let limit = $state(pageSize);
  function reveal(index: number) {
    if (index >= first && index < limit) return;
    first = Math.min(
      Math.floor(index / pageSize) * pageSize,
      Math.max(0, filtered.length - pageSize),
    );
    limit = Math.min(first + pageSize, filtered.length);
  }
  function scrollResults() {
    if (!list || !filtered.length) return;
    const up = first > 0 && list.scrollTop < 1;
    const down =
      limit < filtered.length &&
      list.scrollTop + list.clientHeight >= list.scrollHeight - 16;
    if (!up && !down) return;
    const anchorIndex = up ? first : limit - 1;
    const anchor = list.querySelector<HTMLElement>(
      `[data-candidate="${anchorIndex}"]`,
    );
    if (!anchor) return;
    const y = anchor.getBoundingClientRect().top;
    flushSync(() => {
      if (up) {
        first = Math.max(0, first - pageSize);
        limit = Math.min(filtered.length, first + 2 * pageSize);
      } else {
        limit = Math.min(filtered.length, limit + pageSize);
        first = Math.max(0, limit - 2 * pageSize);
      }
    });
    list.scrollTop += anchor.getBoundingClientRect().top - y;
  }
  const filtered = $derived(
    searchDestinations ? (searching ? emptyChoices : results) : choices,
  );
  const selectableCount = $derived(
    filtered.enabled?.indices.length ?? filtered.length,
  );
  function selectableAt(rank: number) {
    return filtered.enabled ? filtered.enabled.indices[rank] : rank;
  }
  // Retain the staged option for assistive technology when the user scrolls past it.
  const visibleIndices = $derived.by(() => {
    const indices = Array.from(
      { length: Math.max(0, Math.min(limit, filtered.length) - first) },
      (_, i) => first + i,
    );
    if (activeIndex >= 0 && activeIndex < first) indices.unshift(activeIndex);
    if (activeIndex >= limit) indices.push(activeIndex);
    return indices;
  });
  let currentQuery: AbortController | undefined;
  let active = true;
  let running = false;
  async function run() {
    if (!searchDestinations) return;
    currentQuery?.abort();
    ++generation;
    searching = true;
    searchError = '';
    staged = null;
    first = 0;
    limit = pageSize;
    if (!query.trim()) {
      results = choices;
      searching = false;
      // Prime the index without making browsing or clearing wait for a worker reply.
      if (!running)
        void searchDestinations('', new AbortController().signal).catch(
          () => {},
        );
      return;
    }
    if (running) return;
    running = true;
    try {
      while (active && query.trim()) {
        const owner = generation;
        const value = query;
        try {
          currentQuery = new AbortController();
          const matches = await searchDestinations(value, currentQuery.signal);
          if (!active || owner !== generation) continue;
          results = matches;
        } catch {
          if (!active || owner !== generation) continue;
          results = emptyChoices;
          if (value.trim())
            searchError =
              searchFailure ?? 'Search failed. Type again to retry.';
        }
        searching = false;
        break;
      }
    } finally {
      running = false;
    }
  }
  let list = $state<HTMLElement>();
  let staged = $state<string | null>(null);
  const activeIndex = $derived.by(() => {
    if (staged === null) return selectableCount ? selectableAt(0) : -1;
    const index = filtered.indexOf(staged);
    return filtered.enabled && filtered.enabled.rank(index) < 0 ? -1 : index;
  });
  $effect(() => {
    if (staged === null && selectableCount)
      staged = filtered.at(selectableAt(0)).key;
  });
  function stage(index: number) {
    if (index < 0) return;
    flushSync(() => {
      staged = filtered.at(index).key;
      reveal(index);
    });
    list
      ?.querySelector(`[data-candidate="${index}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }
  let dialog: HTMLDialogElement;
  let action: HTMLButtonElement;
  $effect(() => {
    if (
      error &&
      !pending &&
      dialog?.open &&
      document.activeElement === document.body
    )
      (locked ? action : search)?.focus();
  });
  function mount(node: HTMLDialogElement) {
    dialog = node;
    node.showModal();
    search?.focus();
    void run();
    return {
      destroy: () => {
        active = false;
        currentQuery?.abort();
        node.close();
      },
    };
  }
  function confirm() {
    if (pending) return;
    if (locked && onretry) onretry();
    else if (activeIndex >= 0) onconfirm(filtered.at(activeIndex).key);
  }
  function keydown(event: KeyboardEvent) {
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === 'Tab') {
      const controls = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'input:not(:disabled),[tabindex="0"],button:not(:disabled)',
        ),
      );
      const index = controls.indexOf(document.activeElement as HTMLElement);
      event.preventDefault();
      const direction = event.shiftKey ? -1 : 1;
      const next =
        index < 0
          ? event.shiftKey
            ? controls.length - 1
            : 0
          : (index + direction + controls.length) % controls.length;
      controls[next]?.focus();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!pending) oncancel();
      return;
    }
    const inSearch = event.target === search;
    const inResults = event.target === list;
    if ((inSearch || inResults) && event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) confirm();
      return;
    }
    if (pending || locked) return;
    const unmodified =
      !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey;
    if (
      inSearch &&
      event.key === 'ArrowDown' &&
      unmodified &&
      selectableCount
    ) {
      event.preventDefault();
      list?.focus();
      stage(selectableAt(0));
      return;
    }
    if (!inResults || !unmodified) return;
    const index = filtered.enabled?.rank(activeIndex) ?? activeIndex;
    if (event.key === 'ArrowUp' && index <= 0 && !search.disabled) {
      event.preventDefault();
      search.focus();
      return;
    }
    if (
      selectableCount &&
      ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)
    ) {
      event.preventDefault();
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? selectableCount - 1
            : Math.max(
                0,
                Math.min(
                  selectableCount - 1,
                  index + (event.key === 'ArrowDown' ? 1 : -1),
                ),
              );
      stage(selectableAt(next));
    }
  }
</script>

<!-- Native dialog supplies modal background exclusion and Tab containment. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<dialog
  use:mount
  aria-labelledby={`${uid}-title`}
  aria-describedby={`${uid}-summary`}
  aria-busy={pending}
  onkeydown={keydown}
  oncancel={(event) => {
    event.preventDefault();
    if (!pending) oncancel();
  }}
  onclick={(event) => {
    if (event.target !== dialog || pending) return;
    const bounds = dialog.getBoundingClientRect();
    if (
      event.clientX < bounds.left ||
      event.clientX > bounds.right ||
      event.clientY < bounds.top ||
      event.clientY > bounds.bottom
    )
      oncancel();
  }}
>
  <h2 id={`${uid}-title`}>{title}</h2>
  <p id={`${uid}-summary`}>{description}</p>
  <label for={fieldId}>{searchLabel}</label>
  <input
    id={fieldId}
    type={inputType}
    {maxlength}
    autocorrect="off"
    autocapitalize="none"
    spellcheck="false"
    bind:this={search}
    value={query}
    disabled={pending || locked}
    oninput={(event) => {
      query = event.currentTarget.value;
      staged = null;
      first = 0;
      limit = pageSize;
      onquery?.(query);
      void run();
      if (list) list.scrollTop = 0;
    }}
  />
  <div class="results-area">
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div
      class="destinations"
      role="listbox"
      aria-label={listLabel}
      aria-busy={searching}
      tabindex="0"
      bind:this={list}
      onscroll={scrollResults}
      aria-activedescendant={activeIndex >= 0
        ? `${uid}-option-${activeIndex}`
        : undefined}
      aria-disabled={pending || locked}
    >
      {#each visibleIndices as index (filtered.at(index).key)}
        {@const destination = filtered.at(index)}
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
        <div
          role="option"
          id={`${uid}-option-${index}`}
          data-destination={destination.key}
          data-candidate={index}
          aria-setsize={filtered.length}
          aria-posinset={index + 1}
          aria-disabled={destination.disabled || undefined}
          aria-selected={activeIndex === index}
          aria-label={destination.path
            ? `${destination.label}, ${destination.path}`
            : destination.label}
          class:offscreen={index < first || index >= limit}
          class:staged={activeIndex === index}
          onpointerdown={(event) => event.preventDefault()}
          onclick={() => {
            if (!pending && !locked && !destination.disabled)
              staged = destination.key;
            list?.focus();
          }}
        >
          <span>{destination.label}</span>
          {#if destination.path}<small>{destination.path}</small>{/if}
        </div>
      {/each}
    </div>
    {#if searchError}
      <p class="search-message" role="alert">{searchError}</p>
    {:else if !searching && !filtered.length}
      <p class="search-message" role="status">
        {typeof emptyMessage === 'function'
          ? emptyMessage(query)
          : emptyMessage}
      </p>
    {/if}
  </div>
  {#if error}<p role="alert">{error}</p>{/if}
  <div class="actions">
    <button disabled={pending} onclick={oncancel}>Cancel</button>
    <button
      bind:this={action}
      disabled={pending || (activeIndex < 0 && !(locked && onretry))}
      onclick={confirm}
      >{pending
        ? (pendingLabel ?? actionLabel)
        : locked
          ? (retryLabel ?? actionLabel)
          : actionLabel}</button
    >
  </div>
</dialog>

<style>
  dialog {
    width: min(32rem, calc(100vw - 2rem));
    height: 80dvh;
    box-sizing: border-box;
    overflow: auto;
    border: 1px solid var(--popup-border);
    border-radius: 0.75rem;
    padding: 1.25rem;
    background: var(--popup-background);
    color: var(--popup-text);
    box-shadow: 0 1rem 4rem var(--overlay-shadow);
  }
  dialog[open] {
    display: flex;
    flex-direction: column;
  }
  h2,
  p,
  .actions {
    flex-shrink: 0;
  }
  dialog::backdrop {
    background: var(--overlay-shadow);
  }
  h2 {
    margin: 0 0 0.75rem;
    font-size: 1.15rem;
  }
  p {
    margin: 0.75rem 0;
  }
  input {
    min-width: 0;
    margin: 0.5rem 0 0;
    padding: 0.5rem;
    color: inherit;
    background: var(--control);
    border: 1px solid var(--border);
    border-radius: 0.4rem 0.4rem 0 0;
    font: inherit;
  }
  .results-area {
    flex: 1 0 4rem;
    min-height: 4rem;
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  }
  .search-message {
    grid-area: 1 / 1;
    align-self: start;
    margin: 0;
    padding: 0.65rem 0.75rem;
    overflow-wrap: anywhere;
    pointer-events: none;
  }
  .destinations {
    position: relative;
    grid-area: 1 / 1;
    min-height: 0;
    overflow-anchor: none;
    scrollbar-gutter: stable;
    overflow: auto;
    border: 1px solid var(--border);
    border-top: 0;
    border-radius: 0 0 0.4rem 0.4rem;
  }
  [role='option'] {
    padding: 0.65rem 0.75rem;
    cursor: pointer;
    overflow-wrap: anywhere;
  }
  [role='option'][aria-disabled='true'] {
    cursor: default;
    color: var(--muted);
  }
  [role='option'].offscreen {
    position: absolute;
    inset: 0 auto auto 0;
    width: 1px;
    height: 1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
  [role='option'].staged {
    background: var(--nav-background);
    color: var(--nav-text);
    box-shadow: inset 3px 0 var(--focus);
  }
  [role='option'] span,
  small {
    display: block;
  }
  small {
    color: var(--muted);
    margin-top: 0.2rem;
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 1rem;
  }
  button {
    border: 1px solid var(--border);
    border-radius: 0.35rem;
    color: inherit;
    background: var(--control);
    padding: 0.5rem 0.85rem;
    font: inherit;
  }
  button:disabled {
    opacity: 0.6;
  }
  :focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
  }
  input:focus-visible,
  .destinations:focus-visible {
    outline-offset: -2px;
  }
  @media (max-height: 42rem) {
    dialog {
      padding: 0.75rem;
    }
    h2,
    p {
      margin-block: 0.25rem;
    }
    .actions {
      margin-top: 0.5rem;
    }
  }
</style>
