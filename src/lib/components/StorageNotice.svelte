<script lang="ts">
  import { tick } from 'svelte';
  import {
    formatStorage,
    INCLUDED_STORAGE,
    STORAGE_LIMIT,
    storageStage,
    type StorageDisplay,
  } from '../sync/storage-usage';
  import Icon from './Icon.svelte';

  let {
    storage,
    localKnown,
    scope,
    blocked,
    focusHelp,
    onstorage,
  }: {
    storage: StorageDisplay;
    localKnown: boolean;
    scope?: object;
    blocked: boolean;
    focusHelp: () => void;
    onstorage: (source: HTMLButtonElement) => void;
  } = $props();

  // Keep the notice steady between snapshots. This last reading never
  // supplies a reduction amount, the dialog, or a sync or checkout decision.
  let previous = $state.raw<{ scope?: object; bytes: number }>();
  $effect(() => {
    if (!storage.signedIn) previous = undefined;
    else if (localKnown) previous = { scope, bytes: storage.localBytes };
    else if (previous?.scope !== scope) previous = undefined;
  });
  const stage = $derived.by(() => {
    if (!storage.signedIn) return;
    const local = localKnown
      ? storage.localBytes
      : previous?.scope === scope
        ? previous?.bytes
        : undefined;
    const level = storageStage(Math.max(local ?? 0, storage.cloudBytes ?? 0));
    if (storage.stage === 'paused') {
      if (local === undefined || local > STORAGE_LIMIT) return 'paused';
      if (level !== 'normal') return 'waiting';
    } else if (level !== 'normal' && level !== 'unknown') return level;
  });
  const extra = formatStorage(STORAGE_LIMIT - INCLUDED_STORAGE);
  const message = $derived.by(() => {
    switch (stage) {
      case 'approaching':
        return [
          'Approaching ' + formatStorage(INCLUDED_STORAGE),
          extra + ' extra included.',
        ];
      case 'included':
        return ['Using extra storage', extra + ' extra at no charge.'];
      case 'near':
        return [
          'Almost full',
          'Sync limit is ' + formatStorage(STORAGE_LIMIT) + '.',
        ];
      case 'full':
        return ['Storage full', 'Adding text will pause sync.'];
      case 'paused':
        return [
          'Sync paused',
          storage.freeUpBytes > 0
            ? 'Keep writing locally. Free up at least ' +
              formatStorage(storage.freeUpBytes, 'up') +
              ' to resume sync.'
            : 'You can keep writing locally.',
        ];
      case 'waiting':
        return ['Waiting for sync', 'Your notes fit again.'];
    }
  });

  let dismissal = $state.raw<{ stage: typeof stage; scope?: object }>();
  const dismissed = $derived(
    dismissal &&
      storage.signedIn &&
      dismissal.scope === scope &&
      dismissal.stage === stage,
  );
  $effect(() => {
    if (dismissal && !dismissed) dismissal = undefined;
  });

  const tone = $derived(
    stage === 'near'
      ? 'warning'
      : stage === 'full' || stage === 'paused' || stage === 'waiting'
        ? 'urgent'
        : 'info',
  );
  export function indicator() {
    if (message && !dismissed) return { tone, title: message[0] };
  }

  let card = $state<HTMLElement>();
  // A confirmation can remove the focused action while Help stays open.
  $effect.pre(() => {
    if ((!message || dismissed) && card?.contains(document.activeElement)) {
      void tick().then(() => {
        if (document.activeElement === document.body) focusHelp();
      });
    }
  });
</script>

{#if message && !dismissed}
  <section
    aria-label="Sync storage"
    bind:this={card}
    class:near={tone === 'warning'}
    class:urgent={tone === 'urgent'}
  >
    <div role="status">
      <strong>{message[0]}</strong>
      <p>{message[1]}</p>
    </div>
    <button
      type="button"
      class="dismiss"
      aria-label="Dismiss storage message"
      title="Dismiss storage message"
      onclick={() => {
        dismissal = { stage, scope };
        focusHelp();
      }}
    >
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
        <path
          d="M4 4L12 12M4 12L12 4"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          fill="none"
        />
      </svg>
    </button>
    <button
      type="button"
      class="view"
      aria-haspopup="dialog"
      disabled={blocked}
      onclick={(event) => onstorage(event.currentTarget)}
    >
      <Icon name="storage" />View Storage
    </button>
  </section>
{/if}

<style>
  section {
    position: relative;
    flex: none;
    margin: 0.75rem 0;
    border-radius: 7px;
    padding: 10px 11px 6px;
    font-size: 0.8125rem;
    line-height: 1.385;
    overflow-wrap: anywhere;
    background: light-dark(#e5f0fb, #23384d);
    color: light-dark(#133e63, #eaf3ff);
    --copy: light-dark(#254d70, #cbdff6);
  }
  .near {
    background: light-dark(#fff0cf, #46351f);
    color: light-dark(#633610, #ffe8be);
    --copy: light-dark(#73410e, #ffdfaa);
  }
  .urgent {
    background: light-dark(#fbe6e4, #482829);
    color: light-dark(#802320, #ffe4e2);
    --copy: light-dark(#89322c, #ffcfcb);
  }
  strong {
    display: block;
    font-weight: 650;
    padding-right: 22px;
  }
  p {
    color: var(--copy);
    margin: 3px 0 2px;
  }
  button {
    color: inherit;
    font: inherit;
    border: 0;
    padding: 0;
    background: transparent;
    display: flex;
    justify-content: center;
    align-items: center;
    min-height: 28px;
    border-radius: 4px;
  }
  button:hover:enabled {
    background: color-mix(in srgb, currentColor 10%, transparent);
  }
  button:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: 1px;
  }
  .dismiss {
    position: absolute;
    top: 5px;
    right: 4px;
    width: 28px;
  }
  .view {
    font-weight: 600;
    gap: 5px;
    padding: 0 4px;
    margin-left: -4px;
    max-width: 100%;
  }
  .view :global(svg) {
    height: 16px;
    width: 16px;
    flex: none;
  }
  .view:hover:enabled {
    text-decoration: underline;
  }
  @media (max-height: 420px) {
    section {
      margin-block: 6px;
    }
  }
</style>
