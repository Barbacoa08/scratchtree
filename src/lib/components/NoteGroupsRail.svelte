<script lang="ts">
  import { tick } from 'svelte';
  import type { Item, Location, NoteGroup } from '../domain/notes';
  import { itemLabel } from '../domain/hierarchy';
  import Icon from './Icon.svelte';
  import { FAVORITES_GROUP_ID } from '../domain/notes';
  import { markerColors } from '../workspace/colors';
  import TreeIcon from './TreeIcon.svelte';
  let {
    groups,
    items,
    scopes,
    collapsed,
    currentItemId,
    selectedId,
    blocked,
    undoGroupId,
    ontogglesection,
    onopenitem,
    onremoveitem,
    oncreategroup,
    onmovegroup,
    ondeletegroup,
    onundodelete,
  }: {
    groups: NoteGroup[];
    items: ReadonlyMap<string, Item>;
    scopes: ReadonlyMap<string, Location['scope']>;
    collapsed: ReadonlySet<string>;
    currentItemId: string | null;
    selectedId: string | null;
    blocked: boolean;
    undoGroupId?: string;
    ontogglesection: (id: string) => void;
    onopenitem: (id: string) => void;
    onremoveitem: (groupId: string, itemId: string) => Promise<boolean>;
    oncreategroup: () => void;
    onmovegroup: (id: string, direction: -1 | 1) => Promise<boolean>;
    ondeletegroup: (id: string) => Promise<boolean>;
    onundodelete: () => Promise<boolean>;
  } = $props();
  let rail: HTMLElement;
  let pointerGeneration = 0;
  function watchPointer(_node: HTMLElement) {
    const bump = () => pointerGeneration++;
    window.addEventListener('pointerdown', bump, true);
    return {
      destroy() {
        window.removeEventListener('pointerdown', bump, true);
      },
    };
  }
  function mayRestore(button: HTMLButtonElement, generation: number) {
    return (
      pointerGeneration === generation &&
      (document.activeElement === button ||
        document.activeElement === document.body)
    );
  }
  async function returnToGroup(
    event: MouseEvent,
    id: string,
    action: () => Promise<boolean>,
  ) {
    const button = event.currentTarget as HTMLButtonElement;
    const generation = pointerGeneration;
    if (!(await action())) return;
    await tick();
    if (mayRestore(button, generation))
      rail
        .querySelector<HTMLButtonElement>(
          `[data-group-id="${CSS.escape(id)}"] .group-heading`,
        )
        ?.focus();
  }
  async function remove(event: MouseEvent, group: NoteGroup, id: string) {
    const button = event.currentTarget as HTMLButtonElement;
    const generation = pointerGeneration;
    const visible = group.itemIds.filter(
      (itemId) => items.has(itemId) && scopes.get(itemId) === 'live',
    );
    const index = visible.indexOf(id);
    if (!(await onremoveitem(group.id, id))) return;
    await tick();
    if (!mayRestore(button, generation)) return;
    const section = Array.from(
      rail.querySelectorAll<HTMLElement>('section'),
    ).find((node) => node.dataset.groupId === group.id);
    const entries = section?.querySelectorAll<HTMLButtonElement>('.entry');
    (
      entries?.[Math.min(index, entries.length - 1)] ??
      section?.querySelector<HTMLButtonElement>('.group-heading')
    )?.focus();
  }
  async function removeGroup(event: MouseEvent, id: string, index: number) {
    const button = event.currentTarget as HTMLButtonElement;
    const generation = pointerGeneration;
    if (!(await ondeletegroup(id))) return;
    await tick();
    if (!mayRestore(button, generation)) return;
    const sections = rail.querySelectorAll<HTMLElement>('section');
    (
      sections[
        Math.min(index, sections.length - 1)
      ]?.querySelector<HTMLButtonElement>('.group-heading') ??
      rail.querySelector<HTMLButtonElement>('.new-group')
    )?.focus();
  }
</script>

<aside
  class="groups-rail"
  bind:this={rail}
  use:watchPointer
  id="workspace-groups"
  aria-label="Favorites and groups"
>
  <h2>Favorites and groups</h2>
  {#each groups as group, index (group.id)}
    <section aria-label={group.name} data-group-id={group.id}>
      <div class="heading">
        <button
          class="group-heading"
          aria-expanded={!collapsed.has(group.id)}
          onclick={() => ontogglesection(group.id)}
          ><span class="disclosure-chevron"><Icon name="chevron" /></span>
          <span class="group-name">{group.name}</span></button
        >
        {#if group.id !== FAVORITES_GROUP_ID}
          <button
            class="small"
            aria-label={'Move ' + group.name + ' up'}
            title={'Move ' + group.name + ' up'}
            disabled={blocked || index <= 1}
            onclick={(event) =>
              returnToGroup(event, group.id, () => onmovegroup(group.id, -1))}
            >↑</button
          >
          <button
            class="small"
            aria-label={'Move ' + group.name + ' down'}
            title={'Move ' + group.name + ' down'}
            disabled={blocked || index === groups.length - 1}
            onclick={(event) =>
              returnToGroup(event, group.id, () => onmovegroup(group.id, 1))}
            >↓</button
          >
          <button
            class="small"
            aria-label={'Delete group ' + group.name}
            title={'Delete group ' + group.name}
            disabled={blocked}
            onclick={(event) => removeGroup(event, group.id, index)}
            ><Icon name="trash" /></button
          >
        {/if}
      </div>
      {#if !collapsed.has(group.id)}
        {#each group.itemIds as id (id)}
          {@const item = items.get(id)}
          {#if item && scopes.get(id) === 'live'}
            <div
              class:current={id === currentItemId || id === selectedId}
              class="row"
            >
              <button
                class="entry"
                title={itemLabel(item)}
                disabled={blocked}
                onclick={() => onopenitem(id)}
              >
                <span
                  class="marker"
                  style:background={item.kind === 'note' && item.color
                    ? markerColors[item.color]
                    : 'transparent'}
                ></span><span class="icon"
                  >{#if item.kind === 'tree'}<TreeIcon
                      color={item.color}
                    />{/if}</span
                ><span class="label">{itemLabel(item)}</span>
              </button>
              <button
                class="small remove"
                aria-label={'Remove ' + itemLabel(item) + ' from ' + group.name}
                title={'Remove ' + itemLabel(item) + ' from ' + group.name}
                disabled={blocked}
                onclick={(event) => remove(event, group, id)}>×</button
              >
            </div>
          {/if}
        {/each}
        {#if !group.itemIds.some((id) => items.has(id) && scopes.get(id) === 'live')}<p
            class="empty"
          >
            No notes yet
          </p>{/if}
      {/if}
    </section>
  {/each}
  <button class="new-group" disabled={blocked} onclick={oncreategroup}
    >＋ New group…</button
  >
  {#if undoGroupId}<p class="undo">
      Group deleted. Notes remain in their trees. <button
        disabled={blocked}
        onclick={(event) =>
          undoGroupId && returnToGroup(event, undoGroupId, onundodelete)}
        >Undo</button
      >
    </p>{/if}
</aside>

<style>
  .groups-rail {
    width: 240px;
    min-width: 240px;
    min-height: 0;
    overflow: auto;
    padding: 1rem 0.5rem;
    background: var(--panel);
    border-left: 1px solid var(--rail-border);
    font-size: 0.8rem;
  }
  h2 {
    font-size: 0.85rem;
    margin: 0 0.5rem 1rem;
    color: var(--heading);
  }
  section {
    margin-bottom: 0.65rem;
  }
  .heading,
  .row {
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .current {
    background: var(--nav-background);
  }
  button {
    font: inherit;
    color: inherit;
    cursor: pointer;
  }
  .heading button,
  .row button {
    border: 0;
    background: transparent;
    border-radius: 0.25rem;
  }
  button:hover:enabled {
    background: var(--nav-background);
  }
  button:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .group-heading {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    flex: 1;
    min-width: 0;
    padding: 0.35rem;
    text-align: left;
    font-weight: 650;
  }
  .group-name {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .small {
    width: 1.45rem;
    height: 1.65rem;
    flex: none;
    padding: 0;
    color: var(--muted);
  }
  .small :global(svg) {
    width: 14px;
    height: 14px;
  }
  .small:disabled {
    opacity: 0.3;
    cursor: default;
  }
  .entry {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.2rem 0.35rem 0.6rem;
    text-align: left;
  }
  .marker {
    width: 3px;
    height: 14px;
    border-radius: 2px;
    flex: none;
  }
  .icon {
    width: 16px;
    height: 16px;
    flex: none;
  }
  .icon :global(svg) {
    width: 16px;
    height: 16px;
  }
  .label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .empty {
    color: var(--muted);
    margin: 0.25rem 0.65rem;
    font-size: 0.75rem;
  }
  .new-group {
    width: 100%;
    padding: 0.45rem;
    background: var(--control);
    border: 1px solid var(--border);
    border-radius: 0.3rem;
  }
  .undo {
    line-height: 1.4;
    color: var(--muted);
  }
  .undo button {
    color: inherit;
  }
</style>
