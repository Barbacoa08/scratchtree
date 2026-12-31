<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { EditorState } from '@codemirror/state';
  import ItemCard, {
    type PendingNote,
  } from '../../../src/lib/components/ItemCard.svelte';
  import MarkdownEditor from '../../../src/lib/components/MarkdownEditor.svelte';
  import MoveDialog from '../../../src/lib/components/MoveDialog.svelte';
  import TreeIcon from '../../../src/lib/components/TreeIcon.svelte';
  import type { Item, Location } from '../../../src/lib/domain/notes';
  import { composeKey, itemLabel } from '../../../src/lib/domain/hierarchy';
  import {
    providePastePreference,
    providePasteOverflow,
  } from '../../../src/lib/platform/paste-preference';
  import type { CatalogModel, CatalogState } from './model';

  let { model }: { model: CatalogModel } = $props();
  const editorStates = new Map<string, EditorState>();
  const cards = new Map<string, ItemCard>();
  const locations = new Map<string, string>();
  let view = $state.raw<CatalogState>();
  let selected = $state('');
  let composer = $state<MarkdownEditor>();
  let stream = $state<HTMLElement>();
  let composeSource = $state('');
  let inputGeneration = 0;
  let checkpointTimer: ReturnType<typeof setTimeout> | undefined;
  let checkpointing: Promise<boolean> | undefined;
  let editTimer: ReturnType<typeof setTimeout> | undefined;
  let savingEdit: Promise<boolean> | undefined;
  let edit = $state.raw<{
    id: string;
    source: string;
    original: string;
    baseline?: number;
  }>();
  let localError = $state('');
  let moving = $state(false);
  let expanded = $state<Record<string, boolean>>({});
  const noop = () => {};
  let searchLimit = $state(8);
  let reader = 0;
  let reveal = 0;
  let scrollFrame = 0;
  let programmaticScroll = 0;
  let paging = false;
  let requestedStart: number | undefined;
  let pendingReveal: string | undefined;
  const rowEstimate = 48;
  const sameLocation = (a: Location, b: Location) =>
    a.scope === b.scope && a.itemId === b.itemId;
  const page = $derived(view?.page);
  const key = $derived(page ? composeKey(page.location) : 'compose');
  const drafts = $derived(
    new Map(page?.drafts.map((draft) => [draft.key, draft.markdown])),
  );
  const matches = $derived(view?.results?.matches ?? []);
  const savedRows = $derived(
    view?.query.trim()
      ? matches.slice(0, searchLimit)
      : (page?.items.map((item) => ({ item, lineIndex: undefined })) ?? []),
  );
  const activeItem = $derived(
    savedRows.find(({ item }) => item.id === selected)?.item,
  );
  const locked = $derived(!!view?.destinations);
  const pending = $derived.by((): PendingNote | undefined => {
    const capture = view?.pending;
    if (
      capture &&
      page &&
      sameLocation(capture.location, page.location) &&
      !view?.query.trim()
    )
      return {
        id: capture.id,
        markdown: capture.markdown,
        pending: true,
        status: 'saving',
      };
  });
  const top = $derived(
    page && !view?.query.trim() ? page.start * rowEstimate : 0,
  );
  const bottom = $derived(
    page && !view?.query.trim()
      ? Math.max(0, page.total - page.start - page.items.length) * rowEstimate
      : 0,
  );
  const rootLabel = $derived(
    page?.location.scope === 'trash' ? 'Trash' : 'Root',
  );
  const heading = $derived(
    page?.location.itemId
      ? `${rootLabel} / ${locations.get(page.location.itemId) ?? 'Note tree'}`
      : rootLabel,
  );

  providePastePreference(() => true);
  providePasteOverflow(
    () => (localError = 'This paste exceeds the editor source limit.'),
  );

  onMount(() => {
    const unsubscribe = model.subscribe((next) => {
      const previous = view;
      if (
        !previous ||
        !sameLocation(previous.page.location, next.page.location)
      ) {
        const compose = composeKey(next.page.location);
        composeSource =
          next.page.drafts.find((draft) => draft.key === compose)?.markdown ??
          '';
        selected = '';
        edit = undefined;
        pendingReveal = undefined;
        scrollToStart();
      }
      if (next.query !== previous?.query) {
        searchLimit = 8;
        selected = '';
        scrollToStart();
      }
      view = next;
      if (
        next.pending &&
        next.pending.id !== previous?.pending?.id &&
        sameLocation(next.pending.location, next.page.location)
      ) {
        pendingReveal = next.pending.id;
        reveal++;
      } else if (
        !next.pending &&
        pendingReveal &&
        next.page.order.includes(pendingReveal)
      ) {
        const captured = pendingReveal;
        pendingReveal = undefined;
        selected = captured;
        void showCapture(captured);
      }
    });
    return () => {
      clearTimeout(checkpointTimer);
      clearTimeout(editTimer);
      unsubscribe();
      reader++;
      reveal++;
      cancelAnimationFrame(scrollFrame);
    };
  });

  $effect(() => {
    if (searchLimit >= matches.length) return;
    const initial = searchLimit === 8;
    let task: ReturnType<typeof setTimeout> | undefined;
    let frame = requestAnimationFrame(() => {
      if (initial) {
        frame = requestAnimationFrame(() => {
          // Finish painting the usable first page before offscreen Markdown
          // starts measuring. A new query cancels the old batch.
          task = setTimeout(() => (searchLimit += 12), 0);
        });
      } else searchLimit += 12;
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(task);
    };
  });

  function revealPending(node: HTMLElement, id: string) {
    // The last spacer can span thousands of offscreen siblings. Reveal the
    // pending card as it mounts, before the next page and layout arrive.
    if (id === pendingReveal) node.scrollIntoView({ block: 'nearest' });
    return () => {};
  }
  function scrollToStart() {
    if (stream) stream.scrollTop = 0;
  }
  function scrollCard(id: string, capture = false) {
    const selector = capture
      ? `[data-pending-capture="${id}"], [data-entry-id="${id}"]`
      : `[data-entry-id="${id}"]`;
    stream?.querySelector(selector)?.scrollIntoView({ block: 'nearest' });
  }
  async function showCapture(id: string) {
    const token = ++reveal;
    await tick();
    if (token === reveal) scrollCard(id, true);
  }
  async function action(run: () => Promise<void>) {
    localError = '';
    try {
      await run();
      return !view?.error;
    } catch (error) {
      localError = error instanceof Error ? error.message : String(error);
      return false;
    }
  }
  async function revealOrdinal(index: number) {
    const current = page;
    const id = current?.order[index];
    if (!current || !id) return;
    const token = ++reader;
    selected = id;
    if (
      index < current.start ||
      index >= current.start + current.items.length
    ) {
      const start = Math.max(
        0,
        Math.min(current.total - Math.max(12, current.items.length), index - 3),
      );
      programmaticScroll++;
      try {
        if (!(await action(() => model.scroll(start)))) return;
        await tick();
        if (
          token === reader &&
          page &&
          sameLocation(current.location, page.location) &&
          stream
        ) {
          stream.scrollTop =
            (page.start + Math.max(0, index - page.start - 3)) * rowEstimate;
          scrollCard(id);
        }
      } finally {
        requestAnimationFrame(() => programmaticScroll--);
      }
    } else {
      await tick();
      if (token === reader) scrollCard(id);
    }
  }
  function scrolled() {
    if (
      scrollFrame ||
      programmaticScroll ||
      pending ||
      edit ||
      view?.query.trim()
    )
      return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      const current = page;
      if (
        !stream ||
        !current ||
        programmaticScroll ||
        pending ||
        edit ||
        view?.query.trim()
      )
        return;
      const y = stream.scrollTop;
      const endOfPage = stream.scrollHeight - bottom;
      if (y >= top && y + stream.clientHeight <= endOfPage) return;
      const estimate =
        y < top
          ? Math.floor(y / rowEstimate) - 3
          : current.start +
            current.items.length -
            3 +
            Math.max(0, Math.floor((y - endOfPage) / rowEstimate));
      const end = Math.max(
        0,
        current.total - Math.max(12, current.items.length),
      );
      const start = Math.max(0, Math.min(estimate, end));
      if (current.start === start) return;
      requestedStart = start;
      if (paging) return;
      void pageScroll();
    });
  }
  async function pageScroll() {
    paging = true;
    try {
      while (requestedStart !== undefined) {
        const start = requestedStart;
        requestedStart = undefined;
        if (!(await action(() => model.scroll(start)))) break;
      }
    } finally {
      paging = false;
    }
  }
  function bindCard(id: string, card: ItemCard | null) {
    if (card) cards.set(id, card);
    else cards.delete(id);
  }
  function choose(id: string) {
    selected = id;
    stream?.focus({ preventScroll: true });
  }
  function changeComposer(markdown: string) {
    composeSource = markdown;
    const generation = ++inputGeneration;
    clearTimeout(checkpointTimer);
    function schedule() {
      checkpointTimer = setTimeout(() => {
        if (generation !== inputGeneration) return;
        if (model.busy || checkpointing || savingEdit) schedule();
        else void flushComposer();
      }, 300);
    }
    schedule();
  }
  async function flushComposer() {
    if (checkpointing && !(await checkpointing)) return false;
    if (model.busy || savingEdit) return false;
    clearTimeout(checkpointTimer);
    const generation = inputGeneration;
    const source = composeSource;
    if ((drafts.get(key) ?? '') === source) return true;
    const owner = key;
    const save = action(() => model.checkpointComposer(owner, source));
    checkpointing = save;
    try {
      return (await save) && generation === inputGeneration && owner === key;
    } finally {
      if (checkpointing === save) checkpointing = undefined;
    }
  }
  async function navigate(location: Location, target?: string) {
    const generation = inputGeneration;
    const active = ++reader;
    if (edit && !(await finishEdit(false))) return;
    if (!(await flushComposer())) return;
    const current = () =>
      generation === inputGeneration && active === reader && !edit;
    if (
      !current() ||
      !(await action(() => model.navigate(location, current))) ||
      !current()
    )
      return;
    if (target && page) await revealOrdinal(page.order.indexOf(target));
    else if (page?.items[0]) selected = page.items[0].id;
    await tick();
    if (selected) stream?.focus({ preventScroll: true });
    else composer?.focus();
  }
  function enter(item: Item) {
    if (!page) return;
    if (view?.query.trim()) {
      void navigate(
        { scope: page.location.scope, itemId: item.parentId },
        item.id,
      );
    } else if (item.kind === 'tree') {
      locations.set(item.id, itemLabel(item));
      void navigate({ scope: page.location.scope, itemId: item.id });
    }
  }
  async function startEdit(item: Item, atEnd = true) {
    if (locked || (edit && !(await finishEdit(false)))) return;
    selected = item.id;
    const body = stream?.querySelector(
      `[data-entry-id="${item.id}"] .note-body`,
    );
    edit = {
      id: item.id,
      source: drafts.get(item.id) ?? item.markdown,
      original: item.markdown,
      baseline: body?.getBoundingClientRect().height,
    };
    await tick();
    if (edit?.id === item.id) cards.get(item.id)?.focus({ end: atEnd });
  }
  function changeEdit(id: string, source: string) {
    if (edit?.id !== id) return;
    edit = { ...edit, source };
    clearTimeout(editTimer);
    const schedule = () => {
      editTimer = setTimeout(() => {
        if (edit?.id !== id || edit.source !== source) return;
        if (model.busy || savingEdit || checkpointing) schedule();
        else void saveEdit();
      }, 300);
    };
    schedule();
  }

  async function saveEdit() {
    if (savingEdit && !(await savingEdit)) return false;
    const current = edit;
    if (!current || current.source === current.original) return true;
    const save = action(() => model.edit(current.id, current.source));
    savingEdit = save;
    try {
      if (!(await save)) return false;
      // A later keystroke may even restore the old source. Compare it to
      // the new durable baseline, not the text at editor mount.
      if (edit?.id !== current.id) return false;
      edit = { ...edit, original: current.source };
      return true;
    } finally {
      if (savingEdit === save) savingEdit = undefined;
    }
  }
  async function finishEdit(focus = true) {
    const current = edit;
    if (!current) return true;
    if (checkpointing && !(await checkpointing)) return false;
    if (model.busy && !savingEdit) return false;
    clearTimeout(editTimer);
    if (!(await saveEdit())) return false;
    if (edit?.id !== current.id || edit.source !== current.source) return false;
    edit = undefined;
    if (focus) {
      await tick();
      stream?.focus({ preventScroll: true });
    }
    return true;
  }
  async function submit() {
    if (!composeSource.trim() || pending || locked) return;
    const generation = inputGeneration;
    const owner = key;
    if (edit && !(await finishEdit(false))) return;
    if (model.busy && !checkpointing) return;
    clearTimeout(checkpointTimer);
    if (checkpointing && !(await checkpointing)) return;
    if (generation !== inputGeneration || owner !== key || model.busy) return;
    inputGeneration++;
    const source = composeSource;
    composer?.focus();
    composeSource = '';
    composer?.startDraft();
    void action(() => model.submit(source)).then((ok) => {
      if (!ok && !composeSource && !model.state.refreshFailed)
        composeSource = source;
    });
  }
  async function trash(id: string) {
    if (!page || page.location.scope === 'trash' || locked) return;
    const ordinal = page.order.indexOf(id);
    if (!(await action(() => model.trash(id))) || !page) return;
    selected = '';
    if (!view?.query.trim() && page.total)
      await revealOrdinal(Math.max(0, Math.min(ordinal, page.total - 1)));
    stream?.focus({ preventScroll: true });
  }
  async function move(location: Location) {
    moving = true;
    try {
      if (await action(() => model.move(location))) {
        await tick();
        stream?.focus({ preventScroll: true });
      }
    } finally {
      moving = false;
    }
  }
  function copy(source: string) {
    void action(() => navigator.clipboard.writeText(source));
  }
  function disableExternalLinks(node: HTMLElement) {
    function disableLinks() {
      for (const link of node.querySelectorAll<HTMLAnchorElement>(
        'a[data-external-url]',
      )) {
        link.setAttribute('aria-disabled', 'true');
        link.removeAttribute('href');
        link.tabIndex = -1;
      }
    }
    disableLinks();
    const observer = new MutationObserver(disableLinks);
    observer.observe(node, { childList: true, subtree: true });
    return () => observer.disconnect();
  }
  function selectResult(index: number) {
    const id = matches[index]?.item.id;
    if (!id) return;
    selected = id;
    searchLimit = Math.max(searchLimit, index + 1);
    void tick().then(() => scrollCard(id));
  }
  function searchKeys(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Tab' && !event.shiftKey && matches.length) {
      event.preventDefault();
      stream?.focus({ preventScroll: true });
      if (!selected) selectResult(0);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      void action(() => model.search(''));
      stream?.focus({ preventScroll: true });
    }
  }
  function commands(event: KeyboardEvent) {
    if (
      event.target !== stream ||
      event.isComposing ||
      event.altKey ||
      event.defaultPrevented ||
      locked ||
      !page
    )
      return;
    const command = event.metaKey || event.ctrlKey;
    const pressed = event.key.toLowerCase();
    if (command && pressed === 'backspace' && selected) void trash(selected);
    else if (command) return;
    else if (pressed === 'e' && activeItem) void startEdit(activeItem);
    else if ((pressed === 'enter' || pressed === 'arrowright') && activeItem)
      enter(activeItem);
    else if (pressed === 'm' && selected)
      void action(() => model.openMove(selected));
    else if (pressed === 'x' && activeItem)
      void action(() => model.done(activeItem.id));
    else if (pressed === ' ' && !edit) composer?.focus();
    else if (pressed === 'arrowleft' && page.location.itemId !== null)
      void navigate(
        { scope: page.location.scope, itemId: null },
        page.location.itemId,
      );
    else if (
      pressed === 'arrowup' ||
      pressed === 'arrowdown' ||
      pressed === 'home' ||
      pressed === 'end'
    ) {
      const count = view?.query.trim() ? matches.length : page.total;
      const at = view?.query.trim()
        ? matches.findIndex(({ item }) => item.id === selected)
        : page.order.indexOf(selected);
      const next =
        pressed === 'home'
          ? 0
          : pressed === 'end'
            ? count - 1
            : Math.max(
                0,
                Math.min(count - 1, at + (pressed === 'arrowup' ? -1 : 1)),
              );
      if (view?.query.trim()) selectResult(next);
      else void revealOrdinal(next);
    } else return;
    event.preventDefault();
  }
</script>

{#if view && page}
  <main>
    <header class="app-header"><h1>{heading}</h1></header>
    <div
      class="workspace"
      data-catalog-location={page.location.itemId ?? 'root'}
      data-catalog-total={view.results?.total ?? page.total}
      data-catalog-indexed={view.indexed ? 'yes' : 'no'}
      data-catalog-selected={selected}
      data-catalog-search-rendered={view.query.trim() ? savedRows.length : 0}
    >
      <aside class="sidebar" aria-label="Editor navigation">
        <div class="sidebar-search">
          <label for="catalog-search">Search saved notes</label>
          <input
            id="catalog-search"
            type="search"
            value={view.query}
            oninput={(event) => {
              const query = event.currentTarget.value;
              void action(() => model.search(query));
            }}
            onkeydown={searchKeys}
          />
        </div>
        <nav aria-label="Trees" class="tree-list">
          <button
            class="tree-link"
            type="button"
            onclick={() => void navigate({ scope: 'live', itemId: null })}
            >Root</button
          >
          {#each view.roots as tree (tree.id)}
            <button
              class="tree-link"
              type="button"
              aria-label={`Open tree ${itemLabel(tree)}`}
              aria-current={page.location.itemId === tree.id
                ? 'page'
                : undefined}
              onclick={() => {
                locations.set(tree.id, itemLabel(tree));
                void navigate({ scope: 'live', itemId: tree.id });
              }}
            >
              <TreeIcon color={tree.color} /><span class="tree-name"
                >{itemLabel(tree)}</span
              >
            </button>
          {/each}
        </nav>
        <button
          type="button"
          onclick={() => void navigate({ scope: 'trash', itemId: null })}
          >Trash</button
        >
      </aside>
      <section class="notes-column" aria-label="Notes editor">
        <div class="stream-header">
          {#if view.results}<span role="status"
              >{view.results.total}
              {view.results.total === 1 ? 'result' : 'results'} found · {matches.length}
              shown</span
            >{/if}
        </div>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
        <section
          class="note-stream"
          tabindex="0"
          aria-label="Note stream"
          bind:this={stream}
          onscroll={scrolled}
          onkeydown={commands}
        >
          {#if top}<div aria-hidden="true" style:height={`${top}px`}></div>{/if}
          {#each savedRows as { item, lineIndex } (item.id)}
            <ItemCard
              bind:this={
                () => cards.get(item.id), (card) => bindCard(item.id, card)
              }
              {item}
              commandLabel="Command"
              selected={selected === item.id}
              primary={selected === item.id}
              permanent={page.location.scope === 'trash'}
              editing={edit?.id === item.id}
              source={edit?.id === item.id ? edit.source : item.markdown}
              baseline={edit?.id === item.id ? edit.baseline : undefined}
              states={editorStates}
              readOnly={locked}
              disabled={locked || page.location.scope === 'trash'}
              expanded={!!expanded[item.id]}
              outsideSearch={false}
              matchedLine={lineIndex}
              location={view.query.trim()
                ? item.parentId
                  ? (locations.get(item.parentId) ?? rootLabel)
                  : rootLabel
                : ''}
              reorderable={false}
              reorderDisabled={true}
              dragDisabled={true}
              selectionDisabled={locked}
              dropEdge={null}
              observeCard={disableExternalLinks}
              onselect={(event) => {
                if (
                  !(event.target as Element).closest(
                    'a,button,[contenteditable]',
                  )
                )
                  choose(item.id);
              }}
              onselectbutton={() => choose(item.id)}
              ondoubleclick={(event) => {
                if (
                  (event.target as Element).closest(
                    'a,button,[contenteditable]',
                  )
                )
                  return;
                if (view?.query.trim()) enter(item);
                else void startEdit(item, false);
              }}
              onedit={() => void startEdit(item)}
              ondelete={() => void trash(item.id)}
              ondone={() => void action(() => model.done(item.id))}
              oncopy={() => copy(item.markdown)}
              oncopycode={copy}
              onsource={(source) => changeEdit(item.id, source)}
              onsubmit={() => void finishEdit()}
              onfinish={() => void finishEdit()}
              onexpand={(value) => (expanded[item.id] = value)}
              onhandleselect={noop}
              onselectionpointer={noop}
              onblur={noop}
              onfocus={noop}
              oncontext={noop}
              onopen={noop}
              ondragstart={noop}
              ondragend={noop}
              ondragover={noop}
              ondragleave={noop}
              ondrop={noop}
              onmovekey={noop}
            />
          {/each}
          {#if bottom}<div
              aria-hidden="true"
              style:height={`${bottom}px`}
            ></div>{/if}
          {#if pending}
            <ItemCard
              item={pending}
              observeCard={revealPending}
              commandLabel="Command"
              selected={false}
              primary={false}
              permanent={false}
              editing={false}
              source={pending.markdown}
              states={editorStates}
              readOnly={true}
              disabled={true}
              expanded={false}
              outsideSearch={false}
              location=""
              reorderable={false}
              reorderDisabled={true}
              dragDisabled={true}
              selectionDisabled={true}
              dropEdge={null}
              onselect={noop}
              onselectbutton={noop}
              ondoubleclick={noop}
              onedit={noop}
              ondelete={noop}
              ondone={noop}
              oncopy={noop}
              oncopycode={noop}
              onsource={noop}
              onsubmit={noop}
              onfinish={noop}
              onexpand={noop}
              onhandleselect={noop}
              onselectionpointer={noop}
              onblur={noop}
              onfocus={noop}
              oncontext={noop}
              onopen={noop}
              ondragstart={noop}
              ondragend={noop}
              ondragover={noop}
              ondragleave={noop}
              ondrop={noop}
              onmovekey={noop}
            />
          {:else if !savedRows.length}<p class="empty-stream">
              {view.query.trim()
                ? 'No saved notes match your search.'
                : 'Capture your first note below.'}
            </p>{/if}
        </section>
        <section class="composer" aria-label="Capture note">
          <MarkdownEditor
            bind:this={composer}
            contextKey={key}
            label="New note Markdown"
            states={editorStates}
            source={composeSource}
            readOnly={locked}
            onchange={changeComposer}
            onsubmit={submit}
            oncancel={() => stream?.focus({ preventScroll: true })}
          />
          <div class="composer-footer">
            <p class="hint">Enter saves · Shift Enter adds a line</p>
            <button
              type="button"
              disabled={!composeSource.trim() || !!pending || locked}
              onclick={submit}>Save note</button
            >
          </div>
        </section>
        {#if localError || view.error}<p
            class="workspace-feedback"
            role="alert"
          >
            {localError || view.error}
          </p>{/if}
      </section>
    </div>
  </main>
  {#if view.destinations}
    <MoveDialog
      destinations={view.destinations}
      searchDestinations={(query, signal) => model.moveQuery(query, signal)}
      count={1}
      pending={moving}
      locked={moving}
      error={view.error || localError}
      onconfirm={(location) => void move(location)}
      oncancel={() => {
        model.closeMove();
        void tick().then(() => stream?.focus({ preventScroll: true }));
      }}
    />
  {/if}
{/if}
