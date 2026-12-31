<script lang="ts">
  import { incident } from '../diagnostics/runtime';
  import { onMount, tick } from 'svelte';
  import Workspace from './Workspace.svelte';
  import {
    InterruptedWorkspace,
    type RecoveryReview,
  } from '../platform/interrupted-workspace';
  import { getAppearance } from '../platform/appearance-context';
  import {
    applyWebUpdate,
    checkForWebUpdate,
    prepareOfflineShell,
  } from '../platform/browser-offline';
  import {
    openWebWorkspace,
    type WebWorkspace,
  } from '../platform/web-workspace';
  import type { WorkspaceController } from '../workspace/controller';

  const appearance = getAppearance();

  let workspace = $state.raw<WebWorkspace>();
  let controller: WorkspaceController | undefined;
  let unsubscribe: (() => void) | undefined;
  let scope: AbortController;
  let opening = $state(false);
  let startup = $state('');
  let interrupted = $state.raw<InterruptedWorkspace>();
  let review = $state.raw<RecoveryReview>();
  let recoveryError = $state('');
  let downloaded = $state(false);
  let confirmed = $state(false);
  let recovering = $state(false);
  let recoveryUrl = $state('');
  let download = $state<HTMLAnchorElement>();
  let prepareButton = $state<HTMLButtonElement>();

  function forgetReview() {
    if (recoveryUrl) URL.revokeObjectURL(recoveryUrl);
    recoveryUrl = '';
    review = undefined;
    downloaded = confirmed = false;
  }

  async function prepareRecovery() {
    if (!interrupted || recovering || opening) return;
    recoveryError = '';
    recovering = true;
    try {
      const prepared = await interrupted.prepare();
      if (scope.signal.aborted) return;
      recoveryUrl = URL.createObjectURL(prepared.file);
      review = prepared;
    } catch {
      recoveryError =
        'Could not prepare the recovery file. Keep this browser’s local data and try again.';
    } finally {
      recovering = false;
      await tick();
      if (document.activeElement === document.body)
        (download ?? prepareButton)?.focus();
    }
  }
  async function archiveReviewed() {
    if (!review || !confirmed || !downloaded || recovering || opening) return;
    recovering = true;
    try {
      await review.archive();
    } catch {
      recoveryError =
        'Could not archive this copy. Keep the file, close other Scratchtree tabs, and prepare a fresh copy.';
      forgetReview();
      return;
    } finally {
      recovering = false;
      await tick();
      if (recoveryError && document.activeElement === document.body)
        prepareButton?.focus();
    }
    await open();
  }
  let busy = $state(true);
  let parked = $state(false);
  let parking: Promise<void> | undefined;
  let preparing = $state(false);
  let offlineStatus = $state('');
  let checking = $state(false);
  let applying = $state(false);
  let updateReady = $state(false);
  let updateStatus = $state('');
  let applyButton: HTMLButtonElement | undefined = $state();
  let retryButton: HTMLButtonElement | undefined = $state();

  async function prepare() {
    if (preparing) return;
    preparing = true;
    try {
      await prepareOfflineShell();
      offlineStatus = 'Ready to reopen offline';
    } catch {
      offlineStatus =
        'Offline reopening is unavailable. You can keep editing in this tab.';
    } finally {
      preparing = false;
    }
  }

  // A pending card can be visible before IndexedDB has committed even
  // the recovery record. An asynchronous pagehide flush cannot stop a reload.
  const handoff = (operation?: string | null) =>
    (import.meta.env.MODE === 'public-web-catalog' ||
      import.meta.env.MODE === 'public-web-sync') &&
    operation === 'restore';
  function warnPendingCapture(event: BeforeUnloadEvent) {
    if (
      !controller?.state.pendingCaptures.length &&
      !controller?.state.catalogRecovery &&
      !handoff(controller?.state.operation)
    )
      return;
    event.preventDefault();
    event.returnValue = true;
  }

  function close() {
    window.removeEventListener('beforeunload', warnPendingCapture);
    unsubscribe?.();
    unsubscribe = undefined;
    controller = undefined;
    busy = true;
    workspace?.close();
    workspace = undefined;
  }

  async function open() {
    if (opening || recovering || workspace || scope.signal.aborted) return;
    forgetReview();
    recoveryError = '';
    interrupted = undefined;
    const restoreFocus = retryButton === document.activeElement;
    startup = '';
    opening = true;
    try {
      const candidate = await openWebWorkspace(scope.signal);
      if (scope.signal.aborted) {
        candidate?.close();
        return;
      }
      if (candidate) {
        workspace = candidate;
        candidate.onRestoreReadFailure?.(() => {
          if (workspace !== candidate || scope.signal.aborted) return;
          // Restore has checkpointed the editor and blocked interaction. The
          // old generation is now read-only. Retry must only open the new one.
          close();
          startup = 'Your notes were restored. Try again to reopen them.';
          void tick().then(() => {
            if (!workspace && !scope.signal.aborted) retryButton?.focus();
          });
        });
        void prepare();
      } else startup = 'Scratchtree is open in another tab';
    } catch (error) {
      if (error instanceof InterruptedWorkspace) interrupted = error;
      else if (!scope.signal.aborted) incident('open');
      if (!scope.signal.aborted)
        startup =
          error instanceof Error
            ? error.message
            : 'Scratchtree could not open your local notes.';
    } finally {
      opening = false;
      if (restoreFocus && startup) {
        await tick();
        if (document.activeElement === document.body) retryButton?.focus();
      }
    }
  }

  function attachController(value: WorkspaceController) {
    controller = value;
    workspace?.attachController?.(value);
    unsubscribe?.();
    unsubscribe = value.subscribe((state) => {
      // Register synchronously with capture publication, and keep idle pages
      // eligible for normal browser back and forward caching.
      if (
        state.pendingCaptures.length ||
        state.catalogRecovery ||
        handoff(state.operation)
      )
        window.addEventListener('beforeunload', warnPendingCapture);
      else window.removeEventListener('beforeunload', warnPendingCapture);
      busy =
        !state.loaded ||
        !!state.catalogRecovery ||
        state.operation !== null ||
        state.preview !== null;
    });
  }

  function checkpointWhenHidden() {
    if (document.visibilityState === 'hidden' && !parked && !applying)
      void controller?.flush();
  }

  function leave(event: PageTransitionEvent) {
    if (applying) return;
    if (!event.persisted) {
      void controller?.flush();
      return;
    }
    if (!workspace || parking) return;
    parked = true;
    parking = (async () => {
      if (!controller || (await controller.flush())) close();
    })();
  }

  async function resume(event: PageTransitionEvent) {
    if (!event.persisted) return;
    await parking;
    parking = undefined;
    parked = false;
    if (!workspace) await open();
  }

  async function check() {
    if (checking || applying || preparing) return;
    // This explicit retry may fetch files for an interrupted first load.
    if (!navigator.serviceWorker?.controller) await prepare();
    if (!navigator.serviceWorker?.controller) return;
    checking = true;
    updateReady = false;
    updateStatus = 'Checking for updates…';
    try {
      updateReady = (await checkForWebUpdate()) === 'available';
      if (!updateReady && offlineStatus !== 'Ready to reopen offline')
        await prepare();
      updateStatus = updateReady
        ? 'Update available'
        : offlineStatus === 'Ready to reopen offline'
          ? 'Up to date'
          : offlineStatus;
    } catch {
      updateStatus = 'Could not check for updates. Try again.';
    } finally {
      checking = false;
    }
  }

  async function apply() {
    const editor = controller;
    if (!editor || !workspace || busy || applying || parked || !updateReady)
      return;
    applying = true;
    updateStatus = 'Applying update…';
    await tick();
    try {
      if (await applyWebUpdate(() => editor.flush())) return;
      updateStatus = 'Save your changes before applying the update.';
    } catch {
      updateStatus = 'Could not apply the update. Try again.';
    }
    applying = false;
    await tick();
    if (document.activeElement === document.body) applyButton?.focus();
  }

  onMount(() => {
    scope = new AbortController();
    void open();
    document.addEventListener('visibilitychange', checkpointWhenHidden);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', resume);
    return () => {
      scope.abort();
      forgetReview();
      close();
      document.removeEventListener('visibilitychange', checkpointWhenHidden);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', resume);
    };
  });
</script>

{#snippet webActions()}
  <button onclick={check} disabled={preparing || checking || applying}
    >Check for updates</button
  >
  {#if updateReady}<button
      bind:this={applyButton}
      onclick={apply}
      disabled={busy || applying}>Apply update</button
    >{/if}
  <p role="status">{updateStatus || offlineStatus}</p>
{/snippet}

{#if workspace}
  {#key workspace}
    <Workspace
      repository={workspace.repository}
      auth={workspace.auth}
      billing={workspace.billing}
      sync={workspace.sync}
      browserBackup={workspace.backup}
      {webActions}
      webSuspended={applying || parked}
      appearance={appearance.preference}
      onappearancechange={appearance.setPreference}
      onready={attachController}
    />
  {/key}
{:else}
  <main class="web-opening" aria-busy={opening}>
    {#if startup}
      <h1>{startup}</h1>
      {#if interrupted}
        <p>
          Some submissions may not have finished saving. Download a recovery
          file and check its contents. Archiving keeps a local copy of the text
          without submitting it again.
        </p>
        {#if review}
          <p>
            {review.pending} interrupted {review.pending === 1
              ? 'submission'
              : 'submissions'}. The file contains private note text and recovery
            details. Keep it somewhere safe.
          </p>
          <a
            bind:this={download}
            href={recoveryUrl}
            download="scratchtree-interrupted.json"
            onclick={() => (downloaded = true)}>Download recovery file</a
          >
          <p>
            <label
              ><input
                type="checkbox"
                disabled={!downloaded || recovering}
                bind:checked={confirmed}
              /> I saved and checked the recovery file.</label
            >
          </p>
          <button disabled={!confirmed || recovering} onclick={archiveReviewed}
            >Archive and open notes</button
          >
        {:else}
          <button
            bind:this={prepareButton}
            disabled={recovering}
            onclick={prepareRecovery}>Prepare recovery file</button
          >
        {/if}
        {#if recovering}<p role="status">
            {review
              ? 'Archiving interrupted work…'
              : 'Preparing recovery file…'}
          </p>{/if}
        {#if recoveryError}<p role="alert">{recoveryError}</p>{/if}
      {/if}
      <button bind:this={retryButton} disabled={recovering} onclick={open}
        >Try again</button
      >
    {:else}
      <p role="status">Opening local notes…</p>
    {/if}
  </main>
{/if}

<style>
  .web-opening {
    display: block;
    max-width: 42rem;
    margin: 3rem auto;
    padding-inline: 1rem;
  }

  p[role='status'] {
    margin: 0;
  }
</style>
