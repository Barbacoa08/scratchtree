<script lang="ts">
  import type { NoteGroup } from '../domain/notes';
  import { MAX_GROUP_NAME_LENGTH } from '../domain/notes';
  let {
    groups,
    itemIds,
    createOnly,
    blocked,
    onadd,
    oncreate,
    onclose,
  }: {
    groups: NoteGroup[];
    itemIds: string[];
    createOnly: boolean;
    blocked: boolean;
    onadd: (id: string) => void;
    oncreate: (name: string) => void;
    onclose: () => void;
  } = $props();
  let query = $state('');
  let input: HTMLInputElement;
  let dialog: HTMLDialogElement;
  let normalized = $derived(query.trim().toLowerCase());
  let matching = $derived(
    groups.filter((group) => group.name.toLowerCase().includes(normalized)),
  );
  let exists = $derived(
    groups.some((group) => group.name.toLowerCase() === normalized),
  );
  function mount(node: HTMLDialogElement) {
    dialog = node;
    node.showModal();
    input?.focus();
    return {
      destroy() {
        if (node.open) node.close();
      },
    };
  }
</script>

<dialog
  use:mount
  aria-labelledby="groups-picker-title"
  oncancel={(event) => {
    event.preventDefault();
    if (!blocked) onclose();
  }}
  onclick={(event) => {
    if (event.target === dialog && !blocked) onclose();
  }}
>
  <div class="heading">
    <h2 id="groups-picker-title">
      {createOnly ? 'New group' : 'Add to group'}
    </h2>
    <button aria-label="Close" disabled={blocked} onclick={onclose}>×</button>
  </div>
  <p>
    {createOnly
      ? 'Choose a name for your group.'
      : itemIds.length === 1
        ? 'Choose a group for this note.'
        : `Choose a group for ${itemIds.length} notes.`}
  </p>
  <input
    bind:this={input}
    bind:value={query}
    maxlength={MAX_GROUP_NAME_LENGTH}
    aria-label={createOnly ? 'Group name' : 'Find or create a group'}
    placeholder={createOnly ? 'Group name' : 'Find or create a group…'}
    disabled={blocked}
    onkeydown={(event) => {
      if (event.isComposing || blocked) return;
      if (event.key === 'Enter' || event.key === 'ArrowDown') {
        event.preventDefault();
        const first = dialog.querySelector<HTMLButtonElement>(
          '.choices button:enabled',
        );
        if (event.key === 'Enter') first?.click();
        else first?.focus();
      }
    }}
  />
  <div class="choices">
    {#if !createOnly}
      {#each matching as group (group.id)}
        {@const added = itemIds.every((id) => group.itemIds.includes(id))}
        <button disabled={blocked || added} onclick={() => onadd(group.id)}
          ><span>{group.name}</span>{#if added}<small>Already added</small
            >{/if}</button
        >
      {/each}
    {/if}
    {#if normalized && !exists}<button
        disabled={blocked}
        onclick={() => oncreate(query.trim())}
        >Create “{query.trim()}”{createOnly ? '' : ' and add'}</button
      >{:else if createOnly && exists}<p>That name is already in use.</p>{/if}
  </div>
  <p class="hint">Type a name to find or create a group. Escape closes.</p>
</dialog>

<style>
  dialog {
    max-width: min(390px, 90vw);
    width: 100%;
    padding: 1rem;
    color: var(--foreground);
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    box-shadow: 0 20px 55px var(--overlay-shadow);
  }
  dialog::backdrop {
    background: #0007;
  }
  .heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  h2 {
    margin: 0;
    font-size: 1rem;
  }
  p {
    color: var(--muted);
  }
  input {
    width: 100%;
    box-sizing: border-box;
    padding: 0.5rem;
    font: inherit;
    color: inherit;
    background: var(--canvas);
    border: 1px solid var(--border);
    border-radius: 0.3rem;
  }
  button {
    font: inherit;
    color: inherit;
    background: transparent;
    border: 0;
    border-radius: 0.3rem;
    cursor: pointer;
  }
  button:focus-visible,
  input:focus-visible {
    outline: 2px solid var(--focus);
  }
  button:hover:enabled {
    background: var(--nav-background);
  }
  .choices {
    margin-top: 0.5rem;
    max-height: 45vh;
    overflow: auto;
  }
  .choices button {
    width: 100%;
    padding: 0.5rem;
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
    text-align: left;
  }
  button:disabled,
  small,
  .hint {
    color: var(--muted);
  }
  .hint {
    font-size: 0.75rem;
    margin-bottom: 0;
  }
</style>
