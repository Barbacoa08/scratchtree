<script lang="ts">
  import { diagnostics, incident } from '../diagnostics/runtime';
  import { OverflowReviewError } from '../sync/service-types';
  import type {
    OverflowInspection,
    OverflowSelection,
    SyncPort,
    SyncState,
  } from '../sync/service-types';
  import { timestampPresentation } from '../domain/timestamps';
  import Icon from './Icon.svelte';
  import CopyRecovery from './CopyRecovery.svelte';
  import RecoveryDialog from './RecoveryDialog.svelte';
  import { tick, onDestroy, type Snippet } from 'svelte';
  let {
    sync,
    browserBackup = false,
    value,
    activity,
    syncingLabel = 'Syncing',
    onactionchange = () => {},
    onrecoverychange = () => {},
    onmodalchange = () => {},
    onrestorefocus = () => {},
  }: {
    sync: SyncPort;
    browserBackup?: boolean;
    value: SyncState;
    activity?: Snippet;
    syncingLabel?: string | null;
    onactionchange?: (active: boolean) => void;
    onrecoverychange?: (active: boolean) => void;
    onmodalchange?: (active: boolean) => void;
    onrestorefocus?: () => void;
  } = $props();
  let alive = true;
  let busy = $state(false);
  let error = $state('');
  let summary = $state<HTMLParagraphElement>();
  let rawReview = $state<HTMLButtonElement>();
  let retry = $state<HTMLButtonElement>();
  let restart = $state<HTMLButtonElement>();
  let recoveryOpen = $state(false);
  let recoveryOptions = $state<HTMLButtonElement>();
  let recoveryMessage = $state('');
  let recoveryError = $state('');
  let activityPane = $state<HTMLDivElement>();
  const recoveryId = $props.id();
  const hasRecovery = $derived(
    value.recoveries > 0 ||
      (recoveryOpen && (busy || !!recoveryMessage || !!recoveryError)),
  );
  const canRetry = $derived(
    value.state === 'needs-sync' && !value.readOnlyRecovery,
  );
  const canRestart = $derived(
    canRetry && value.setupRestart === 'available' && !!sync.restartSetup,
  );
  let reviewBlocked = $state(false);
  let inspection = $state.raw<OverflowInspection | null>(null);
  $effect(() => onactionchange(busy || !!error || !!inspection));
  $effect(() => onrecoverychange(recoveryOpen));
  $effect.pre(() => {
    if (!canRetry && retry && document.activeElement === retry)
      summary?.focus();
    if (!canRestart && restart && document.activeElement === restart)
      (canRetry ? retry : summary)?.focus();
    if (!hasRecovery) {
      if (
        recoveryOptions === document.activeElement ||
        (recoveryOpen && activityPane?.contains(document.activeElement))
      )
        summary?.focus();
      recoveryOpen = false;
    }
  });
  onDestroy(() => {
    alive = false;
    onactionchange(false);
    onrecoverychange(false);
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
  function dismissRecovery() {
    if (busy) return;
    recoveryOptions?.focus();
    recoveryOpen = false;
    recoveryMessage = '';
    recoveryError = '';
  }
  async function retrySync() {
    const failed = diagnostics().sync.retry();
    try {
      await sync.retry();
    } catch (error) {
      failed();
      throw error;
    }
  }
  async function exportRecovery() {
    if (busy || value.recoveries === 0) return;
    busy = true;
    recoveryMessage = '';
    recoveryError = '';
    try {
      if (await sync.exportRecovery())
        recoveryMessage = browserBackup
          ? 'Recovery ready to download.'
          : 'Recovery exported.';
    } catch (cause) {
      incident('recovery');
      recoveryError =
        cause instanceof Error
          ? cause.message
          : 'Recovery could not be exported. Please try again.';
    } finally {
      busy = false;
    }
  }
  function closeRecovery() {
    if (busy) return;
    inspection = null;
    reviewBlocked = false;
    onmodalchange(false);
    error = '';
    void tick().then(() => {
      if (inspection || document.activeElement !== document.body) return;
      if (alive && summary?.isConnected) (rawReview ?? summary).focus();
      else onrestorefocus();
    });
  }
  async function removeRaw(request: OverflowSelection) {
    await perform(async () => {
      if (reviewBlocked || !sync.purgeOverflow || !sync.inspectOverflow) return;
      try {
        await sync.purgeOverflow(request);
      } catch (cause) {
        if (
          cause instanceof OverflowReviewError &&
          cause.reason !== 'connection'
        )
          reviewBlocked = true;
        throw cause;
      }
      // A refresh failure after success must not resubmit the old selection.
      reviewBlocked = true;
      inspection = await sync.inspectOverflow(request.epoch);
      reviewBlocked = false;
    });
  }
  const icons = {
    'local-only': 'monitor',
    offline: 'monitor',
    'needs-sync': 'warning',
    syncing: 'sync',
    'up-to-date': 'check',
  } as const;
  const labels = {
    'local-only': 'Local only',
    offline: 'Offline',
    'needs-sync': 'Sync needs attention',
    syncing: 'Syncing',
    'up-to-date': 'Up to date',
  };
</script>

<div class="sync-status">
  <p
    class="sync-status-summary"
    class:sync-warning={value.state === 'needs-sync' || value.copyConflict}
    bind:this={summary}
    tabindex="-1"
    role="status"
  >
    {#if value.copyConflict}
      <Icon name="warning" /> Local changes need review
    {:else if value.state !== 'syncing' || syncingLabel !== null}
      <Icon name={icons[value.state]} />
      {value.state === 'syncing' ? syncingLabel : labels[value.state]}
    {/if}
  </p>

  {#if value.state === 'needs-sync'}
    {#if value.detail}<p>{value.detail}</p>{/if}
    {#if value.setupRestart === 'over-limit'}
      <p>Reduce saved text to 36 MB or less before restarting sync setup.</p>
    {/if}
    {#if canRestart && sync.restartSetup}
      <button
        bind:this={restart}
        aria-disabled={busy}
        onclick={() => void perform(() => sync.restartSetup!())}
        >Restart sync setup</button
      >
    {/if}
    {#if canRetry}
      <button
        bind:this={retry}
        aria-disabled={busy}
        onclick={() => void perform(retrySync)}>Retry sync</button
      >
    {/if}
  {:else if value.state === 'local-only' && value.detail}
    <p>{value.detail}</p>
  {/if}

  {#if sync.prepareCopyRecovery && (value.copyConflict || value.copyResolved)}
    {#key value.scope}
      <CopyRecovery {sync} {value} browser={browserBackup} {busy} {perform} />
    {/key}
  {/if}

  {#if activity || value.lastConfirmed !== null || hasRecovery || value.hasCopyArchives}
    <details
      class="sync-confirmation"
      ontoggle={(event) => {
        if (!event.currentTarget.open && recoveryOpen && !busy) {
          recoveryOpen = false;
          recoveryMessage = '';
          recoveryError = '';
        }
      }}
    >
      <summary>Sync details</summary>
      <div class="sync-detail-content">
        <div>
          {#if hasRecovery}<button
              bind:this={recoveryOptions}
              aria-controls={recoveryId}
              aria-expanded={recoveryOpen}
              aria-disabled={busy}
              onclick={() => {
                if (busy) return;
                if (recoveryOpen) dismissRecovery();
                else recoveryOpen = true;
              }}>Recovery options</button
            >{/if}
        </div>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard access to the scrollable activity.) -->
        <div
          id={recoveryId}
          bind:this={activityPane}
          class="sync-detail-activity"
          role="region"
          aria-label={recoveryOpen ? 'Recovery' : 'Sync activity'}
          tabindex={recoveryOpen ? undefined : 0}
        >
          {#if recoveryOpen && hasRecovery}
            <p role="status">{recoveryMessage}</p>
            {#if recoveryError}<p role="alert">{recoveryError}</p>{/if}
            <button
              aria-disabled={busy || value.recoveries === 0}
              onclick={exportRecovery}>Export recovery</button
            >
            <button aria-disabled={busy} onclick={dismissRecovery}
              >Dismiss recovery</button
            >
          {:else}
            {#if value.state !== 'local-only' && value.lastConfirmed !== null}
              {@const confirmed = timestampPresentation(
                value.lastConfirmed,
                'created',
              )}
              <p>
                Last confirmed <time datetime={confirmed.datetime}
                  >{confirmed.label}</time
                >
              </p>
            {/if}
            {#if value.hasCopyArchives && sync.exportCopyArchives}
              {#key value.scope}
                <CopyRecovery
                  {sync}
                  {value}
                  browser={browserBackup}
                  archives
                  {busy}
                  {perform}
                />
              {/key}
            {/if}
            {@render activity?.()}
          {/if}
        </div>
      </div>
    </details>
  {/if}

  {#if value.overflow}
    <section class="sync-recovery">
      <h3>Raw library recovery</h3>
      <button
        aria-disabled={busy}
        onclick={() =>
          void perform(() => sync.exportOverflow(value.overflow?.epoch))}
        >Export full raw library</button
      >
      {#if value.overflow.correctable !== false && sync.inspectOverflow && sync.purgeOverflow}
        <button
          bind:this={rawReview}
          aria-disabled={busy}
          onclick={() =>
            void perform(async () => {
              const result = await sync.inspectOverflow!(value.overflow?.epoch);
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
      {reviewBlocked}
      pending={busy}
      {error}
      onremove={(request) => void removeRaw(request)}
      onclose={closeRecovery}
    />{/if}
</div>
