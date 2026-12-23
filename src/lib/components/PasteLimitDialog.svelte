<script lang="ts">
  import { onMount } from 'svelte';
  import { saveMarkdown } from '../platform/actions';

  let { text, onclose }: { text: string; onclose: () => void } = $props();
  let dialog: HTMLDialogElement;
  let saving = $state(false);
  let failed = $state(false);

  onMount(() => {
    dialog.showModal();
    return () => dialog.close();
  });

  async function save() {
    if (saving) return;
    saving = true;
    failed = false;
    try {
      if (await saveMarkdown(text)) onclose();
    } catch {
      failed = true;
    } finally {
      saving = false;
    }
  }
</script>

<dialog
  bind:this={dialog}
  class="auth-dialog paste-limit framed"
  aria-labelledby="paste-limit-title"
  aria-describedby="paste-limit-description"
  oncancel={(event) => {
    event.preventDefault();
    if (!saving) onclose();
  }}
>
  <h2 id="paste-limit-title">Paste exceeds the note limit</h2>
  <div class="dialog-body">
    <p id="paste-limit-description">
      This paste would put the note over 1 MiB. Your note is unchanged. You can
      save the pasted text separately as a Markdown file.
    </p>
    {#if failed}
      <p role="alert">Couldn’t save the file. Try again or cancel.</p>
    {/if}
  </div>
  <div class="auth-actions">
    <button disabled={saving} onclick={onclose}>Cancel</button>
    <button disabled={saving} onclick={save}>Save as Markdown…</button>
  </div>
</dialog>

<style>
  .paste-limit {
    overflow: auto;
  }
  h2 {
    font-size: 1.15rem;
  }
  p {
    margin: 0.75rem 0;
    line-height: 1.5;
  }
  .auth-actions {
    flex-wrap: wrap;
    margin-top: 1.25rem;
  }
  button {
    padding: 0.45rem 0.75rem;
  }
  button:last-child {
    border-color: var(--focus);
  }
</style>
