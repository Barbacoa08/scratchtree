<script lang="ts">
  import { TransferHold } from '../lib/platform/transfer-hold';
  import { incident } from '../lib/diagnostics/runtime';
  import { invoke, isTauri } from '@tauri-apps/api/core';
  import { isLinuxDesktop } from '../lib/platform/desktop-platform';
  import { onMount, tick, type Snippet } from 'svelte';
  import { writable } from 'svelte/store';
  import { getAppearance } from '../lib/platform/appearance-context';
  import Workspace from '#lib/components/Workspace.svelte';
  import DesktopUpdate from '../lib/components/DesktopUpdate.svelte';
  import type { DesktopUpdateAccess } from '../lib/platform/desktop-update-policy';
  import {
    InterruptedWorkspace,
    type RecoveryReview,
  } from '../lib/platform/interrupted-workspace';
  import type { CloseAdapter } from '../lib/platform/lifecycle';
  import type { Repository } from '../lib/platform/workspace';
  import type { AuthPort, SyncPort } from '../lib/sync/service-types';
  import type { StagingBillingPort } from '../lib/sync/staging-account';
  import type { PersistentSession } from '../lib/sync/session';
  import type { WorkspaceController } from '../lib/workspace/controller';
  import { cloudConfiguration } from '../lib/sync/configuration';
  import { syncProfile } from '../lib/sync/sync-profile';
  import {
    desktopUpdatePort,
    macDesktopUpdates,
    type DesktopUpdatePort,
    type DesktopUpdateWorkspace,
  } from '../lib/platform/desktop-updates';
  let auth: AuthPort | undefined = $state();
  let billing: StagingBillingPort | undefined = $state();
  let sync: SyncPort | undefined = $state();
  let repository: Repository | undefined = $state();
  let ready = $state<((c: WorkspaceController) => void) | undefined>();
  let windowAdapter: CloseAdapter | undefined = $state();
  let desktopUpdates: DesktopUpdatePort | undefined = $state();
  let updateWorkspace: DesktopUpdateWorkspace | undefined = $state();
  let updateModalOpen = $state(false);
  const updateAccess = writable<DesktopUpdateAccess>(null);
  let stopUpdateAccess: (() => void) | undefined;
  const appearance = getAppearance();
  let phase = $state<'idle' | 'opening' | 'failed' | 'ready'>('idle');
  let retryButton = $state<HTMLButtonElement>();
  let localRecoveryButton = $state<HTMLButtonElement>();
  let showOpening = $state(false);
  let explainKeychain = $state(false);
  let skipConnection = $state<AbortController>();
  let workspaceSettled = $state(false);
  let openingVisible = $derived(
    showOpening && phase !== 'failed' && !workspaceSettled,
  );
  let openingController: AbortController | undefined;
  let session: PersistentSession | undefined;
  const catalogProbe = import.meta.env.MODE === 'native-catalog';
  const catalogBuild = catalogProbe || import.meta.env.MODE === 'mac-sync';
  let catalog =
    $state.raw<import('../lib/platform/web-workspace').WebWorkspace>();
  let transferHold = $state.raw<TransferHold>();
  let interrupted = $state.raw<InterruptedWorkspace>();
  let review = $state.raw<RecoveryReview>();
  let recoveryStep = $state<'saving' | 'archiving'>();
  let recoveryError = $state('');
  let confirmed = $state(false);
  let reopenLocally = false;
  let saveRecoveryButton = $state<HTMLButtonElement>();
  let confirmRecovery = $state<HTMLInputElement>();
  let restoreCommitted = $state(false);
  let profileBusy = $state(false);
  let releaseProfile: (() => Promise<void>) | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const mac = isTauri() && !isLinuxDesktop();
  let startupReveal: Promise<void> | undefined;

  function revealStartup() {
    if (!mac) return;
    return (startupReveal ??= invoke<void>('startup_show').catch((error) => {
      startupReveal = undefined;
      throw error;
    }));
  }

  $effect(() => {
    if (openingVisible || workspaceSettled || phase === 'failed')
      void tick()
        .then(revealStartup)
        .catch(() => {
          incident('quit');
          console.error('Could not show Scratchtree after launch.');
        });
  });

  function workspaceOpened(controller: WorkspaceController) {
    clearTimeout(noticeTimer);
    ready?.(controller);
    workspaceSettled = true;
  }

  async function saveRecovery() {
    if (!catalogBuild) return;
    const signal = openingController?.signal;
    if (!interrupted || !signal || signal.aborted || recoveryStep) return;
    recoveryStep = 'saving';
    recoveryError = '';
    try {
      const prepared = await interrupted.prepare();
      signal.throwIfAborted();
      const { saveNativeInterruptedRecovery } =
        await import('../lib/catalog/native-export');
      signal.throwIfAborted();
      const path = await saveNativeInterruptedRecovery(prepared.file);
      if (path !== null && !signal.aborted) review = prepared;
    } catch {
      if (!signal.aborted)
        recoveryError =
          'Could not save the recovery file. Your interrupted work is still on this device. If a previous export was interrupted, quit Scratchtree, reopen it, and save again.';
    } finally {
      recoveryStep = undefined;
      await tick();
      if (!signal.aborted && document.activeElement === document.body)
        (review ? confirmRecovery : saveRecoveryButton)?.focus();
    }
  }

  async function archiveRecovery() {
    if (!catalogBuild) return;
    const signal = openingController?.signal;
    if (!review || !confirmed || !signal || signal.aborted || recoveryStep)
      return;
    recoveryStep = 'archiving';
    try {
      await review.archive();
    } catch {
      if (!signal.aborted) {
        recoveryError =
          'Could not archive this copy. Keep the file and save a fresh copy, or try opening your notes again.';
        review = undefined;
        confirmed = false;
      }
    } finally {
      recoveryStep = undefined;
    }
    if (signal.aborted) return;
    if (review) await open(reopenLocally);
    else {
      await tick();
      if (document.activeElement === document.body) saveRecoveryButton?.focus();
    }
  }

  async function open(useLocalRecovery = false) {
    if (phase === 'opening' || phase === 'ready' || recoveryStep) return;
    const initiatingButton =
      useLocalRecovery && !interrupted ? localRecoveryButton : retryButton;
    transferHold = undefined;
    interrupted = review = undefined;
    recoveryError = '';
    confirmed = false;
    const controller = new AbortController();
    openingController = controller;
    const restoreFocus = document.activeElement === initiatingButton;
    let newerFocus = false;
    function observeFocus(event: FocusEvent) {
      if (
        event.target instanceof Element &&
        event.target !== initiatingButton &&
        event.target !== document.body &&
        event.target !== document.documentElement
      )
        newerFocus = true;
    }
    if (restoreFocus)
      document.addEventListener('focusin', observeFocus, {
        signal: controller.signal,
      });

    profileBusy = false;
    showOpening = phase === 'failed';
    explainKeychain = false;
    phase = 'opening';
    noticeTimer = setTimeout(() => {
      if (!controller.signal.aborted) showOpening = true;
    }, 500);
    try {
      const parameters = new URL(location.href).searchParams;
      if (import.meta.env.DEV && parameters.has('fixture')) {
        const fixture = await import('../../tests/fixtures/browser');
        controller.signal.throwIfAborted();
        repository = fixture.repository;
        ready = fixture.ready;
        if (parameters.has('desktopUpdate')) {
          const updates = await import('../../tests/fixtures/desktop-updates');
          controller.signal.throwIfAborted();
          desktopUpdates = updates.fixtureDesktopUpdates(
            parameters.get('desktopUpdate'),
            fixture.repository,
          );
        }
        if (parameters.has('lifecycle')) windowAdapter = fixture.windowAdapter;
        if (parameters.has('authFixture')) {
          const authFixture = await import('../../tests/fixtures/auth-ui');
          controller.signal.throwIfAborted();
          auth = authFixture.auth;
          sync = authFixture.sync;
          if (parameters.get('authFixture') === 'staging')
            billing = authFixture.stagedBilling;
          authFixture.install();
        }
      } else {
        const [{ PersistentSession }, { nativeBackupFiles }] =
          await Promise.all([
            import('../lib/sync/session'),
            import('../lib/platform/native-backup-files'),
          ]);
        controller.signal.throwIfAborted();
        if (isTauri()) {
          // A relaunch may start before the old process finishes exiting.
          let acquired = false;
          for (let attempt = 0; attempt <= 25; attempt++) {
            if (attempt)
              await new Promise((resolve) => setTimeout(resolve, 80));
            controller.signal.throwIfAborted();
            if (
              await invoke<boolean>(
                'claim_profile',
                catalogBuild ? { catalog: true } : undefined,
              )
            ) {
              acquired = true;
              break;
            }
          }
          if (!acquired) {
            profileBusy = true;
            throw Error('Profile in use.');
          }
        }
        controller.signal.throwIfAborted();
        if (!isTauri() || navigator.locks) {
          const { acquireEditor } = await import('../lib/platform/editor-lock');
          const release = await acquireEditor(controller.signal);
          if (!release) {
            profileBusy = true;
            throw Error('Another window is using this editor.');
          }
          releaseProfile = release;
        }
        controller.signal.throwIfAborted();
        const beforeOpenCloudCache = mac
          ? async () => {
              controller.signal.throwIfAborted();
              showOpening = true;
              explainKeychain = true;
              await tick();
              await revealStartup();
              controller.signal.throwIfAborted();
            }
          : undefined;
        if (catalogBuild) {
          if (!isTauri() || !navigator.locks)
            throw Error('Missing native storage lock.');
          const { openLocalCatalog } =
            await import('../lib/catalog/local-editor');
          const current = await openLocalCatalog(
            controller.signal,
            syncProfile,
            useLocalRecovery
              ? 'local-session'
              : beforeOpenCloudCache &&
                  (async () => {
                    const skip = new AbortController();
                    skipConnection = skip;
                    await beforeOpenCloudCache();
                    return skip.signal;
                  }),
          );
          skipConnection = undefined;
          if (controller.signal.aborted) {
            current.close();
            releaseProfile?.();
            return;
          }
          catalog = current;
          auth = current.auth;
          billing = current.billing;
          if (mac)
            stopUpdateAccess = current.observeDesktopUpdateAccess?.(
              updateAccess.set,
            );
          sync = current.sync;
          ready = (workspace) => current.attachController?.(workspace);
          repository = current.repository;
          current.onRestoreReadFailure?.(() => {
            if (catalog !== current || controller.signal.aborted) return;
            restoreCommitted = true;
            current.close();
            stopUpdateAccess?.();
            stopUpdateAccess = undefined;
            updateAccess.set(null);
            billing = undefined;
            catalog = undefined;
            auth = undefined;
            sync = undefined;
            releaseProfile?.();
            releaseProfile = undefined;
            workspaceSettled = false;
            phase = 'failed';
            void tick().then(() => retryButton?.focus());
          });
        } else {
          const candidate = await PersistentSession.open({
            ...(syncProfile ?? cloudConfiguration),
            useLocalRecovery,
            files: nativeBackupFiles,
            signal: controller.signal,
            beforeOpenCloudCache,
          });
          if (controller.signal.aborted) {
            candidate.close();
            releaseProfile?.();
            return;
          }
          session = candidate;
          if (mac)
            stopUpdateAccess = candidate.observeDesktopUpdateAccess(
              updateAccess.set,
            );
          repository = candidate.repository;
          auth = candidate.auth;
          billing = candidate.billing;
          sync = candidate.sync;
          ready = (workspace) => candidate.attachController(workspace);
        }
      }
      phase = 'ready';
    } catch (error) {
      skipConnection = undefined;
      const releasing = releaseProfile?.();
      releaseProfile = undefined;
      clearTimeout(noticeTimer);
      if (catalogBuild && error instanceof TransferHold) {
        await releasing;
        if (!controller.signal.aborted) transferHold = error;
      } else if (catalogBuild && error instanceof InterruptedWorkspace) {
        // The native process still owns the profile. Release the Web Lock
        // before offering recovery so archiving can acquire it independently.
        await releasing;
        if (!controller.signal.aborted) {
          interrupted = error;
          reopenLocally = useLocalRecovery;
        }
      } else if (!controller.signal.aborted) {
        if (catalogBuild && useLocalRecovery) explainKeychain = true;
        if (!profileBusy) incident(useLocalRecovery ? 'recovery' : 'open');
      }
      if (!controller.signal.aborted) phase = 'failed';
    } finally {
      if (restoreFocus) {
        await tick();
        if (
          !newerFocus &&
          !controller.signal.aborted &&
          openingController === controller &&
          phase === 'failed'
        )
          (useLocalRecovery && !interrupted && !transferHold
            ? (localRecoveryButton ?? retryButton)
            : retryButton
          )?.focus();
        document.removeEventListener('focusin', observeFocus);
      }
    }
  }
  onMount(() => {
    if (!catalogProbe && mac)
      desktopUpdates = macDesktopUpdates(
        updateAccess.subscribe,
        async (account) => {
          if (catalog) await catalog.refreshDesktopUpdateAccess?.(account);
          else await session?.refreshDesktopUpdateAccess(account);
        },
      );
    else if (!catalogBuild && isTauri() && !syncProfile)
      desktopUpdates = { ...desktopUpdatePort, checkOnMount: true };
    void open();
    return () => {
      clearTimeout(noticeTimer);
      openingController?.abort();
      stopUpdateAccess?.();
      session?.close();
      catalog?.close();
      releaseProfile?.();
    };
  });
</script>

{#if desktopUpdates}
  <DesktopUpdate
    port={desktopUpdates}
    blocked={(mac && !workspaceSettled && phase !== 'failed') ||
      (updateWorkspace?.blocked ?? false)}
    workspaceReady={updateWorkspace?.ready ?? false}
    beforeInstall={async () => updateWorkspace?.beforeInstall() ?? 'blocked'}
    onmodalchange={(open) => {
      updateModalOpen = open;
      if (open && !workspaceSettled) showOpening = true;
    }}
    focusWorkspace={() => updateWorkspace?.focusStream()}
  >
    {#snippet children(footer)}
      {@render shell(footer)}
    {/snippet}
  </DesktopUpdate>
{:else}
  {@render shell(undefined)}
{/if}

{#snippet shell(updateFooter: Snippet | undefined)}
  {#if phase === 'ready' && repository}<Workspace
      {repository}
      desktopCatalogFiles={catalog?.backup}
      {auth}
      {billing}
      {sync}
      {windowAdapter}
      desktopUpdateFooter={updateFooter}
      desktopUpdateOpen={updateModalOpen}
      onDesktopUpdateWorkspace={updateFooter
        ? (workspace) => (updateWorkspace = workspace)
        : undefined}
      appearance={appearance.preference}
      onappearancechange={appearance.setPreference}
      initialViewHidden={!workspaceSettled}
      showStartupSync={mac}
      onready={workspaceOpened}
    />{/if}
  {#if !workspaceSettled}<main
      class="startup-screen"
      aria-labelledby={phase === 'failed' || openingVisible
        ? 'startup-title'
        : undefined}
    >
      {#if openingVisible}
        <section aria-label="Library loading">
          <div role="status">
            <h1 id="startup-title">Opening your notes…</h1>
            {#if explainKeychain}
              <p>
                If macOS asks for access to
                <strong>“Scratchtree WebCrypto Master Key,”</strong>
                respond in the macOS dialog. Scratchtree uses this key to keep you
                signed in. Your notes will open automatically once they’re ready.
              </p>
            {/if}
          </div>
          {#if skipConnection}
            <p>
              You can open local notes without syncing this time. Scratchtree
              will try to reconnect the next time it opens.
            </p>
            <button
              type="button"
              class="startup-local"
              onclick={() => skipConnection?.abort()}>Open local notes</button
            >
          {/if}
        </section>
      {/if}
      {#if phase === 'failed'}
        <div role="alert">
          {#if profileBusy}
            <h1 id="startup-title">Scratchtree is already open</h1>
            <p>Quit the other copy of Scratchtree, then try again.</p>
          {:else if catalogBuild && transferHold}
            <h1 id="startup-title">{transferHold.message}</h1>
          {:else if catalogBuild && interrupted}
            <h1 id="startup-title">{interrupted.message}</h1>
          {:else if restoreCommitted}
            <h1 id="startup-title">
              Your notes were restored. Try again to reopen them.
            </h1>
          {:else}
            <h1 id="startup-title">Couldn’t open your notes</h1>
            <p>Scratchtree kept your existing library in place.</p>{/if}
        </div>
        {#if catalogBuild && interrupted}
          <p>
            Some changes may already be saved. Save a recovery file and check
            its contents. Archiving keeps a local copy of the interrupted text
            and leaves saved notes in place.
          </p>
          {#if review}
            <p role="status">
              Recovery file saved with {review.pending} interrupted {review.pending ===
              1
                ? 'change'
                : 'changes'}.
            </p>
          {:else}
            <p>
              The recovery file contains private note text. Keep it somewhere
              safe.
            </p>
            <button
              type="button"
              class="startup-retry"
              bind:this={saveRecoveryButton}
              disabled={!!recoveryStep}
              onclick={saveRecovery}>Save recovery file…</button
            >
          {/if}
          <p>
            <label>
              <input
                type="checkbox"
                bind:this={confirmRecovery}
                bind:checked={confirmed}
                disabled={!review || !!recoveryStep}
              />
              I saved and checked the recovery file.
            </label>
          </p>
          <button
            type="button"
            class="startup-retry"
            disabled={!confirmed || !!recoveryStep}
            onclick={archiveRecovery}>Archive and open notes</button
          >
          {#if recoveryStep}
            <p role="status">
              {recoveryStep === 'saving'
                ? 'Saving recovery file…'
                : 'Archiving interrupted work…'}
            </p>
          {/if}
          {#if recoveryError}<p role="alert">{recoveryError}</p>{/if}
        {/if}
        <button
          type="button"
          class={interrupted ? 'startup-local' : 'startup-retry'}
          bind:this={retryButton}
          disabled={!!recoveryStep}
          onclick={() => void open(interrupted ? reopenLocally : false)}
          >Try again</button
        >
        {#if !transferHold && !interrupted && !profileBusy && catalogBuild && explainKeychain}
          <hr />
          <p>
            You can open the notes on this Mac without syncing. Scratchtree will
            try to reconnect the next time it opens.
          </p>
          <button
            type="button"
            class="startup-local"
            bind:this={localRecoveryButton}
            onclick={() => void open(true)}>Open local notes</button
          >
        {:else if !profileBusy && !catalogBuild}<hr />
          <p>
            You can open a separate set of local notes. Scratchtree will
            remember this choice for future launches, and your existing library
            will stay in place.
          </p>
          <button
            type="button"
            class="startup-local"
            bind:this={localRecoveryButton}
            onclick={() => void open(true)}>Use separate local notes</button
          >{/if}
      {/if}
    </main>{/if}
{/snippet}

<style>
  .startup-screen {
    display: block;
    max-width: 36rem;
    margin-inline: auto;
    padding: clamp(1.5rem, 10vh, 4rem) 1.5rem 1.5rem;
    overflow: auto;
    overflow-wrap: anywhere;
  }
  .startup-screen h1 {
    font-size: 1.25rem;
    margin-block-end: 0.375rem;
  }
  .startup-screen p {
    margin-block-end: 0.875rem;
  }
  .startup-screen hr {
    border: 0;
    border-block-start: 1px solid var(--divider);
    margin-block: 1.375rem;
  }
  .startup-screen button {
    max-inline-size: 100%;
    padding-inline: 0.875rem;
  }
  .startup-retry {
    background: var(--foreground);
    color: var(--canvas);
    border-color: transparent;
    font-weight: 600;
  }
  .startup-retry:hover:enabled {
    background: var(--secondary);
  }
  .startup-local {
    background: transparent;
    border-color: var(--muted);
  }
</style>
