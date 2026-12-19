<script lang="ts">
  import { incident } from '../lib/diagnostics/runtime';
  import { invoke, isTauri } from '@tauri-apps/api/core';
  import { isLinuxDesktop } from '../lib/platform/desktop-platform';
  import { onMount, tick, type Snippet } from 'svelte';
  import { writable } from 'svelte/store';
  import { getAppearance } from '../lib/platform/appearance-context';
  import Workspace from '#lib/components/Workspace.svelte';
  import DesktopUpdate from '../lib/components/DesktopUpdate.svelte';
  import type { DesktopUpdateAccess } from '../lib/platform/desktop-update-policy';
  import type { CloseAdapter } from '../lib/platform/lifecycle';
  import type { Repository } from '../lib/platform/workspace';
  import type { AuthPort, SyncPort } from '../lib/sync/service-types';
  import type { StagingBillingPort } from '../lib/sync/staging-account';
  import type { PersistentSession } from '../lib/sync/session';
  import type { WorkspaceController } from '../lib/workspace/controller';
  import { cloudConfiguration } from '../lib/sync/configuration';
  import { stagingSyncConfiguration } from '../lib/sync/staging-configuration';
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
  let workspaceSettled = $state(false);
  let openingVisible = $derived(
    showOpening && phase !== 'failed' && !workspaceSettled,
  );
  let openingController: AbortController | undefined;
  let session: PersistentSession | undefined;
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

  async function open(useLocalRecovery = false) {
    if (phase === 'opening' || phase === 'ready') return;
    const controller = new AbortController();
    openingController = controller;
    const initiatingButton = useLocalRecovery
      ? localRecoveryButton
      : retryButton;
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
        const candidate = await PersistentSession.open({
          ...(stagingSyncConfiguration ?? cloudConfiguration),
          useLocalRecovery,
          files: nativeBackupFiles,
          signal: controller.signal,
          beforeOpenCloudCache: mac
            ? async () => {
                controller.signal.throwIfAborted();
                showOpening = true;
                explainKeychain = true;
                await tick();
                await revealStartup();
                controller.signal.throwIfAborted();
              }
            : undefined,
        });
        if (controller.signal.aborted) {
          candidate.close();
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
      phase = 'ready';
    } catch {
      clearTimeout(noticeTimer);
      if (!controller.signal.aborted) {
        incident(useLocalRecovery ? 'recovery' : 'open');
        phase = 'failed';
      }
    } finally {
      if (restoreFocus) {
        await tick();
        if (
          !newerFocus &&
          !controller.signal.aborted &&
          openingController === controller &&
          phase === 'failed'
        )
          (useLocalRecovery ? localRecoveryButton : retryButton)?.focus();
        document.removeEventListener('focusin', observeFocus);
      }
    }
  }
  onMount(() => {
    if (mac)
      desktopUpdates = macDesktopUpdates(
        updateAccess.subscribe,
        async (account) => {
          await session?.refreshDesktopUpdateAccess(account);
        },
      );
    else if (isTauri() && !stagingSyncConfiguration)
      desktopUpdates = { ...desktopUpdatePort, checkOnMount: true };
    void open();
    return () => {
      clearTimeout(noticeTimer);
      openingController?.abort();
      stopUpdateAccess?.();
      session?.close();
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
        </section>
      {/if}
      {#if phase === 'failed'}
        <div role="alert">
          <h1 id="startup-title">Couldn’t open your notes</h1>
          <p>Scratchtree kept your existing library in place.</p>
        </div>
        <button
          type="button"
          class="startup-retry"
          bind:this={retryButton}
          onclick={() => void open()}>Try again</button
        >
        <hr />
        <p>
          You can open a separate set of local notes. Scratchtree will remember
          this choice for future launches, and your existing library will stay
          in place.
        </p>
        <button
          type="button"
          class="startup-local"
          bind:this={localRecoveryButton}
          onclick={() => void open(true)}>Use separate local notes</button
        >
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
