<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import type { CopyReview, SyncPort, SyncState } from '../sync/service-types';

  let {
    sync,
    value,
    browser,
    archives = false,
    busy,
    perform,
  }: {
    sync: SyncPort;
    value: SyncState;
    browser: boolean;
    archives?: boolean;
    busy: boolean;
    perform: (action: () => Promise<void>) => Promise<void>;
  } = $props();
  let alive = true;
  let review = $state.raw<CopyReview>();
  let url = $state('');
  let downloaded = $state(false);
  let confirmed = $state(false);
  let saved = $state(false);
  let prepareButton = $state<HTMLButtonElement>();
  let download = $state<HTMLAnchorElement>();
  let check = $state<HTMLInputElement>();
  let message = $state<HTMLParagraphElement>();

  function reset() {
    if (url) URL.revokeObjectURL(url);
    url = '';
    review = undefined;
    downloaded = confirmed = saved = false;
  }
  onDestroy(() => {
    alive = false;
    reset();
  });

  async function prepare() {
    if (busy) return;
    reset();
    await perform(async () => {
      try {
        const result = archives
          ? await sync.exportCopyArchives?.(browser)
          : await sync.prepareCopyRecovery?.(browser);
        if (!result || !alive) return;
        if (result.file) url = URL.createObjectURL(result.file);
        else downloaded = saved = true;
        if ('archive' in result) review = result as CopyReview;
      } catch {
        throw Error(
          'Could not export the copies. Both are retained. Try again.',
        );
      }
    });
    await tick();
    if (alive && document.activeElement === prepareButton)
      (download ?? check)?.focus();
  }

  async function archive() {
    const captured = review;
    if (busy || !captured || !confirmed || !downloaded) return;
    await perform(async () => {
      try {
        await captured.archive();
      } catch {
        throw Error(
          'Could not archive the copies. Export both copies again and check the new file.',
        );
      } finally {
        reset();
      }
    });
    await tick();
    if (alive && document.activeElement === document.body)
      (value.copyResolved ? message : prepareButton)?.focus();
  }
</script>

{#if archives || value.copyConflict}
  <section class="sync-recovery">
    {#if !archives}
      <h3>Two saved copies</h3>
      <p>
        Your local notes and the saved sync copy need review. Close any other
        Scratchtree windows, then export both copies. The recovery file includes
        private notes and unfinished work. Keep it safe. Restore backup cannot
        open this file.
      </p>
    {/if}
    <button bind:this={prepareButton} aria-disabled={busy} onclick={prepare}
      >{archives ? 'Export archived copies' : 'Export both copies'}</button
    >
    {#if url}
      <a
        bind:this={download}
        href={url}
        download={archives
          ? 'scratchtree-archived-copies.json'
          : 'scratchtree-both-copies.json'}
        onclick={() => (downloaded = true)}
        >{archives ? 'Download archived copies' : 'Download both copies'}</a
      >
    {:else if saved}
      <p role="status">Recovery file saved.</p>
    {/if}
    {#if review}
      <p>
        {#if value.detachedCopy}Archiving keeps your local notes active and
          saves both copies on this device. Signing in again can then clear the
          reviewed sync cache.{:else}Archiving keeps the account copy active and
          saves both versions on this device.{/if} The copies stay separate. You can
        export both versions again from Sync details.
      </p>
      <label
        ><input
          bind:this={check}
          type="checkbox"
          disabled={busy || !downloaded}
          bind:checked={confirmed}
        />
        I saved and checked the recovery file.</label
      >
      <button disabled={busy || !downloaded || !confirmed} onclick={archive}
        >Archive both copies</button
      >
    {/if}
  </section>
{:else if value.copyResolved}
  <p bind:this={message} role="status" tabindex="-1">
    Both copies are archived. {value.readOnlyRecovery
      ? 'Reopen Scratchtree to continue.'
      : value.detachedCopy
        ? 'Try signing in again.'
        : 'Try signing out again.'}
  </p>
{/if}

<style>
  section {
    display: grid;
    gap: 0.4rem;
    justify-items: start;
    overflow-wrap: anywhere;
  }
  a {
    color: var(--link);
  }
</style>
