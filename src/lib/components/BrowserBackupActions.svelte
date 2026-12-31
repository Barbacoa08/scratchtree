<script lang="ts">
  import { tick } from 'svelte';
  import type {
    BrowserBackupFiles,
    BrowserBackupState,
  } from '../platform/browser-backup-files';
  import type { BackupExport } from '../platform/workspace';
  import type { WorkspaceController } from '../workspace/controller';
  import Icon from './Icon.svelte';

  let {
    backup,
    blocked,
    controller,
  }: {
    backup: BrowserBackupFiles;
    blocked: boolean;
    controller: WorkspaceController;
  } = $props();

  const previousDescription = $props.id();
  const portableDescription = previousDescription + '-v8';
  const formats = $derived<('backup' | 'v8')[]>(
    backup.beginV8Export ? ['backup', 'v8'] : ['backup'],
  );
  let picker: HTMLInputElement;
  let previousButton = $state<HTMLButtonElement>();
  let interruptedStatus = $state('');
  let interruptedButton = $state<HTMLButtonElement>();
  let restoreButton = $state<HTMLButtonElement>();
  let interruptedLink = $state<HTMLAnchorElement>();
  const interruptedDescription = previousDescription + '-interrupted';
  let oldestLink = $state<HTMLAnchorElement>();
  let copyPicker = $state<HTMLInputElement>();
  let chooseCopy = $state<HTMLButtonElement>();
  let keepCopy = $state<HTMLButtonElement>();
  const olderDescription = previousDescription + '-oldest';
  const verifyDescription = previousDescription + '-verify';
  let selected = $state<{ token: string; file: File }>();
  let choosing: string | undefined;
  let previousLink = $state<HTMLAnchorElement>();
  let backupState = $state<BrowserBackupState>({
    download: null,
    hasPreviousNotes: false,
  });
  let { download, hasPreviousNotes, oldest } = $derived(backupState);
  const recoveryDownload = $derived(
    download?.kind === 'recovery' ? download : backupState.overflowRecovery,
  );
  let working = $state(false);
  let downloadError = $state('');

  $effect(() => {
    const unsubscribe = backup.subscribe((next) => (backupState = next));
    void preparePrevious(backup);
    return unsubscribe;
  });

  async function preparePrevious(
    files: BrowserBackupFiles,
    trigger?: HTMLButtonElement,
  ) {
    if (trigger && (blocked || working)) return;
    const ownedFocus = document.activeElement === trigger;
    downloadError = '';
    try {
      if ('preparePreviousNotesDownload' in files) {
        await files.preparePreviousNotesDownload();
      } else if (!trigger) {
        await files.discoverPreviousNotes();
      } else {
        const ok = await exportBackup('previous');
        if (!ok && !hasPreviousNotes)
          downloadError = 'Could not prepare the previous notes for download.';
      }
      await tick();
      if (ownedFocus && document.activeElement === document.body)
        previousLink?.focus();
    } catch {
      downloadError = 'Could not prepare the previous notes for download.';
    }
  }

  // A long tree can push the backup actions below the visible sidebar.
  // Reveal the notice once per replacement without taking keyboard focus.
  let replacementAlert = $state<HTMLElement>();
  $effect(() => {
    replacementAlert?.scrollIntoView({ block: 'nearest' });
  });

  async function dismissReplacement(event: MouseEvent) {
    const notice = backupState.replacement;
    if (!notice || blocked || working) return;
    const trigger = event.currentTarget;
    try {
      await notice.dismiss();
      await tick();
      if (
        document.activeElement === document.body ||
        document.activeElement === trigger
      )
        (previousLink ?? previousButton)?.focus();
    } catch {
      downloadError = 'Could not dismiss this message. Try again.';
    }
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
    try {
      await files.stageRestoreFile(file);
      await controller.previewRestore();
    } finally {
      files.discardRestoreFile();
      working = false;
    }
  }

  async function exportBackup(kind: BackupExport) {
    if (blocked || working) return false;
    working = true;
    try {
      if (kind === 'v8') backup.beginV8Export?.();
      const name = {
        backup: 'Backup',
        previous: 'Previous notes',
        v8: 'V8 backup',
      }[kind];
      return await controller.export(
        backup.writesDirectly
          ? `${name} exported`
          : `${name} ready to download`,
        kind,
      );
    } finally {
      working = false;
    }
  }
  async function checkInterrupted(trigger: HTMLButtonElement) {
    const retry = backupState.retryInterruptedCheck;
    if (!retry || blocked || working) return;
    const owned = document.activeElement === trigger;
    working = true;
    try {
      await retry();
    } finally {
      working = false;
      await tick();
      if (owned && document.activeElement === document.body)
        (trigger.isConnected
          ? trigger
          : (interruptedButton ?? restoreButton)
        )?.focus();
    }
  }

  async function saveInterrupted(trigger: HTMLButtonElement) {
    const save = backupState.exportInterrupted;
    if (!save || blocked || working) return;
    const owned = document.activeElement === trigger;
    working = true;
    try {
      interruptedStatus = '';
      const result = await controller.exportInterruptedWork(save);
      if (result === false)
        interruptedStatus = 'Could not export interrupted work. Try again.';
      else if (result === null) interruptedStatus = 'Export cancelled.';
      else if (backup.writesDirectly)
        interruptedStatus = 'Interrupted work exported.';
      else interruptedStatus = 'Interrupted work ready to download.';
    } catch {
      interruptedStatus = 'Could not export interrupted work. Try again.';
    } finally {
      working = false;
      await tick();
      if (owned && document.activeElement === document.body)
        (interruptedLink ?? trigger).focus();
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
    selected = { file, token: oldest.token };
    const focused = document.activeElement === chooseCopy;
    await tick();
    if (focused && document.activeElement === document.body) keepCopy?.focus();
  }

  async function manageOldest(
    action: 'export' | 'remove',
    trigger: HTMLButtonElement,
  ) {
    if (blocked || working || !oldest) return;
    const copy = oldest;
    const file = selected?.token === copy.token ? selected.file : undefined;
    const owned = document.activeElement === trigger;
    working = true;
    try {
      if (action === 'export') {
        await controller.backupAction(
          backup.writesDirectly
            ? 'Oldest copy exported'
            : 'Oldest copy ready to download',
          copy.export,
        );
      } else if (file) {
        await controller.backupAction('Oldest copy removed', () =>
          copy.remove(file),
        );
        selected = undefined;
      }
    } finally {
      working = false;
      await tick();
      if (owned && document.activeElement === document.body) {
        const target =
          action === 'export'
            ? oldestLink
            : (chooseCopy ?? previousLink ?? previousButton);
        target?.focus();
      }
    }
  }
</script>

{#each formats as kind (kind)}
  <button
    onclick={() => exportBackup(kind)}
    disabled={blocked && !working}
    aria-disabled={working || undefined}
    aria-describedby={kind === 'v8' ? portableDescription : undefined}
  >
    <Icon name="upload" />
    {kind === 'v8' ? 'Export V8 backup' : 'Export backup'}
  </button>
  {#if kind === 'v8'}
    <p class="previous-description" id={portableDescription}>
      For the standard Scratchtree editor. Up to 10 MiB.
    </p>
  {/if}
  {#if download?.kind === kind}
    <p class="previous-description" aria-hidden="true">
      {kind === 'v8' ? 'V8 backup' : 'Backup'} ready to download
    </p>
    <a
      href={download.url}
      download={download.filename}
      class="backup-download"
      inert={blocked}
    >
      <Icon name="download" />
      {kind === 'v8' ? 'Download V8 backup' : 'Download backup'}
    </a>
  {/if}
{/each}
{#if backupState.retryInterruptedCheck}
  <p role="alert" class="previous-description">
    Could not check for interrupted work.
  </p>
  <button
    disabled={blocked}
    aria-disabled={working || undefined}
    onclick={(event) => checkInterrupted(event.currentTarget)}
    >Check again</button
  >
{/if}
{#if backupState.exportInterrupted}
  <button
    bind:this={interruptedButton}
    onclick={(event) => saveInterrupted(event.currentTarget)}
    disabled={blocked && !working}
    aria-disabled={working || undefined}
    aria-describedby={interruptedDescription}
  >
    <Icon name="upload" /> Export interrupted work
  </button>
  <p id={interruptedDescription} class="previous-description">
    Some interrupted changes are stored separately on this device. Save this
    private file alongside your backup. It cannot be restored as a backup.
  </p>
  <span
    role="status"
    class:sr-only={!interruptedStatus}
    class="previous-description">{interruptedStatus}</span
  >
{/if}
{#if recoveryDownload}
  {#if backupState.overflowRecovery && !backupState.exportInterrupted}
    <p class="previous-description" role="status">
      Unfinished submissions are in a separate recovery file. Download both
      files.
    </p>
  {/if}
  <a
    bind:this={interruptedLink}
    href={recoveryDownload.url}
    download={recoveryDownload.filename}
    class="backup-download"
    inert={blocked}
  >
    <Icon name="download" /> Download recovery
  </a>
{/if}
<button
  bind:this={restoreButton}
  onclick={openPicker}
  disabled={blocked && !working}
  aria-disabled={working || undefined}
>
  <Icon name="download" /> Restore backup
</button>
<input
  bind:this={picker}
  type="file"
  accept={backup.accept ?? '.json,application/json'}
  onchange={preview}
  hidden
/>
{#if backupState.replacement}
  <p bind:this={replacementAlert} role="alert" class="previous-description">
    {backupState.replacement.conflict
      ? 'Another device synced first. Your restored copy is in Previous notes.'
      : 'A backup restored on another device replaced these notes. Your local copy is in Previous notes.'}
  </p>
  <button onclick={dismissReplacement} disabled={blocked || working}
    >Dismiss replacement notice</button
  >
{/if}
{#if download?.kind === 'previous'}
  <a
    href={download.url}
    download={download.filename}
    class="backup-download"
    inert={blocked}
    bind:this={previousLink}
    aria-describedby={previousDescription}
  >
    <Icon name="download" /> Download previous notes
  </a>
{:else if hasPreviousNotes || downloadError}
  <button
    bind:this={previousButton}
    onclick={(event) => preparePrevious(backup, event.currentTarget)}
    disabled={blocked && !working}
    aria-disabled={working || undefined}
    aria-describedby={hasPreviousNotes ? previousDescription : undefined}
  >
    <Icon name="download" />
    {backup.writesDirectly ? 'Export previous notes' : 'Prepare previous notes'}
  </button>
{/if}
{#if hasPreviousNotes}
  <p id={previousDescription} class="previous-description">
    {backup.beginV8Export
      ? 'This copy contains the notes on this device before the latest replacement.'
      : 'This copy contains the notes saved before the latest confirmed restore attempt.'}
  </p>
{/if}
{#if backupState.cleanupPending}
  <p class="previous-description" role="status">
    Cleanup of the verified copy is pending.
    {backup.writesDirectly
      ? 'If it stops, quit and relaunch Scratchtree to resume.'
      : 'If it stops, reload this tab to resume.'}
    Your latest previous copy is still available.
  </p>
{:else if oldest}
  <p class="previous-description" id={olderDescription}>
    Oldest copy from {new Date(oldest.retiredAt).toLocaleString()} ({oldest.items}
    {oldest.items === 1 ? 'note' : 'notes'}). Save it, then choose the saved
    file to free space. Your current notes and the latest previous copy will
    stay here.
  </p>
  {#if download?.kind === 'oldest'}
    <a
      href={download.url}
      download={download.filename}
      class="backup-download"
      inert={blocked}
      bind:this={oldestLink}
      aria-describedby={olderDescription}
    >
      <Icon name="download" /> Download oldest copy
    </a>
  {:else}
    <button
      onclick={(event) => manageOldest('export', event.currentTarget)}
      disabled={blocked && !working}
      aria-disabled={working || undefined}
      aria-describedby={olderDescription}
    >
      <Icon name="download" />{backup.writesDirectly
        ? 'Export oldest copy'
        : 'Prepare oldest copy'}
    </button>
  {/if}
  {#if selected?.token === oldest.token}
    <p class="previous-description" id={verifyDescription}>
      Scratchtree will verify {selected.file.name} before permanently removing the
      oldest copy from this device.
    </p>
    <button
      bind:this={keepCopy}
      disabled={blocked && !working}
      aria-disabled={working || undefined}
      onclick={async () => {
        if (blocked || working) return;
        selected = undefined;
        await tick();
        chooseCopy?.focus();
      }}>Keep oldest copy</button
    >
    <button
      aria-describedby={verifyDescription}
      disabled={blocked && !working}
      aria-disabled={working || undefined}
      onclick={(event) => manageOldest('remove', event.currentTarget)}
      >Verify and remove oldest copy</button
    >
  {:else}
    <button
      bind:this={chooseCopy}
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
{#if downloadError}
  <p role="alert" class="previous-description">{downloadError}</p>
{/if}

<style>
  .backup-download {
    display: flex;
    align-items: center;
    min-height: 2rem;
    padding-left: calc(24px + 2px);
    gap: 0.3rem;
    color: var(--secondary);
    font-size: 0.8rem;
  }

  .backup-download:hover {
    color: var(--sidebar-hover-text);
  }

  .previous-description {
    margin: 0 0 0.25rem calc(24px + 2px);
    color: var(--secondary);
    font-size: 0.75rem;
  }
</style>
