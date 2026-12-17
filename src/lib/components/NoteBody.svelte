<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { EditorState } from '@codemirror/state';
  import MarkdownEditor from './MarkdownEditor.svelte';
  import MarkdownView from './MarkdownView.svelte';
  import {
    PREVIEW_ROWS,
    renderMarkdownBlocks,
    singleRowCardSource,
    prepareMarkdownContext,
  } from '../domain/markdown';
  import {
    countRenderedRows,
    firstPreviewLine,
    hasMultipleEditorRows,
    measureEditLine,
    savedLineCenter,
  } from '../workspace/rendered-lines';
  import { cardLayout } from '../workspace/card-layout';
  let {
    id,
    markdown,
    source,
    editing,
    pending,
    alignSingleRow,
    baseline,
    readOnly,
    states,
    onchange,
    onsubmit,
    oncancel,
    onblur,
    onfocus,
    onopen,
    oncopycode,
    oncontext,
    expanded,
    matchedLine,
    onexpand,
    onfirstline,
    onmarkerlayout,
  }: {
    expanded: boolean;
    matchedLine?: number;
    onexpand: (expanded: boolean) => void;
    onfirstline: (center: number | undefined) => void;
    onmarkerlayout?: (multiline: boolean, bottom: number) => void;
    id: string;
    markdown: string;
    source: string;
    editing: boolean;
    pending: boolean;
    alignSingleRow: boolean;
    baseline?: number;
    readOnly: boolean;
    states: Map<string, EditorState>;
    onchange: (source: string) => void;
    onsubmit: () => void;
    oncancel: () => void;
    onblur: () => void;
    onfocus: () => void;
    onopen: (url: string) => void;
    oncopycode: (code: string) => void;
    oncontext: (fenced: boolean) => void;
  } = $props();
  let body: HTMLDivElement;
  let editor = $state<MarkdownEditor>();
  let rendered: HTMLDivElement | undefined = $state();
  let baselineMirror: HTMLDivElement | undefined = $state();
  let savedRows = $state(0);
  let singleEditRowHeight = $state<number>();
  let blocks = $derived(renderMarkdownBlocks(markdown));
  let alignedSource = $derived(
    alignSingleRow
      ? editing
        ? singleRowCardSource(source)
        : blocks.singleRow
      : undefined,
  );
  let showOriginal = $state(false);
  let titleProbe = $state<HTMLDivElement>();
  let firstLineWrapped = $state(false);
  let prepared = $derived(
    matchedLine === undefined ? undefined : prepareMarkdownContext(markdown),
  );
  let knownLong = $derived(prepared?.long ?? false);
  let context = $derived(
    !editing &&
      (savedRows > PREVIEW_ROWS || knownLong) &&
      matchedLine !== undefined &&
      (matchedLine > 0 || firstLineWrapped),
  );
  $effect(() => {
    id;
    matchedLine;
    showOriginal = false;
  });
  $effect(() => {
    const probe = titleProbe;
    if (!probe) return;
    function checkWrap() {
      const line = firstPreviewLine(probe!);
      firstLineWrapped =
        probe!.getBoundingClientRect().height > line.height + 1;
    }
    const observer = new ResizeObserver(checkWrap);
    observer.observe(probe);
    checkWrap();
    return () => observer.disconnect();
  });
  let naturalHeight = $state(0);
  let cap = $state(Infinity);
  let firstLineHeight = $state(20);
  let firstLineOffset = $state(0);
  let changed = $state(false);
  let entrySource = $state('');
  let entryRenderedRows = $state(0);
  let wasEditing = false;
  let savedOverflow = $state(false);
  let savedBaseline = $state(0);
  let editorOverflow = $state(false);
  let layout = $derived(
    cardLayout(
      editing
        ? {
            mode: 'edit',
            compact: alignSingleRow,
            source: alignedSource,
            singleRow: singleEditRowHeight !== undefined,
            unchanged: !changed && source === entrySource,
            entryRows: entryRenderedRows,
            overflow: changed ? editorOverflow : savedOverflow,
          }
        : {
            mode: 'saved',
            compact: alignSingleRow,
            source: alignedSource,
            rows: savedRows,
            expanded,
            context,
          },
    ),
  );
  let overflow = $derived(layout.overflow);
  let height = $derived(
    editing
      ? Math.min(
          cap,
          changed ? Math.max(savedBaseline, naturalHeight) : savedBaseline,
        )
      : undefined,
  );
  // Change intent belongs to the edit session, never to the latest autosave snapshot.
  $effect.pre(() => {
    const active = editing;
    if (active && !wasEditing) {
      entrySource = untrack(() => source);
      savedBaseline = untrack(
        () => baseline ?? body?.getBoundingClientRect().height ?? 0,
      );
      savedOverflow = untrack(() => savedRows > PREVIEW_ROWS);
      changed = false;
    }
    wasEditing = active;
  });
  $effect(() => {
    if (editing && source !== entrySource) changed = true;
  });
  function measure() {
    if (!body) return;
    const bodyRect = body.getBoundingClientRect();
    const content = editing
      ? body.querySelector<HTMLElement>('.cm-content')
      : rendered?.querySelector<HTMLElement>('.markdown-view');
    function publishCenter(center: number | undefined, scroll = 0) {
      onfirstline(
        center === undefined
          ? undefined
          : body.offsetTop + body.scrollTop + scroll + center - bodyRect.top,
      );
    }

    if (!editing && rendered && content) {
      const first = firstPreviewLine(rendered);
      firstLineHeight = first.height;
      firstLineOffset = first.offset;
      savedRows = countRenderedRows(content);
      publishCenter(savedLineCenter(content, first, layout.previewCollapsed));
      if (!overflow && expanded) onexpand(false);
      // Match the text slice even before its collapse transform has settled.
      const previewTop = rendered.getBoundingClientRect().top + first.offset;
      const previewBottom = previewTop + first.height;
      for (const control of rendered.querySelectorAll<HTMLElement>(
        'a,button',
      )) {
        const rect = control.getBoundingClientRect();
        control.inert =
          layout.previewCollapsed &&
          (rect.bottom <= previewTop || rect.top >= previewBottom);
      }
      onmarkerlayout?.(
        layout.multilineMarker,
        body.offsetTop + bodyRect.height,
      );
    } else if (editing) {
      const line = measureEditLine(content, alignedSource !== undefined);
      if (line)
        publishCenter(
          line.center,
          body.querySelector('.cm-scroller')?.scrollTop,
        );
      singleEditRowHeight = line?.singleHeight;
      const style = getComputedStyle(body);
      cap = parseFloat(style.maxHeight);
      editorOverflow =
        naturalHeight > parseFloat(style.lineHeight) * PREVIEW_ROWS + 1;
      measureEditorMarker(content, bodyRect);
    } else {
      // A search excerpt can replace the entire measured Markdown view.
      publishCenter(undefined);
    }
  }
  function measureEditorMarker(
    content: HTMLElement | null | undefined,
    bodyRect: DOMRect,
  ) {
    onmarkerlayout?.(
      !!content && hasMultipleEditorRows(content, bodyRect),
      body.offsetTop + bodyRect.height,
    );
  }
  function onEditorScroll(event: Event) {
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.classList.contains('cm-scroller')
    )
      measureEditorMarker(
        target.querySelector<HTMLElement>('.cm-content'),
        body.getBoundingClientRect(),
      );
  }
  $effect(() => {
    const node = rendered;
    // These boxes often resize together. A single observer measures their
    // shared geometry once per delivery.
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    observer.observe(document.documentElement);
    if (node) observer.observe(node);
    return () => observer.disconnect();
  });
  $effect(() => {
    markdown;
    // Centering can move the body without resizing it.
    layout.centerSingleRow;
    expanded;
    if (editing) {
      source;
      naturalHeight;
      changed;
    }
    measure();
  });
  $effect(() => {
    const node = baselineMirror;
    if (!node) return;
    function resizeBaseline() {
      // This rendered-source mirror reacts to wrapping, text scaling, and late fonts.
      // It never uses the taller raw editor source as the entry footprint.
      const minimum = parseFloat(getComputedStyle(body).minHeight);
      const rendered = node!.querySelector<HTMLElement>('.markdown-view');
      const rows = rendered ? countRenderedRows(rendered) : 0;
      entryRenderedRows = rows;
      savedOverflow = rows > PREVIEW_ROWS;
      firstLineHeight = firstPreviewLine(node!).height;
      savedBaseline =
        savedOverflow && !expanded
          ? firstLineHeight
          : Math.max(minimum, node!.getBoundingClientRect().height);
    }
    const observer = new ResizeObserver(resizeBaseline);
    observer.observe(node);
    resizeBaseline();
    return () => observer.disconnect();
  });
  onMount(() => {
    let disposed = false;
    void document.fonts.ready.then(() => {
      if (!disposed) measure();
    });
    return () => {
      disposed = true;
    };
  });
  export function toggleExpanded() {
    if (context && !readOnly) {
      showOriginal = !showOriginal;
      return true;
    }
    if (!overflow || readOnly) return false;
    onexpand(!expanded);
    return true;
  }
  export function focus(options?: { end?: boolean }) {
    editor?.focus(options);
  }
  function grow(next: number) {
    if (naturalHeight !== next) naturalHeight = next;
  }
</script>

<div
  class="note-body"
  class:body-editing={editing}
  class:center-single-row={layout.centerSingleRow}
  class:single-saved-row={layout.singleSavedRow}
  class:match-body={context}
  class:expanded
  class:preview-collapsed={layout.previewCollapsed}
  inert={pending}
  style:--preview-line={`${firstLineHeight}px`}
  style:--preview-offset={`${firstLineOffset}px`}
  bind:this={body}
  onscrollcapture={editing && onmarkerlayout ? onEditorScroll : undefined}
  style:--editor-body-height={height === undefined ? undefined : `${height}px`}
  style:--editor-single-row-height={singleEditRowHeight === undefined
    ? undefined
    : `${singleEditRowHeight}px`}
>
  {#if editing}
    <div
      class="note-baseline"
      bind:this={baselineMirror}
      aria-hidden="true"
      inert
    >
      <MarkdownView
        rendered={renderMarkdownBlocks(entrySource)}
        onopen={() => {}}
        oncopycode={() => {}}
      />
    </div>
    <MarkdownEditor
      bind:this={editor}
      label="Edit Markdown"
      contextKey={id}
      {states}
      {source}
      {readOnly}
      {onchange}
      {onsubmit}
      {oncancel}
      {onblur}
      {onfocus}
      {oncontext}
      ongeometry={grow}
    />
  {:else}
    {#if matchedLine === 0 && (overflow || knownLong)}
      <div class="title-probe" bind:this={titleProbe} aria-hidden="true" inert>
        <MarkdownView rendered={prepared!.render(0, 1)} {onopen} {oncopycode} />
      </div>
    {/if}
    {#if !knownLong || !context}<div
        class="note-rendered"
        class:context-measure={context}
        aria-hidden={context ? true : undefined}
        inert={context}
        bind:this={rendered}
      >
        <MarkdownView rendered={blocks} {onopen} {oncopycode} />
      </div>{/if}
    {#if context && matchedLine !== undefined}
      <div class="match-title">
        <MarkdownView rendered={prepared!.render(0, 1)} {onopen} {oncopycode} />
      </div>
      {#if matchedLine > 0}<div class="match-context">
          <MarkdownView
            rendered={prepared!.render(
              Math.max(1, matchedLine - 1),
              matchedLine + 2,
            )}
            {onopen}
            {oncopycode}
          />
        </div>{/if}
      <button
        class="original-toggle"
        aria-expanded={showOriginal}
        onclick={(event) => {
          event.stopPropagation();
          showOriginal = !showOriginal;
        }}>{showOriginal ? 'Hide original note' : 'Show original note'}</button
      >
      {#if showOriginal}<div class="original-note">
          <MarkdownView rendered={blocks} {onopen} {oncopycode} />
        </div>{/if}
    {/if}
  {/if}
</div>
{#if overflow && !context}
  <button
    class="note-expand"
    aria-label={expanded ? 'Collapse note' : 'Expand note'}
    aria-expanded={expanded}
    disabled={readOnly || pending}
    onmousedown={(event) => event.preventDefault()}
    onclick={toggleExpanded}
    >{expanded ? 'Collapse' : 'Expand'}<span
      class="note-expand-chevron"
      class:up={expanded}
      aria-hidden="true"
    ></span></button
  >
{/if}

<style>
  .match-body {
    max-height: none;
    overflow: visible;
  }
  .title-probe {
    position: absolute;
    width: 100%;
    visibility: hidden;
    pointer-events: none;
  }
  .context-measure {
    position: absolute;
    visibility: hidden;
    width: 100%;
    pointer-events: none;
  }
  .match-context {
    margin-top: 0.6rem;
    padding-left: 0.625rem;
    border-left: 2px solid var(--border, #888);
  }
  .original-toggle {
    display: block;
    padding: 0.4rem 0;
    background: none;
    border: 0;
    color: inherit;
    cursor: pointer;
    text-align: left;
  }
  .original-toggle::before {
    content: '';
    display: inline-block;
    margin-right: 0.45rem;
    border: 0.25rem solid transparent;
    border-left-color: currentColor;
    transform: translateY(0.05rem);
  }
  .original-toggle[aria-expanded='true']::before {
    transform: rotate(90deg) translateX(0.05rem);
  }
  .original-note {
    border-top: 1px solid var(--border, #888);
    padding-top: 0.6rem;
    max-height: var(--note-expanded-cap);
    overflow: auto;
  }
</style>
