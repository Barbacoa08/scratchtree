<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { EditorState } from '@codemirror/state';
  import MarkdownEditor from './MarkdownEditor.svelte';
  import MarkdownView from './MarkdownView.svelte';
  import {
    singleRowCardSource,
    prepareMarkdownContext,
  } from '../domain/markdown';
  import {
    countRenderedRows,
    firstPreviewLine,
    hasMultipleEditorRows,
  } from '../workspace/rendered-lines';
  import { firstLineCenter } from '../workspace/first-line';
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
  let overflow = $state(false);
  let singleRow = $state(false);
  let singleEditRowHeight = $state<number>();
  let alignedSource = $derived(
    alignSingleRow
      ? singleRowCardSource(editing ? source : markdown)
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
      (overflow || knownLong) &&
      matchedLine !== undefined &&
      (matchedLine > 0 || firstLineWrapped),
  );
  let previewCollapsed = $derived(
    !editing && overflow && !expanded && !context,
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
  let cap = $state(384);
  let firstLineHeight = $state(20);
  let firstLineOffset = $state(0);
  let changed = $state(false);
  let entrySource = $state('');
  let entryRenderedRows = $state(0);
  // A short saved label may hide a wrapping URL. Keep the saved footprint
  // until the edit session changes the source.
  let centerSingleRow = $derived(
    alignedSource !== undefined &&
      (singleRow ||
        (editing &&
          !changed &&
          source === entrySource &&
          (alignedSource === 'rule' ||
            (alignedSource === 'link' && entryRenderedRows === 1)))),
  );
  let wasEditing = false;
  let savedOverflow = false;
  let savedBaseline = $state(0);
  let activeCap = $derived(cap * (expanded ? 2 : 1));
  let height = $derived(
    editing
      ? Math.min(
          activeCap,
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
      savedOverflow = untrack(() => overflow);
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
    const editLine = editing ? content?.firstElementChild : null;
    // A virtualized editor may start with a gap, not the document's first line.
    // Keep the previous anchor until that first line is rendered again.
    if (!editing || editLine?.classList.contains('cm-line')) {
      const anchor = editing ? editLine : content;
      let center = anchor ? firstLineCenter(anchor, previewCollapsed) : null;
      if (center === null && editLine) {
        const rect = editLine.getBoundingClientRect();
        center = rect.top + rect.height / 2;
      }
      const editScroll = editing
        ? (body.querySelector('.cm-scroller')?.scrollTop ?? 0)
        : 0;
      onfirstline(
        center === null
          ? undefined
          : body.offsetTop +
              body.scrollTop +
              editScroll +
              center -
              bodyRect.top,
      );
    }
    const nextCap =
      parseFloat(getComputedStyle(body).getPropertyValue('--note-cap')) *
      parseFloat(getComputedStyle(document.documentElement).fontSize);
    cap = nextCap;
    const style = getComputedStyle(body);
    const lineHeight = parseFloat(style.lineHeight);
    if (!editing && rendered) {
      naturalHeight = rendered.getBoundingClientRect().height;
      const first = firstPreviewLine(rendered);
      firstLineHeight = first.height;
      firstLineOffset = first.offset;
      const rows = content ? countRenderedRows(content) : 0;
      singleRow = rows === 1 || alignedSource === 'rule';
      overflow = rows > 5;
      if (!overflow && expanded) onexpand(false);
      // Match the text slice even before its collapse transform has settled.
      const previewTop = rendered.getBoundingClientRect().top + first.offset;
      const previewBottom = previewTop + first.height;
      for (const control of rendered.querySelectorAll<HTMLElement>(
        'a,button',
      )) {
        const rect = control.getBoundingClientRect();
        control.inert =
          overflow &&
          !expanded &&
          (rect.bottom <= previewTop || rect.top >= previewBottom);
      }
      onmarkerlayout?.(
        (!overflow || expanded) && rows > 1,
        body.offsetTop + bodyRect.height,
      );
    } else if (editing) {
      let editRowHeight: number | undefined;
      if (alignedSource && editLine instanceof HTMLElement) {
        const lineBounds = editLine.getBoundingClientRect();
        // Include wrapped whitespace even if the editor currently clips it.
        if (countRenderedRows(editLine, 2, lineBounds) === 1)
          editRowHeight = lineBounds.height;
      }
      singleEditRowHeight = editRowHeight;
      singleRow = editRowHeight !== undefined;
      overflow = changed ? naturalHeight > lineHeight * 5 + 1 : savedOverflow;
      measureEditorMarker(content, bodyRect);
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
    centerSingleRow;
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
      savedOverflow = rows > 5;
      firstLineHeight = firstPreviewLine(node!).height;
      savedBaseline =
        savedOverflow && !expanded
          ? firstLineHeight
          : Math.max(minimum, node!.getBoundingClientRect().height);
      if (!changed) overflow = savedOverflow;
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
  class:center-single-row={centerSingleRow}
  class:single-saved-row={alignSingleRow && !editing && singleRow}
  class:match-body={context}
  class:expanded
  class:preview-collapsed={previewCollapsed}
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
        source={entrySource}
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
        <MarkdownView
          source={markdown}
          lineRange={[0, 1]}
          {prepared}
          {onopen}
          {oncopycode}
        />
      </div>
    {/if}
    {#if !knownLong || !context}<div
        class="note-rendered"
        class:context-measure={context}
        aria-hidden={context ? true : undefined}
        inert={context}
        bind:this={rendered}
      >
        <MarkdownView source={markdown} {onopen} {oncopycode} />
      </div>{/if}
    {#if context && matchedLine !== undefined}
      <div class="match-title">
        <MarkdownView
          source={markdown}
          lineRange={[0, 1]}
          {prepared}
          {onopen}
          {oncopycode}
        />
      </div>
      {#if matchedLine > 0}<div class="match-context">
          <MarkdownView
            source={markdown}
            lineRange={[Math.max(1, matchedLine - 1), matchedLine + 2]}
            {prepared}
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
          <MarkdownView source={markdown} {onopen} {oncopycode} />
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
    max-height: 48rem;
    overflow: auto;
  }
</style>
