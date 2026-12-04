<script lang="ts">
  let {
    x,
    y,
    count,
    allFavorites,
    onfavorite,
    onaddtogroup,
    onclose,
  }: {
    x: number;
    y: number;
    count: number;
    allFavorites: boolean;
    onfavorite: () => void;
    onaddtogroup: () => void;
    onclose: (restore: boolean) => void;
  } = $props();
  let menu: HTMLDivElement;
  function mount(node: HTMLDivElement) {
    menu = node;
    const rect = node.getBoundingClientRect();
    node.style.left = `${Math.max(0, Math.min(x, window.innerWidth - rect.width))}px`;
    node.style.top = `${Math.max(0, Math.min(y, window.innerHeight - rect.height))}px`;
    node.querySelector<HTMLButtonElement>('button')?.focus();
    function pointer(event: PointerEvent) {
      if (!node.contains(event.target as Node)) onclose(false);
    }
    window.addEventListener('pointerdown', pointer, true);
    return {
      destroy() {
        window.removeEventListener('pointerdown', pointer, true);
      },
    };
  }
  function keydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      onclose(true);
    } else if (event.key === 'Tab') onclose(true);
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const buttons = [...menu.querySelectorAll<HTMLButtonElement>('button')];
      const index = buttons.indexOf(
        document.activeElement as HTMLButtonElement,
      );
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? buttons.length - 1
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) %
              buttons.length;
      buttons[next]?.focus();
    }
  }
</script>

<div
  class="menu"
  role="menu"
  tabindex="-1"
  aria-label={count === 1 ? 'Note actions' : `Actions for ${count} notes`}
  use:mount
  onkeydown={keydown}
>
  <button role="menuitem" onclick={onfavorite}
    >{allFavorites
      ? 'Remove from Favorites'
      : 'Add to Favorites'}{#if count > 1}
      ({count} notes){/if}<kbd>F</kbd></button
  >
  <button role="menuitem" onclick={onaddtogroup}
    >Add {count > 1 ? `${count} notes ` : ''}to group…<kbd>G</kbd></button
  >
</div>

<style>
  .menu {
    position: fixed;
    z-index: 20;
    min-width: 210px;
    padding: 0.3rem;
    background: var(--panel);
    color: var(--foreground);
    border: 1px solid var(--border);
    border-radius: 0.4rem;
    box-shadow: 0 8px 24px var(--overlay-shadow);
  }
  button {
    width: 100%;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 1rem;
    border: 0;
    border-radius: 0.25rem;
    padding: 0.5rem;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  button:hover,
  button:focus-visible {
    background: var(--nav-background);
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  kbd {
    color: var(--muted);
    font-size: 0.75rem;
  }
</style>
