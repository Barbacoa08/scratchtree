<script module lang="ts">
  import type { Item } from '../domain/notes';
  export type PendingNote = Pick<Item, 'id' | 'markdown'> & {
    pending: true;
    status: 'failed' | 'saving' | 'waiting';
  };
</script>

<script lang="ts">
  import type { SearchPreviews } from '../workspace/search-preview';
  import type { EditorState } from '@codemirror/state';
  import { itemLabel } from '../domain/hierarchy';
  import TreeIcon from './TreeIcon.svelte';
  import GripIcon from './GripIcon.svelte';
  import IconButton from './IconButton.svelte';
  import { markerColors } from '../workspace/colors';
  import NoteTimestamp from './NoteTimestamp.svelte';
  import NoteBody from './NoteBody.svelte';
  import { copyIcon } from '../copy-icon';
  let {
    item,
    observeCard,
    commandLabel,
    selected,
    primary,
    permanent,
    editing,
    source,
    baseline,
    states,
    readOnly,
    allowPlainPreview = true,
    disabled,
    expanded,
    outsideSearch,
    previews,
    matchedLine,
    location,
    onselect,
    ondoubleclick,
    onselectbutton,
    onhandleselect,
    onselectionpointer,
    onedit,
    ondelete,
    oncopy,
    ondone,
    onsource,
    onsubmit,
    onfinish,
    onblur,
    onfocus,
    oncontext,
    onopen,
    oncopycode,
    onexpand,
    reorderable,
    reorderDisabled,
    dragDisabled,
    selectionDisabled,
    dropEdge,
    ondragstart,
    ondragend,
    ondragover,
    ondragleave,
    ondrop,
    onmovekey,
  }: {
    item: Item | PendingNote;
    observeCard?: (node: HTMLElement, id: string) => () => void;
    commandLabel: string;
    selected: boolean;
    primary: boolean;
    permanent: boolean;
    editing: boolean;
    source: string;
    baseline?: number;
    states: Map<string, EditorState>;
    readOnly: boolean;
    allowPlainPreview?: boolean;
    disabled: boolean;
    expanded: boolean;
    outsideSearch: boolean;
    previews?: SearchPreviews;
    matchedLine?: number;
    location: string;
    onselect: (event: MouseEvent) => void;
    ondoubleclick: (event: MouseEvent) => void;
    onselectbutton: (event: MouseEvent) => void;
    onhandleselect: (event: MouseEvent) => void;
    onselectionpointer: (event: PointerEvent) => void;
    onedit: () => void;
    ondelete: () => void;
    oncopy: () => void;
    ondone: () => void;
    onsource: (source: string) => void;
    onsubmit: () => void;
    onfinish: () => void;
    onblur: () => void;
    onfocus: () => void;
    oncontext: (fenced: boolean) => void;
    onopen: (url: string) => void;
    oncopycode: (code: string) => void;
    onexpand: (expanded: boolean) => void;
    reorderable: boolean;
    reorderDisabled: boolean;
    dragDisabled: boolean;
    selectionDisabled: boolean;
    dropEdge: 'before' | 'after' | null;
    ondragstart: (event: DragEvent) => void;
    ondragend: () => void;
    ondragover: (event: DragEvent) => void;
    ondragleave: (event: DragEvent) => void;
    ondrop: (event: DragEvent) => void;
    onmovekey: (event: KeyboardEvent) => void;
  } = $props();
  function observe(node: HTMLElement) {
    const destroy = observeCard?.(node, item.id);
    return { destroy };
  }
  let body = $state<NoteBody>();
  let lineCenter = $state<number>();
  let multiline = $state(false);
  let markerBottom = $state(0);
  let saved = $derived('pending' in item ? null : item);
  let kind = $derived(saved?.kind ?? 'note');
  // Search notes have no tree icon or drag handle sharing the gutter.
  // Keep their measured position local to the button so a changed center
  // does not invalidate inherited styles throughout the Markdown.
  let slotOnly = $derived(matchedLine !== undefined && kind === 'note');
  let center = $derived(
    lineCenter === undefined ? undefined : `${lineCenter}px`,
  );
  export function toggleExpanded() {
    return body?.toggleExpanded() ?? false;
  }
  export function focus(options?: { end?: boolean }) {
    body?.focus(options);
  }
</script>

<!-- Selection and actions are separate from rendered content and links. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<article
  use:observe
  aria-hidden={'pending' in item && item.status === 'saving' ? true : undefined}
  aria-label={saved?.kind === 'tree'
    ? `Tree ${itemLabel(saved)}`
    : saved
      ? 'Saved note'
      : undefined}
  class:selected={saved && selected}
  class:primary={saved && primary}
  class="note-card"
  class:pending-capture={!saved}
  class:failed-capture={'pending' in item && item.status === 'failed'}
  class:editing
  class:drop-before={dropEdge === 'before'}
  class:drop-after={dropEdge === 'after'}
  ondragover={saved ? ondragover : undefined}
  ondragleave={saved ? ondragleave : undefined}
  ondrop={saved ? ondrop : undefined}
  class:done={saved?.done}
  data-note-id={saved?.id}
  style:--selection-color={saved?.color ? markerColors[saved.color] : undefined}
  style:--item-line-center={slotOnly ? undefined : center}
  data-kind={kind}
  data-colored={!!saved?.color}
  data-entry-id={saved?.id}
  data-pending-capture={saved ? undefined : item.id}
  onclick={saved ? onselect : undefined}
  onpointerdown={saved ? onselectionpointer : undefined}
  ondblclick={saved ? ondoubleclick : undefined}
>
  {#if saved?.color}<span
      class="note-color"
      class:multiline
      style:--item-color-bottom={`${markerBottom}px`}
      aria-hidden="true"
    ></span>{/if}
  {#if saved}<div
      class="item-slot"
      style:--item-control-center={slotOnly ? center : undefined}
    >
      <button
        class="note-select"
        aria-pressed={selected}
        disabled={selectionDisabled}
        onclick={onselectbutton}
        aria-label={kind === 'tree' ? 'Select tree' : 'Select note'}
        title={kind === 'tree' ? 'Select tree' : 'Select note'}
      >
        {#if kind === 'tree'}<TreeIcon />{/if}
      </button>
      {#if reorderable}<button
          class="drag-handle"
          draggable={!dragDisabled}
          disabled={reorderDisabled}
          aria-label="Reorder note"
          title={reorderDisabled
            ? undefined
            : dragDisabled
              ? `${commandLabel} Up/Down to reorder`
              : `Drag to reorder · ${commandLabel} Up/Down`}
          onclick={onhandleselect}
          {ondragstart}
          {ondragend}
          onkeydown={onmovekey}
        >
          <span aria-hidden="true">
            <GripIcon nudge={saved.color ? 1 : 0} />
          </span>
        </button>{/if}
    </div>{/if}
  {#if saved?.done}<span class="sr-only">Done</span>{/if}
  <div class="note-meta">
    {#if saved}
      <NoteTimestamp timestamp={saved.updatedAt} />
      {#if primary && !editing}<div class="card-actions">
          {#if !editing}<IconButton
              {disabled}
              onclick={onedit}
              aria-label={kind === 'tree' ? 'Edit tree' : 'Edit note'}
              title={kind === 'tree' ? 'Edit tree' : 'Edit note'}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true"
                ><path d="m3 10 7-7 3 3-7 7-4 1zM9 4l3 3" /></svg
              >
            </IconButton>{/if}
          <IconButton
            {disabled}
            onclick={() => ondone()}
            aria-label="Mark done"
            title={saved.done ? 'Mark not done (X)' : 'Mark done (X)'}
            aria-pressed={saved.done}
            ><svg viewBox="0 0 16 16" aria-hidden="true"
              ><path d="M3 3h10v10H3z" />{#if saved.done}<path
                  d="m5 8 2 2 4-4"
                />{/if}</svg
            ></IconButton
          >
          <IconButton
            {disabled}
            onclick={oncopy}
            aria-label="Copy Markdown"
            title="Copy Markdown"
          >
            {@html copyIcon}
          </IconButton>
          <IconButton
            {disabled}
            onclick={ondelete}
            aria-label={permanent
              ? kind === 'tree'
                ? 'Permanently delete tree'
                : 'Permanently delete note'
              : kind === 'tree'
                ? 'Delete tree'
                : 'Delete note'}
            title={permanent
              ? 'Permanently delete this note and its children'
              : kind === 'tree'
                ? 'Delete tree'
                : 'Delete note'}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true"
              ><path d="M3 4h10M6 4V2h4v2M4 4l1 10h6l1-10M7 6v6M9 6v6" /></svg
            >
          </IconButton>
        </div>{/if}
    {:else}
      <span
        >{'pending' in item && item.status === 'failed'
          ? 'Save failed'
          : 'pending' in item && item.status === 'waiting'
            ? 'Waiting…'
            : 'Saving note…'}</span
      >
    {/if}
  </div>
  {#if location}<p class="note-location">{location}</p>{/if}
  {#if outsideSearch}<p class="editing-outside">
      Editing outside search results
    </p>{/if}
  <NoteBody
    bind:this={body}
    onfirstline={(center) => (lineCenter = center)}
    onmarkerlayout={saved?.color
      ? (value, bottom) => {
          multiline = value;
          markerBottom = bottom;
        }
      : undefined}
    {expanded}
    {onexpand}
    {previews}
    {matchedLine}
    id={item.id}
    markdown={item.markdown}
    {source}
    {editing}
    pending={!saved}
    alignSingleRow={!!saved &&
      matchedLine === undefined &&
      !location &&
      !outsideSearch}
    {baseline}
    {states}
    {readOnly}
    {allowPlainPreview}
    onchange={onsource}
    {onsubmit}
    oncancel={onfinish}
    {onblur}
    {onfocus}
    {oncontext}
    {onopen}
    {oncopycode}
  />
</article>
