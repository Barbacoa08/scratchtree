<script lang="ts">
  import { tick } from 'svelte';
  import type { NavigationEntry, Location, NoteGroup } from '../domain/notes';
  import { itemLabel } from '../domain/hierarchy';
  import Icon from './Icon.svelte';
  import { FAVORITES_GROUP_ID } from '../domain/notes';
  import { markerColors } from '../workspace/colors';
  import TreeIcon from './TreeIcon.svelte';
  import IconButton from './IconButton.svelte';
  import GripIcon from './GripIcon.svelte';
  import { membershipOrderMatches, type GroupCommand } from '../domain/groups';
  import {
    groupDragType,
    moveMembership,
    type MembershipTarget,
  } from '../workspace/group-drag';
  import { dropEdge } from '../workspace/sibling-drag';
  let {
    groups,
    items,
    scopes,
    collapsed,
    currentItemId,
    selectedId,
    blocked,
    ontogglesection,
    onopenitem,
    onremoveitem,
    oncreategroup,
    onmovegroup,
    ondeletegroup,
    onmovemembership,
    commandLabel,
    commandKey,
    epoch,
  }: {
    groups: NoteGroup[];
    items: ReadonlyMap<string, NavigationEntry>;
    scopes: ReadonlyMap<string, Location['scope']>;
    collapsed: ReadonlySet<string>;
    currentItemId: string | null;
    selectedId: string | null;
    blocked: boolean;
    ontogglesection: (id: string) => void;
    onopenitem: (id: string) => void;
    onremoveitem: (groupId: string, itemId: string) => Promise<boolean>;
    oncreategroup: () => void;
    onmovegroup: (id: string, direction: -1 | 1) => Promise<boolean>;
    ondeletegroup: (id: string) => Promise<boolean>;
    onmovemembership: (command: GroupCommand) => Promise<boolean>;
    commandLabel: string;
    commandKey: string;
    epoch: number;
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
  let owned: {
    token: string;
    epoch: number;
    from: string;
    itemId: string;
    groups: NoteGroup[];
  } | null = null;
  let guide = $state<MembershipTarget | null>(null);

  let preview: {
    target: MembershipTarget;
    groups: NoteGroup[];
    command: ReturnType<typeof moveMembership>;
  } | null = null;
  function clearDrag() {
    owned = null;
    guide = null;
    preview = null;
  }
  function startDrag(event: DragEvent, from: string, itemId: string) {
    const transfer = event.dataTransfer;
    if (blocked || !transfer) {
      event.preventDefault();
      return;
    }
    clearDrag();
    const token = crypto.randomUUID();
    owned = {
      token,
      epoch,
      from,
      itemId,
      groups,
    };
    transfer.clearData();
    transfer.setData(groupDragType, token);
    transfer.effectAllowed = 'move';
    event.stopPropagation();
  }
  function dragTarget(event: DragEvent): MembershipTarget | null {
    if (!(event.target instanceof Element)) return null;
    const section = event.target.closest<HTMLElement>('[data-group-id]');
    const groupId = section?.dataset.groupId;
    if (!groupId) return null;
    const row = event.target.closest<HTMLElement>('[data-membership-id]');
    return row
      ? {
          groupId,
          itemId: row.dataset.membershipId,
          edge: dropEdge(row, event.clientY),
        }
      : { groupId, edge: 'inside' };
  }
  function dragCommand(target: MembershipTarget | null) {
    if (
      !owned ||
      owned.epoch !== epoch ||
      blocked ||
      !target ||
      scopes.get(owned.itemId) !== 'live'
    )
      return null;
    if (target.itemId && scopes.get(target.itemId) !== 'live') return null;
    if (
      preview?.groups === groups &&
      preview.target.groupId === target.groupId &&
      preview.target.itemId === target.itemId &&
      preview.target.edge === target.edge
    )
      return preview.command;
    const command = moveMembership(
      owned.groups,
      owned.from,
      owned.itemId,
      target,
    );
    const valid =
      command && membershipOrderMatches({ groups }, command.edits, 'before')
        ? command
        : null;
    preview = { target, groups, command: valid };
    return valid;
  }
  function dragOver(event: DragEvent) {
    const transfer = event.dataTransfer;
    if (
      !transfer ||
      transfer.types.length !== 1 ||
      transfer.types[0] !== groupDragType
    )
      return;
    event.preventDefault();
    const target = dragTarget(event);
    guide = dragCommand(target) ? target : null;
    transfer.dropEffect = guide ? 'move' : 'none';
  }
  function drop(event: DragEvent) {
    const transfer = event.dataTransfer;
    if (!transfer?.types.includes(groupDragType)) return;
    event.preventDefault();
    event.stopPropagation();
    const target = dragTarget(event);
    const command =
      owned?.token === transfer.getData(groupDragType)
        ? dragCommand(target)
        : null;
    clearDrag();
    if (command) void onmovemembership(command);
  }
  let keyboardGrip = $state<{ groupId: string; itemId: string } | null>(null);
  const gripInstructions = $props.id();
  function gripEngaged(groupId: string, itemId: string) {
    return keyboardGrip?.groupId === groupId && keyboardGrip.itemId === itemId;
  }
  async function moveWithKeys(
    event: KeyboardEvent,
    group: NoteGroup,
    id: string,
  ) {
    const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
    const engaged = gripEngaged(group.id, id);
    if (engaged && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      keyboardGrip = null;
      return;
    }
    const modifier =
      commandKey === 'Meta'
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
    if (
      !(modifier || (engaged && !event.metaKey && !event.ctrlKey)) ||
      event.altKey ||
      event.shiftKey ||
      event.isComposing ||
      !keys.includes(event.key)
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    if (blocked || event.repeat) return;

    const direction =
      event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1;
    let target: MembershipTarget;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const visible = group.itemIds.filter(
        (itemId) => items.has(itemId) && scopes.get(itemId) === 'live',
      );
      const neighbor = visible[visible.indexOf(id) + direction];
      if (!neighbor) return;
      target = {
        groupId: group.id,
        itemId: neighbor,
        edge: direction < 0 ? 'before' : 'after',
      };
    } else {
      const destination = groups[groups.indexOf(group) + direction];
      if (!destination) return;
      target = { groupId: destination.id, edge: 'inside' };
    }
    const command = moveMembership(groups, group.id, id, target);
    if (!command) return;
    const button = event.currentTarget as HTMLButtonElement;
    const generation = pointerGeneration;
    keyboardGrip = null;
    if (!(await onmovemembership(command))) return;
    await tick();
    if (mayRestore(button, generation)) {
      const section = rail.querySelector(
        `[data-group-id="${CSS.escape(target.groupId)}"]`,
      );
      (
        section?.querySelector<HTMLButtonElement>(
          `[data-membership-id="${CSS.escape(id)}"] .group-grip`,
        ) ?? section?.querySelector<HTMLButtonElement>('.group-heading')
      )?.focus();
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<aside
  ondragenter={dragOver}
  ondragover={dragOver}
  ondrop={drop}
  ondragleave={(event) => {
    if (
      !(event.relatedTarget instanceof Node) ||
      !rail.contains(event.relatedTarget)
    )
      guide = null;
  }}
  class="groups-rail"
  bind:this={rail}
  use:watchPointer
  id="workspace-groups"
  aria-label="Favorites and groups"
>
  <h2>Favorites and groups</h2>
  <span class="sr-only" id={gripInstructions}>
    Press Enter to use arrow keys. Up and Down reorder. Left and Right move
    between groups. Escape exits.
  </span>
  {#each groups as group, index (group.id)}
    <section aria-label={group.name} data-group-id={group.id}>
      <div
        class="heading"
        class:drop-inside={guide?.groupId === group.id &&
          guide.edge === 'inside'}
      >
        <button
          class="group-heading"
          aria-expanded={!collapsed.has(group.id)}
          onclick={() => ontogglesection(group.id)}
          ><span class="disclosure-chevron"><Icon name="chevron" /></span>
          <span class="group-name">{group.name}</span></button
        >
        {#if group.id !== FAVORITES_GROUP_ID}
          <IconButton
            class="small"
            aria-label={'Move ' + group.name + ' up'}
            title={'Move ' + group.name + ' up'}
            disabled={blocked || index <= 1}
            onclick={(event) =>
              returnToGroup(event, group.id, () => onmovegroup(group.id, -1))}
            >↑</IconButton
          >
          <IconButton
            class="small"
            aria-label={'Move ' + group.name + ' down'}
            title={'Move ' + group.name + ' down'}
            disabled={blocked || index === groups.length - 1}
            onclick={(event) =>
              returnToGroup(event, group.id, () => onmovegroup(group.id, 1))}
            >↓</IconButton
          >
          <IconButton
            class="small"
            aria-label={'Delete group ' + group.name}
            title={'Delete group ' + group.name}
            disabled={blocked}
            onclick={(event) => removeGroup(event, group.id, index)}
            ><Icon name="trash" /></IconButton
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
              data-membership-id={id}
              class:drop-before={guide?.groupId === group.id &&
                guide.itemId === id &&
                guide.edge === 'before'}
              class:drop-after={guide?.groupId === group.id &&
                guide.itemId === id &&
                guide.edge === 'after'}
            >
              <IconButton
                class="group-grip"
                disabled={blocked}
                draggable={!blocked}
                aria-label={`Move ${itemLabel(item)} in ${group.name}`}
                aria-describedby={gripInstructions}
                aria-pressed={gripEngaged(group.id, id)}
                onclick={() => {
                  keyboardGrip = gripEngaged(group.id, id)
                    ? null
                    : { groupId: group.id, itemId: id };
                }}
                onblur={() => {
                  if (gripEngaged(group.id, id)) keyboardGrip = null;
                }}
                title={`Drag to move · ${commandLabel}+Up/Down to reorder · ${commandLabel}+Left/Right to move between groups`}
                aria-keyshortcuts={`${commandKey}+ArrowUp ${commandKey}+ArrowDown ${commandKey}+ArrowLeft ${commandKey}+ArrowRight`}
                ondragstart={(event) => startDrag(event, group.id, id)}
                ondragend={clearDrag}
                onkeydown={(event) => moveWithKeys(event, group, id)}
                ><GripIcon /></IconButton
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
              <IconButton
                class="small remove"
                aria-label={'Remove ' + itemLabel(item) + ' from ' + group.name}
                title={'Remove ' + itemLabel(item) + ' from ' + group.name}
                disabled={blocked}
                onclick={(event) => remove(event, group, id)}>×</IconButton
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
  .heading,
  .row {
    border-radius: 0.25rem;
  }
  .heading:is(:hover, :focus-within),
  .row:is(:hover, :focus-within, .current) {
    background: var(--nav-background);
  }
  .heading.drop-inside {
    box-shadow: inset 0 0 0 2px var(--focus);
  }
  .row.drop-before {
    box-shadow: inset 0 2px var(--focus);
  }
  .row.drop-after {
    box-shadow: inset 0 -2px var(--focus);
  }
  .row :global(.group-grip) {
    flex: none;
    cursor: grab;
    opacity: 0;
    pointer-events: none;
  }
  .row:is(:hover, :focus-within) :global(.group-grip) {
    opacity: 1;
    pointer-events: auto;
  }
  .row :global(.group-grip:active) {
    cursor: grabbing;
  }
  .row:is(:hover, :focus-within) :global(.group-grip:disabled) {
    opacity: 0.4;
    cursor: default;
  }
  .row :global(.group-grip svg) {
    pointer-events: none;
    stroke-width: 2.5;
  }
  button {
    font: inherit;
    color: inherit;
    cursor: pointer;
  }
  .group-heading,
  .entry {
    border: 0;
    background: transparent;
    border-radius: 0.25rem;
  }
  .new-group:hover:enabled {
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
  .groups-rail :global(.icon-button.small) {
    width: 1.45rem;
    height: 1.65rem;
    flex: none;
    padding: 0;
    color: var(--muted);
  }
  .groups-rail :global(.small svg) {
    width: 14px;
    height: 14px;
  }
  .groups-rail :global(.small:disabled) {
    opacity: 0.3;
    cursor: default;
  }
  .entry {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.2rem 0.35rem 0;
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
</style>
