<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type {
    BrowserBackupFiles,
    BrowserBackupState,
  } from '../platform/browser-backup-files';
  import type { WorkspaceController } from '../workspace/controller';
  import Icon from './Icon.svelte';

  let {
    backup,
    blocked,
    controller,
    onmodalchange,
  }: {
    backup: BrowserBackupFiles;
    blocked: boolean;
    controller: WorkspaceController;
    onmodalchange: (open: boolean) => void;
  } = $props();

  const headingId = $props.id();
  const previousDescription = headingId + '-previous';
  const interruptedDescription = headingId + '-interrupted';
  const olderDescription = headingId + '-oldest';
  const verifyDescription = headingId + '-verify';
  let picker: HTMLInputElement;
  let restoreButton: HTMLButtonElement;
  let heading = $state<HTMLHeadingElement>();
  let previousHeading = $state<HTMLHeadingElement>();
  let previousButton = $state<HTMLButtonElement>();
  let previousLink = $state<HTMLAnchorElement>();
  let interruptedButton = $state<HTMLButtonElement>();
  let interruptedLink = $state<HTMLAnchorElement>();
  let oldestLink = $state<HTMLAnchorElement>();
  let copyPicker = $state<HTMLInputElement>();
  let chooseCopy = $state<HTMLButtonElement>();
  let keepCopy = $state<HTMLButtonElement>();
  let replacementAlert = $state<HTMLElement>();
  let selected = $state<{ token: string; file: File }>();
  let choosing: string | undefined;
  let open = $state(false);
  let returnTo: HTMLButtonElement | undefined;
  let focusPrevious = false;
  let working = $state(false);
  let discovering = $state(true);
  let discoveryFailed = $state(false);
  let noticeError = $state('');
  let actionError = $state('');
  let actionStatus = $state('');
  let backupState = $state<BrowserBackupState>({
    download: null,
    hasPreviousNotes: false,
  });
  const checking = $derived(
    discovering || backupState.previousCheck === 'pending',
  );
  const checkFailed = $derived(
    discoveryFailed || backupState.previousCheck === 'failed',
  );
  let { download, hasPreviousNotes, oldest } = $derived(backupState);
  const separateRecovery = $derived(
    download?.kind === 'recovery'
      ? download
      : download?.kind === 'backup' && !backupState.exportInterrupted
        ? backupState.overflowRecovery
        : undefined,
  );
  const interruptedDownload = $derived(
    separateRecovery ? undefined : backupState.overflowRecovery,
  );
  const recoveryAvailable = $derived(
    checkFailed ||
      hasPreviousNotes ||
      !!oldest ||
      !!backupState.cleanupPending ||
      !!backupState.replacement ||
      !!backupState.retryInterruptedCheck ||
      !!backupState.exportInterrupted ||
      !!interruptedDownload,
  );

  $effect(() => {
    const files = backup;
    const unsubscribe = files.subscribe((next) => (backupState = next));
    const pending = new AbortController();
    void discover(files, pending.signal);
    return () => {
      pending.abort();
      unsubscribe();
    };
  });
  onMount(() => () => onmodalchange(false));

  async function discover(files: BrowserBackupFiles, signal?: AbortSignal) {
    discovering = true;
    discoveryFailed = false;
    try {
      if ('preparePreviousNotesDownload' in files)
        await files.preparePreviousNotesDownload();
      else await files.discoverPreviousNotes();
    } catch {
      if (!signal?.aborted && 'preparePreviousNotesDownload' in files)
        discoveryFailed = true;
    } finally {
      if (!signal?.aborted) discovering = false;
    }
  }

  // Reveal an exceptional replacement notice without taking keyboard focus.
  $effect(() => {
    replacementAlert?.scrollIntoView({ block: 'nearest' });
  });

  async function dismissReplacement(trigger: HTMLButtonElement) {
    const notice = backupState.replacement;
    if (!notice || blocked || working) return;
    noticeError = '';
    try {
      await notice.dismiss();
      await tick();
      if (
        document.activeElement === document.body ||
        document.activeElement === trigger
      )
        restoreButton.focus({ preventScroll: true });
    } catch {
      noticeError = 'Could not dismiss this message. Try again.';
    }
  }

  function mountRestore(node: HTMLDialogElement) {
    node.showModal();
    void tick().then(() => {
      if (open)
        (focusPrevious ? (previousHeading ?? heading) : heading)?.focus();
    });
    return { destroy: () => node.close() };
  }

  function restore(trigger: HTMLButtonElement, previous = false) {
    if (blocked || working || checking) return;
    if (!recoveryAvailable) {
      openPicker();
      return;
    }
    returnTo = trigger;
    focusPrevious = previous;
    actionError = '';
    actionStatus = '';
    open = true;
    onmodalchange(true);
  }

  async function closeRestore(restoreFocus = true) {
    const trigger = returnTo;
    returnTo = undefined;
    selected = undefined;
    choosing = undefined;
    open = false;
    if (restoreFocus) onmodalchange(false);
    await tick();
    if (restoreFocus && !open && document.activeElement === document.body)
      (trigger?.isConnected ? trigger : restoreButton)?.focus({
        preventScroll: true,
      });
  }

  function openPicker() {
    if (blocked || working) return;
    picker.value = '';
    picker.click();
  }

  async function preview(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || blocked || working) return;
    working = true;
    const files = backup;
    const trigger = open ? returnTo : restoreButton;
    // Keep the workspace guarded through the asynchronous save checkpoint,
    // until the controller owns the replacement preview or the attempt ends.
    onmodalchange(true);
    try {
      if (open) await closeRestore(false);
      await files.stageRestoreFile(file);
      await controller.previewRestore();
    } finally {
      files.discardRestoreFile();
      working = false;
      onmodalchange(false);
      await tick();
      if (!controller.state.preview && document.activeElement === document.body)
        (trigger?.isConnected ? trigger : restoreButton)?.focus({
          preventScroll: true,
        });
    }
  }

  async function exportBackup(previous = false) {
    if (blocked || working) return;
    const trigger = previousButton;
    const owned = previous && document.activeElement === trigger;
    working = true;
    actionError = '';
    actionStatus = '';
    try {
      if (previous && 'preparePreviousNotesDownload' in backup) {
        await discover(backup);
        return;
      }
      const name = previous ? 'Previous notes' : 'Backup';
      const saved = await controller.export(
        backup.writesDirectly
          ? `${name} exported`
          : `${name} ready to download`,
        previous ? 'previous' : 'backup',
      );
      if (previous) {
        if (!saved)
          actionError =
            controller.state.error ||
            'Could not export previous notes. Try again.';
        else if (backup.writesDirectly) actionStatus = controller.state.status;
      }
    } finally {
      await finishWork(owned, () => previousLink ?? trigger);
    }
  }

  async function checkRecovery(trigger: HTMLButtonElement) {
    if (blocked || working) return;
    const owned = document.activeElement === trigger;
    const retry = backupState.retryInterruptedCheck;
    working = true;
    try {
      if (checkFailed) await discover(backup);
      else await retry?.();
    } finally {
      await finishWork(
        owned,
        () => interruptedButton ?? previousButton ?? previousLink,
      );
    }
  }

  async function saveInterrupted(trigger: HTMLButtonElement) {
    const save = backupState.exportInterrupted;
    if (!save || blocked || working) return;
    const owned = document.activeElement === trigger;
    working = true;
    actionError = '';
    actionStatus = '';
    try {
      const result = await controller.exportInterruptedWork(save);
      if (result === false)
        actionError = 'Could not export interrupted work. Try again.';
      else if (result === null) actionStatus = 'Export cancelled.';
      else if (backup.writesDirectly)
        actionStatus = 'Interrupted work exported.';
      else actionStatus = 'Interrupted work ready to download.';
    } catch {
      actionError = 'Could not export interrupted work. Try again.';
    } finally {
      await finishWork(owned, () => interruptedLink ?? trigger);
    }
  }

  function openCopyPicker() {
    if (blocked || working || !oldest || !copyPicker) return;
    choosing = oldest.token;
    copyPicker.value = '';
    copyPicker.click();
  }

  async function pickCopy() {
    if (!copyPicker) return;
    const file = copyPicker.files?.[0];
    copyPicker.value = '';
    if (!file || !oldest || choosing !== oldest.token || blocked || working)
      return;
    const owned = document.activeElement === chooseCopy;
    actionError = '';
    selected = { file, token: oldest.token };
    await tick();
    if (owned && document.activeElement === document.body) keepCopy?.focus();
  }

  async function keepOldest() {
    if (blocked || working) return;
    selected = undefined;
    await tick();
    chooseCopy?.focus();
  }

  async function manageOldest(
    action: 'export' | 'remove',
    trigger: HTMLButtonElement,
  ) {
    if (blocked || working || !oldest) return;
    const copy = oldest;
    const file = selected?.token === copy.token ? selected.file : undefined;
    if (action === 'remove' && !file) return;
    const owned = document.activeElement === trigger;
    working = true;
    actionError = '';
    actionStatus = '';
    try {
      const completed =
        action === 'export'
          ? await controller.backupAction(
              backup.writesDirectly
                ? 'Oldest copy exported'
                : 'Oldest copy ready to download',
              copy.export,
            )
          : await controller.backupAction('Oldest copy removed', () =>
              copy.remove(file!),
            );
      if (!completed)
        actionError =
          controller.state.error ||
          'Could not update the oldest copy. Try again.';
      else actionStatus = controller.state.status;
      if (action === 'remove') selected = undefined;
    } finally {
      await finishWork(owned, () =>
        action === 'export'
          ? (oldestLink ?? trigger)
          : (chooseCopy ?? previousLink ?? previousButton),
      );
    }
  }

  async function finishWork(
    owned: boolean,
    focusTarget: () => HTMLElement | undefined,
  ) {
    working = false;
    await tick();
    if (open && owned && document.activeElement === document.body) {
      const target = focusTarget();
      (target?.isConnected ? target : heading)?.focus();
    }
  }
</script>

{#snippet restorePicker()}
  <input
    bind:this={picker}
    type="file"
    accept={backup.accept ?? '.json,application/json'}
    onchange={preview}
    hidden
  />
{/snippet}

<button
  type="button"
  onclick={() => exportBackup()}
  disabled={blocked && !working}
  aria-disabled={working || undefined}
>
  <Icon name="upload" /> Export backup
</button>
{#if download?.kind === 'backup'}
  <a
    href={download.url}
    download={download.filename}
    class="sidebar-download"
    inert={blocked || working}
  >
    <Icon name="download" /> Download backup
  </a>
{/if}
{#if separateRecovery}
  {#if download?.kind === 'backup'}<p class="backup-notice" role="status">
      Unfinished submissions are in a separate recovery file. Download both
      files.
    </p>{/if}
  <a
    href={separateRecovery.url}
    download={separateRecovery.filename}
    class="sidebar-download"
    inert={blocked || working}
  >
    <Icon name="download" /> Download recovery
  </a>
{/if}
<button
  bind:this={restoreButton}
  type="button"
  onclick={(event) => restore(event.currentTarget)}
  disabled={checking || (blocked && !working)}
  aria-disabled={working || undefined}
  aria-haspopup={recoveryAvailable ? 'dialog' : undefined}
>
  <Icon name="download" /> Restore backup
</button>
{#if !open}{@render restorePicker()}{/if}
{#if backupState.replacement}
  <div class="backup-notice replacement-notice" bind:this={replacementAlert}>
    <p role="alert">
      {backupState.replacement.conflict
        ? 'Another device synced first. Your restored copy is in Previous notes.'
        : 'A backup restored on another device replaced these notes. Your local copy is in Previous notes.'}
    </p>
    <button
      type="button"
      aria-haspopup="dialog"
      onclick={(event) => restore(event.currentTarget, true)}
      disabled={blocked || working || checking}>Previous notes</button
    >
    <button
      type="button"
      onclick={(event) => dismissReplacement(event.currentTarget)}
      disabled={blocked || working}>Dismiss replacement notice</button
    >
    {#if noticeError}<p role="alert">{noticeError}</p>{/if}
  </div>
{/if}
{#if open}
  <dialog
    class="auth-dialog account-dialog"
    aria-labelledby={headingId}
    use:mountRestore
    oncancel={(event) => {
      event.preventDefault();
      if (!working) void closeRestore();
    }}
  >
    <header>
      <h2 id={headingId} tabindex="-1" bind:this={heading}>Restore backup</h2>
    </header>
    <div class="account-body">
      <button
        class="primary"
        type="button"
        onclick={openPicker}
        disabled={blocked && !working}
        aria-disabled={working || undefined}>Choose backup file</button
      >
      {@render restorePicker()}
      {#if hasPreviousNotes || oldest || backupState.cleanupPending}
        <section class="copy-options" aria-labelledby={headingId + '-copies'}>
          <h3
            id={headingId + '-copies'}
            tabindex="-1"
            bind:this={previousHeading}
          >
            Previous notes
          </h3>
          {#if hasPreviousNotes}
            <p id={previousDescription}>
              {'preparePreviousNotesDownload' in backup
                ? 'This copy was saved before the latest confirmed restore attempt.'
                : 'This copy contains the notes on this device before the latest replacement.'}
            </p>
            {#if download?.kind === 'previous'}
              <a
                href={download.url}
                download={download.filename}
                inert={blocked || working}
                bind:this={previousLink}
                aria-describedby={previousDescription}
                >Download previous notes</a
              >
            {:else}
              <button
                bind:this={previousButton}
                type="button"
                onclick={() => exportBackup(true)}
                disabled={blocked && !working}
                aria-disabled={working || undefined}
                aria-describedby={previousDescription}
              >
                {backup.writesDirectly
                  ? 'Export previous notes'
                  : 'Prepare previous notes'}
              </button>
            {/if}
          {/if}
          {#if backupState.cleanupPending}
            <p role="status">
              Cleanup of the verified copy is pending.
              {backup.writesDirectly
                ? 'If it stops, quit and relaunch Scratchtree to resume.'
                : 'If it stops, reload this tab to resume.'}
              Your latest previous copy is still available.
            </p>
          {:else if oldest}
            <p id={olderDescription}>
              Oldest copy from {new Date(oldest.retiredAt).toLocaleString()}
              ({oldest.items}
              {oldest.items === 1 ? 'note' : 'notes'}). Save it, then choose the
              saved file to free space. Your current notes and the latest
              previous copy will stay here.
            </p>
            {#if download?.kind === 'oldest'}
              <a
                href={download.url}
                download={download.filename}
                inert={blocked || working}
                bind:this={oldestLink}
                aria-describedby={olderDescription}>Download oldest copy</a
              >
            {:else}
              <button
                type="button"
                onclick={(event) => manageOldest('export', event.currentTarget)}
                disabled={blocked && !working}
                aria-disabled={working || undefined}
                aria-describedby={olderDescription}
              >
                {backup.writesDirectly
                  ? 'Export oldest copy'
                  : 'Prepare oldest copy'}
              </button>
            {/if}
            {#if selected?.token === oldest.token}
              <p id={verifyDescription}>
                Scratchtree will verify {selected.file.name} before permanently removing
                the oldest copy from this device.
              </p>
              <div class="copy-actions">
                <button
                  bind:this={keepCopy}
                  type="button"
                  disabled={blocked && !working}
                  aria-disabled={working || undefined}
                  onclick={keepOldest}>Keep oldest copy</button
                >
                <button
                  type="button"
                  aria-describedby={verifyDescription}
                  disabled={blocked && !working}
                  aria-disabled={working || undefined}
                  onclick={(event) =>
                    manageOldest('remove', event.currentTarget)}
                  >Verify and remove oldest copy</button
                >
              </div>
            {:else}
              <button
                bind:this={chooseCopy}
                type="button"
                onclick={openCopyPicker}
                disabled={blocked && !working}
                aria-disabled={working || undefined}
                aria-describedby={olderDescription}>Choose saved copy</button
              >
            {/if}
            <input
              type="file"
              accept=".jsonl,application/x-ndjson"
              hidden
              bind:this={copyPicker}
              onchange={pickCopy}
            />
          {/if}
        </section>
      {/if}
      {#if checkFailed || backupState.retryInterruptedCheck}
        <p role="alert">
          {checkFailed
            ? 'Could not check for previous copies.'
            : 'Could not check for interrupted work.'}
        </p>
        <button
          type="button"
          disabled={blocked && !working}
          aria-disabled={working || undefined}
          onclick={(event) => checkRecovery(event.currentTarget)}
          >Check again</button
        >
      {/if}
      {#if backupState.exportInterrupted || interruptedDownload}
        <section class="copy-options" aria-labelledby={headingId + '-archive'}>
          <h3 id={headingId + '-archive'}>Interrupted work</h3>
          <p id={interruptedDescription}>
            Some interrupted changes are stored separately on this device. Save
            this private file alongside your backup. It cannot be restored as a
            backup.
          </p>
          {#if backupState.exportInterrupted}
            <button
              bind:this={interruptedButton}
              type="button"
              onclick={(event) => saveInterrupted(event.currentTarget)}
              disabled={blocked && !working}
              aria-disabled={working || undefined}
              aria-describedby={interruptedDescription}
              >Export interrupted work</button
            >
          {/if}
          {#if interruptedDownload}
            <a
              bind:this={interruptedLink}
              href={interruptedDownload.url}
              download={interruptedDownload.filename}
              inert={blocked || working}>Download recovery</a
            >
          {/if}
        </section>
      {/if}
      <p role="status" class:sr-only={!actionStatus}>{actionStatus}</p>
      {#if actionError}<p role="alert">{actionError}</p>{/if}
    </div>
    <div class="auth-actions">
      <button
        type="button"
        aria-disabled={working || undefined}
        onclick={() => {
          if (!working) void closeRestore();
        }}>Close</button
      >
    </div>
  </dialog>
{/if}

<style>
  .sidebar-download {
    display: flex;
    align-items: center;
    min-height: 2rem;
    padding-left: calc(24px + 2px);
    gap: 0.3rem;
    color: var(--secondary);
    font-size: 0.8rem;
  }

  .sidebar-download:hover {
    color: var(--sidebar-hover-text);
  }

  .backup-notice {
    margin: 0 0 0.25rem calc(24px + 2px);
    color: var(--secondary);
    font-size: 0.8rem;
  }

  .replacement-notice {
    display: grid;
    justify-items: start;
    gap: 0.25rem;
  }

  .replacement-notice p {
    margin: 0;
  }

  .replacement-notice button {
    text-decoration: underline;
  }

  .copy-options {
    display: grid;
    justify-items: start;
    gap: 0.55rem;
    border-top: 1px solid var(--line);
    padding-top: 0.85rem;
    line-height: 1.4;
  }

  .copy-actions {
    display: flex;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .copy-options a {
    display: inline-flex;
    align-items: center;
    min-height: 2.35rem;
    color: var(--action);
  }
</style>
