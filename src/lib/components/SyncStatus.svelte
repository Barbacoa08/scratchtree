<script lang="ts">
  import type { SyncPort, SyncState } from '../sync/service-types';
  import { timestampPresentation } from '../domain/timestamps';
  import Icon from './Icon.svelte';
  import RecoveryDialog from './RecoveryDialog.svelte';
  import { tick, onDestroy } from 'svelte';
  let {
    sync,
    value,
    onactionchange = () => {},
    onmodalchange = () => {},
    onrestorefocus = () => {},
  }: {
    sync: SyncPort;
    value: SyncState;
    onactionchange?: (active: boolean) => void;
    onmodalchange?: (active: boolean) => void;
    onrestorefocus?: () => void;
  } = $props();
  let alive = true;
  let busy = $state(false);
  let error = $state('');
  let summary = $state<HTMLParagraphElement>();
  let rawReview = $state<HTMLButtonElement>();
  let retry = $state<HTMLButtonElement>();
  const canRetry = $derived(
    value.state === 'needs-sync' && !value.readOnlyRecovery,
  );
  let inspection = $state<Awaited<
    ReturnType<NonNullable<SyncPort['inspectOverflow']>>
  > | null>(null);
  $effect(() => onactionchange(busy || !!error || !!inspection));
  $effect.pre(() => {
    if (!canRetry && retry && document.activeElement === retry)
      summary?.focus();
  });
  onDestroy(() => {
    alive = false;
    onactionchange(false);
    onmodalchange(false);
  });
  async function perform(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      await action();
    } catch (cause) {
      error =
        cause instanceof Error
          ? cause.message
          : 'The operation could not finish. Please try again.';
    } finally {
      busy = false;
    }
  }
  function closeRecovery() {
    if (busy) return;
    inspection = null;
    onmodalchange(false);
    error = '';
    void tick().then(() => {
      if (inspection || document.activeElement !== document.body) return;
      if (alive && summary?.isConnected) (rawReview ?? summary).focus();
      else onrestorefocus();
    });
  }
  async function removeRaw(request: { epoch: string; ids: string[] }) {
    await perform(async () => {
      if (!sync.purgeOverflow || !sync.inspectOverflow) return;
      await sync.purgeOverflow(structuredClone(request));
      inspection = await sync.inspectOverflow();
    });
  }
  const icons = {
    'local-only': 'monitor',
    'needs-sync': 'warning',
    syncing: 'sync',
    'up-to-date': 'check',
  } as const;
  const labels = {
    'local-only': 'Local only',
    'needs-sync': 'Sync needs attention',
    syncing: 'Syncing',
    'up-to-date': 'Up to date',
  };
</script>

<div class="sync-status">
  <p
    class="sync-status-summary"
    class:sync-warning={value.state === 'needs-sync'}
    bind:this={summary}
    tabindex="-1"
    role="status"
  >
    <Icon name={icons[value.state]} />
    {labels[value.state]}
  </p>

  {#if value.state === 'needs-sync'}
    {#if value.detail}<p>{value.detail}</p>{/if}
    {#if canRetry}
      <button
        bind:this={retry}
        aria-disabled={busy}
        onclick={() => void perform(() => sync.retry())}>Retry sync</button
      >
    {/if}
  {:else if value.state === 'local-only' && value.detail}
    <p>{value.detail}</p>
  {/if}

  {#if value.state !== 'local-only' && value.lastConfirmed !== null}
    {@const confirmed = timestampPresentation(value.lastConfirmed, 'created')}
    <details class="sync-confirmation">
      <summary>Sync details</summary>
      <p>
        Last confirmed <time datetime={confirmed.datetime}
          >{confirmed.label}</time
        >
      </p>
    </details>
  {/if}

  {#if value.recoveries > 0}
    <section class="sync-recovery">
      <h3>Recovered work</h3>
      <p>
        {value.recoveries}
        {value.recoveries === 1 ? 'recovery item' : 'recovery items'} available to
        export.
      </p>
      <button
        aria-disabled={busy}
        onclick={() => void perform(() => sync.exportRecovery())}
        >Export recovery</button
      >
    </section>
  {/if}
  {#if value.overflow}
    <section class="sync-recovery">
      <h3>Raw library recovery</h3>
      <button
        aria-disabled={busy}
        onclick={() => void perform(() => sync.exportOverflow())}
        >Export full raw library</button
      >
      {#if value.overflow.correctable !== false && sync.inspectOverflow && sync.purgeOverflow}
        <button
          bind:this={rawReview}
          aria-disabled={busy}
          onclick={() =>
            void perform(async () => {
              const result = await sync.inspectOverflow!();
              if (!alive) return;
              onmodalchange(true);
              inspection = result;
            })}>Review raw notes</button
        >
      {/if}
    </section>
  {/if}
  {#if error && !inspection}<p role="alert">{error}</p>{/if}

  {#if inspection}<RecoveryDialog
      {inspection}
      pending={busy}
      {error}
      onremove={(request) => void removeRaw(request)}
      onclose={closeRecovery}
    />{/if}
</div>
