<script lang="ts">
  import { flushSync } from 'svelte';
  import type { Location } from '../domain/notes';
  export type MoveDestination = {
    key: string;
    label: string;
    path: string;
    location: Location;
  };
  let {
    destinations,
    searchDestinations,
    count,
    pending,
    error,
    locked,
    onconfirm,
    oncancel,
  }: {
    destinations: MoveDestination[];
    searchDestinations: (
      query: string,
      signal: AbortSignal,
    ) => Promise<string[] | null>;
    count: number;
    pending: boolean;
    error: string;
    locked: boolean;
    onconfirm: (location: Location) => void;
    oncancel: () => void;
  } = $props();
  let query = $state('');
  let search: HTMLInputElement;
  const byId = $derived(new Map(destinations.map((row) => [row.key, row])));
  let results = $state.raw<MoveDestination[]>([]);
  let searching = $state(true);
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
  let filtered = $derived(searching ? [] : results);
  // Retain the staged option for assistive technology when the user scrolls past it.
  const visibleIndices = $derived.by(() => {
    const indices = Array.from(
      { length: Math.max(0, Math.min(limit, filtered.length) - first) },
      (_, i) => first + i,
    );
    if (staged < first && filtered[staged]) indices.unshift(staged);
    if (staged >= limit && filtered[staged]) indices.push(staged);
    return indices;
  });
  let currentQuery: AbortController | undefined;
  let active = true;
  let running = false;
  async function run() {
    currentQuery?.abort();
    ++generation;
    searching = true;
    searchError = '';
    staged = 0;
    first = 0;
    limit = pageSize;
    if (!query.trim()) {
      results = destinations;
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
          const ids = await searchDestinations(value, currentQuery.signal);
          if (!active || owner !== generation) continue;
          if (ids) {
            const lookup = byId;
            const ordered: MoveDestination[] = [];
            for (const id of ids) {
              const destination = lookup.get(id);
              if (destination) ordered.push(destination);
            }
            results = ordered;
          } else results = destinations;
        } catch {
          if (!active || owner !== generation) continue;
          results = value.trim() ? [] : destinations;
          if (value.trim())
            searchError = 'Destination search failed. Type again to retry.';
        }
        searching = false;
        break;
      }
    } finally {
      running = false;
    }
  }
  let list = $state<HTMLElement>();
  let staged = $state(0);
  let dialog: HTMLDialogElement;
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
    if (!pending && filtered[staged]) onconfirm(filtered[staged].location);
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
    if (pending || locked || !filtered.length) return;
    const unmodified =
      !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey;
    if (inSearch && event.key === 'ArrowDown' && unmodified) {
      event.preventDefault();
      flushSync(() => {
        staged = 0;
        reveal(0);
      });
      list?.focus();
      if (list) list.scrollTop = 0;
      return;
    }
    if (!inResults) return;
    if (event.key === 'ArrowUp' && staged === 0 && unmodified) {
      event.preventDefault();
      search.focus();
      return;
    }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      staged =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? filtered.length - 1
            : Math.max(
                0,
                Math.min(
                  filtered.length - 1,
                  staged + (event.key === 'ArrowDown' ? 1 : -1),
                ),
              );
      flushSync(() => reveal(staged));
      list
        ?.querySelector(`[data-candidate="${staged}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    }
  }
</script>

<!-- Native dialog supplies modal background exclusion and Tab containment. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<dialog
  use:mount
  aria-label="Move notes"
  aria-describedby="move-summary"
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
  <h2>Move notes</h2>
  <p id="move-summary">
    Choose a destination for {count}
    {count === 1 ? 'note' : 'notes'}. Independently deleted descendants stay in
    Trash when their parent moves to Root.
  </p>
  <label for="move-search">Search destinations</label>
  <input
    id="move-search"
    type="search"
    autocorrect="off"
    autocapitalize="none"
    spellcheck="false"
    bind:this={search}
    value={query}
    disabled={pending || locked}
    oninput={(event) => {
      query = event.currentTarget.value;
      void run();
      if (list) list.scrollTop = 0;
    }}
  />
  <div class="results-area">
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div
      class="destinations"
      role="listbox"
      aria-label="Destination"
      aria-busy={searching}
      tabindex="0"
      bind:this={list}
      onscroll={scrollResults}
      aria-activedescendant={filtered.length
        ? `move-destination-${staged}`
        : undefined}
      aria-disabled={pending || locked}
    >
      {#each visibleIndices as index (filtered[index].key)}
        {@const destination = filtered[index]}
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
        <div
          role="option"
          id={`move-destination-${index}`}
          data-destination={destination.key}
          data-candidate={index}
          aria-setsize={filtered.length}
          aria-posinset={index + 1}
          aria-selected={staged === index}
          aria-label={destination.path
            ? `${destination.label}, ${destination.path}`
            : destination.label}
          class:offscreen={index < first || index >= limit}
          class:staged={staged === index}
          onpointerdown={(event) => event.preventDefault()}
          onclick={() => {
            if (!pending && !locked) staged = index;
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
      <p class="search-message" role="status">No matching destinations.</p>
    {/if}
  </div>
  {#if error}<p role="alert">{error}</p>{/if}
  <div class="actions">
    <button disabled={pending} onclick={oncancel}>Cancel</button>
    <button disabled={pending || !filtered.length} onclick={confirm}
      >{pending ? 'Moving…' : locked ? 'Retry move' : 'Move'}</button
    >
  </div>
</dialog>

<style>
  dialog {
    width: min(32rem, calc(100vw - 2rem));
    height: 80dvh;
    max-height: 100dvh;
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
