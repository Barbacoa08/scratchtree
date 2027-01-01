<script lang="ts">
  import { onMount, tick } from 'svelte';
  import {
    formatStorage,
    INCLUDED_STORAGE,
    STORAGE_LIMIT,
    type StorageDisplay,
  } from '../sync/storage-usage';
  import Icon from './Icon.svelte';

  let {
    storage,
    localCatalog,
    showAllowance,
    localKnown,
    trashKnown,
    blocked,
    focusHelp,
    onmodalchange,
    dismissed,
    ondismiss,
  }: {
    storage: StorageDisplay;
    localCatalog: boolean;
    showAllowance: boolean;
    localKnown: boolean;
    trashKnown: boolean;
    blocked: boolean;
    focusHelp: () => void;
    onmodalchange: (open: boolean) => void;
    dismissed: boolean;
    ondismiss: () => void;
  } = $props();

  let open = $state(false);
  let trigger: HTMLButtonElement | undefined;
  let shortcut = $state<HTMLButtonElement>();
  let dismissButton = $state<HTMLButtonElement>();
  let heading = $state<HTMLHeadingElement>();
  const headingId = $props.id();
  const permanent = $derived(
    storage.stage === 'full' || storage.stage === 'paused',
  );
  const message = $derived.by(() => {
    if (!showAllowance || (!localKnown && !permanent)) return '';
    switch (storage.stage) {
      case 'normal':
        return 'Storage is within your plan.';
      case 'approaching':
        return 'You’re approaching your included 32 MB.';
      case 'included':
        return 'You’re using the extra 4 MB included at no charge.';
      case 'near':
        return 'You’re nearly at your storage limit.';
      case 'full':
        return 'Your storage is full. Adding more text will pause sync.';
      case 'paused':
        return localKnown && storage.freeUpBytes === 0
          ? 'Your notes fit again. Waiting for sync confirmation.'
          : 'Sync is paused. You can keep writing. New changes stay on this device.';
      default:
        return '';
    }
  });

  const notice = $derived(
    storage.signedIn && !!message && (!dismissed || permanent),
  );
  // A confirmation can remove a focused notice or replace its action.
  $effect.pre(() => {
    const active = document.activeElement;
    if (
      ((!notice || permanent) && active === dismissButton) ||
      ((!notice || !permanent) && active === shortcut)
    ) {
      void tick().then(() => {
        if (document.activeElement !== document.body) return;
        if (shortcut) shortcut.focus();
        else focusHelp();
      });
    }
  });
  onMount(() => () => onmodalchange(false));

  function mountDialog(node: HTMLDialogElement) {
    node.showModal();
    void tick().then(() => {
      if (open) heading?.focus({ preventScroll: true });
    });
    return { destroy: () => node.close() };
  }
  export function show(source: HTMLButtonElement) {
    if (blocked || open) return;
    trigger = source;
    open = true;
    onmodalchange(true);
  }
  function close() {
    open = false;
    onmodalchange(false);
    void tick().then(() => {
      if (!open && document.activeElement === document.body) {
        trigger?.focus({ preventScroll: true });
        if (document.activeElement === document.body) focusHelp();
      }
    });
  }
</script>

{#if notice}
  <div class="storage-footer">
    <div class="summary" class:urgent={permanent}>
      <div>
        <p role="status">{message}</p>
        {#if storage.freeUpBytes > 0}
          <p class="usage">
            Free up at least {formatStorage(storage.freeUpBytes, 'up')} to resume
            sync.
          </p>
        {:else if storage.cloudBytes !== null}
          <p class="usage">
            {formatStorage(storage.cloudBytes)} last confirmed in the cloud
          </p>
        {/if}
      </div>
      {#if !permanent}
        <button
          bind:this={dismissButton}
          class="dismiss"
          type="button"
          aria-label="Dismiss storage message"
          onclick={() => {
            ondismiss();
            focusHelp();
          }}>×</button
        >
      {/if}
    </div>
    {#if permanent}
      <div class="auth-footer storage-trigger">
        <button
          bind:this={shortcut}
          type="button"
          aria-haspopup="dialog"
          disabled={blocked}
          onclick={(e) => show(e.currentTarget)}
        >
          <Icon name="storage" /> View Storage
        </button>
      </div>
    {/if}
  </div>
{/if}

{#if open}
  <dialog
    class="auth-dialog account-dialog"
    aria-labelledby={headingId}
    use:mountDialog
    oncancel={(event) => {
      event.preventDefault();
      close();
    }}
  >
    <header>
      <h2 id={headingId} tabindex="-1" bind:this={heading}>View Storage</h2>
    </header>
    <!-- WebKit skips this scrollable text on short screens without a tab stop. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="account-body"
      role="region"
      aria-label="Storage details"
      tabindex="0"
    >
      <div class="measure">
        <h3>Saved text on this device</h3>
        {#if localKnown}
          <p>
            <strong>{formatStorage(storage.localBytes)}</strong>{#if trashKnown}
              {' '}including {formatStorage(storage.trashBytes)} in Trash{/if}.
          </p>
        {:else}
          <p>Saved text usage is unavailable.</p>
        {/if}
      </div>
      {#if storage.signedIn}
        <div class="measure">
          <h3>Last confirmed cloud use</h3>
          {#if storage.cloudBytes !== null}
            <p>
              <strong>{formatStorage(storage.cloudBytes)}</strong
              >{#if showAllowance && storage.remainingBytes !== null}
                {' '}· {formatStorage(storage.remainingBytes)} remaining{/if}
            </p>
          {:else}
            <p>Cloud use is not available yet.</p>
          {/if}
          {#if storage.pendingChanges}<p>
              Changes on this device are not yet reflected in the last confirmed
              cloud use.
            </p>{/if}
        </div>
      {:else if localCatalog}
        <p>Notes are being saved only on this device.</p>
      {:else}
        <p>
          Sign in to see cloud use. You can keep writing locally without a
          subscription.
        </p>
      {/if}
      <div class="measure">
        {#if showAllowance}<h3>Storage allowance</h3>
          <p>
            Sync includes {formatStorage(INCLUDED_STORAGE)}, plus {formatStorage(
              STORAGE_LIMIT - INCLUDED_STORAGE,
            )} at no charge with no expiry. Saved Markdown counts, including Trash.
            Drafts are excluded.
          </p>
        {:else}
          <h3>What counts</h3>
          <p>
            These totals include saved Markdown in Trash and exclude drafts.
            This version limits the entire backup, including drafts and other
            data, to 10 MiB.
          </p>
        {/if}
      </div>
      {#if storage.signedIn && message}<p
          class="notice"
          class:urgent={permanent}
        >
          {message}
        </p>{/if}
      {#if storage.freeUpBytes > 0}
        <p>
          Free up at least <strong
            >{formatStorage(storage.freeUpBytes, 'up')}</strong
          >
          to {storage.signedIn
            ? 'resume syncing'
            : 'fit your notes in sync storage'}. Moving notes to Trash does not
          free up space.
        </p>
      {/if}
    </div>
    <div class="auth-actions">
      <button class="primary" type="button" onclick={close}>Close</button>
    </div>
  </dialog>
{/if}

<style>
  .storage-footer {
    min-width: 0;
  }
  .storage-trigger {
    margin-top: 0;
  }
  .summary {
    display: flex;
    align-items: start;
    gap: 0.35rem;
    margin: 0.5rem 0.5rem 0;
    padding: 0.5rem;
    border-radius: 0.4rem;
    font-size: 0.8125rem;
    background: light-dark(#e8f0f9, #30455d);
    color: light-dark(#244e74, #e0efff);
  }
  .summary.urgent,
  .notice.urgent {
    background: light-dark(#fbe7e4, #522927);
    color: light-dark(#8c3329, #ffcdc6);
  }
  .summary > div {
    flex: 1;
    min-width: 0;
  }
  .summary p {
    margin: 0;
  }
  .summary .usage {
    margin-top: 0.2rem;
  }
  .summary .dismiss {
    flex: none;
    min-width: 1.75rem;
    min-height: 1.75rem;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font-size: 1.1rem;
    line-height: 1;
  }
  .account-body:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: -3px;
  }
  .measure {
    display: grid;
    gap: 0.3rem;
  }
  .notice {
    padding: 0.7rem;
    border-radius: 0.4rem;
    background: light-dark(#e8f0f9, #30455d);
    color: light-dark(#244e74, #e0efff);
  }
</style>
