<script lang="ts">
  import { tick } from 'svelte';
  import { diagnostics } from '../diagnostics/runtime';
  import {
    attachment,
    sessionLabel,
    type Troubleshooting,
  } from '../diagnostics/model';
  import {
    configured,
    envelope,
    postEnvelope,
    platform,
  } from '../diagnostics/sentry';
  let {
    sessions,
    replyAddress,
    busy = $bindable(),
  }: {
    sessions: Troubleshooting[];
    replyAddress: () => string | undefined;
    busy: boolean;
  } = $props();
  let message = $state(''),
    reply = $state(false),
    email = $state(''),
    include = $state(false);
  let selected = $state.raw<Troubleshooting>(),
    status = $state(''),
    textarea: HTMLTextAreaElement;
  let addressAtSelection: string | undefined;
  let retry = $state.raw<{ payload: string; body: string }>();
  const available = $derived(!!selected && sessions.includes(selected));
  function edit() {
    retry = undefined;
    status = '';
  }
  function toggleReply(checked: boolean) {
    reply = checked;
    addressAtSelection = checked ? replyAddress() : undefined;
    email = addressAtSelection ?? '';
  }
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !configured || !message.trim() || (reply && !email.trim()))
      return;
    if (reply && addressAtSelection !== replyAddress()) {
      toggleReply(false);
      edit();
      status =
        'Your sign-in changed. Review your reply preference before sending.';
      return;
    }
    const d = diagnostics();
    d.prune();
    const entry = selected;
    if (include && (!entry || !d.sessions.includes(entry) || !available)) {
      selected = undefined;
      edit();
      status = 'Choose an available session or turn off the attachment.';
      return;
    }
    const report = {
      kind: 'support' as const,
      message: message.trim(),
      email: reply ? email.trim() : undefined,
      attachments:
        include && entry
          ? [attachment('troubleshooting.json', entry.events)]
          : [],
    };
    busy = true;
    let ok = false;
    try {
      const payload = JSON.stringify(report);
      if (retry?.payload !== payload)
        retry = { payload, body: envelope(report, platform()) };
      ok = await postEnvelope(
        'support',
        retry.body,
        new AbortController().signal,
      );
    } catch {
      /* Retry only on explicit submission. */
    } finally {
      busy = false;
    }
    if (ok) {
      message = '';
      toggleReply(false);
      selected = undefined;
      include = false;
      retry = undefined;
      status = 'Report sent. Thank you.';
      await tick();
      if (textarea?.isConnected) textarea.focus();
    } else
      status =
        'Delivery could not be confirmed. A retry could send a duplicate. Check your connection before trying again.';
  }
</script>

<form autocomplete="off" onsubmit={submit} oninput={edit}>
  <h3 tabindex="-1">Contact support</h3>
  {#if !configured}<p>
      In-app support is unavailable in this build. You can write to
      support@barbajoe.tech.
    </p>{/if}
  <fieldset disabled={busy}>
    <label
      >What happened?
      <textarea
        rows="3"
        required
        maxlength="4000"
        bind:this={textarea}
        bind:value={message}
        placeholder="Describe what you expected and what happened instead."
      ></textarea></label
    >
    <small>Leave out note contents and sensitive information.</small>
    <label
      ><input
        type="checkbox"
        disabled={!sessions.length && !include}
        checked={include}
        onchange={(e) => {
          include = e.currentTarget.checked;
          selected = undefined;
        }}
      /> Include a troubleshooting session</label
    >
    <fieldset
      class="sessions"
      aria-label="Troubleshooting sessions"
      disabled={!include}
    >
      <div>
        {#each sessions as entry (entry)}
          <label
            ><input
              type="checkbox"
              checked={selected === entry}
              onchange={(e) =>
                (selected = e.currentTarget.checked ? entry : undefined)}
            />{sessionLabel(entry)}</label
          >
        {:else}<p>No completed sessions yet.</p>{/each}
      </div>
    </fieldset>
    <label
      ><input
        type="checkbox"
        checked={reply}
        onchange={(e) => toggleReply(e.currentTarget.checked)}
      /> I'd like a reply</label
    >
    {#if reply}<label
        >Reply address<input
          type="email"
          maxlength="254"
          required
          bind:value={email}
        /></label
      ><small>Used only for this request.</small>{/if}
    <details>
      <summary>How your report is handled</summary>
      <p>
        Support receives your message, any selected session, and your reply
        address if provided. Session events include actions, timing, and errors.
        They exclude note text, identifiers, and keystrokes. This request leaves
        automatic sharing unchanged.
      </p>
      <p id="support-retention">
        Scratchtree processes reports in the US and normally keeps reports and
        attachments for 30 days. Your connection reveals your IP address.
        Backups and correspondence may last longer.
      </p>
    </details>
    <div class="send">
      <small aria-live="polite"
        >{include
          ? available
            ? '1 attachment'
            : 'Select a session'
          : 'No attachments'}</small
      >
      <button
        class="primary"
        aria-describedby="support-retention"
        disabled={!configured ||
          busy ||
          !message.trim() ||
          (include && !available) ||
          (reply && !email.trim())}
        >{busy
          ? 'Sending…'
          : retry
            ? 'Retry'
            : include
              ? 'Send with session'
              : 'Send message'}</button
      >
    </div>
  </fieldset>
  <p role="status">{status}</p>
</form>

<style>
  form {
    overflow-wrap: anywhere;
  }
  form fieldset {
    min-width: 0;
    margin: 0;
    border: none;
    padding: 0;
  }
  form label {
    display: block;
    font-size: 0.88rem;
    letter-spacing: normal;
    text-transform: none;
    margin: 0.85rem 0 0.25rem;
    color: var(--foreground);
  }
  form textarea,
  form input[type='email'] {
    display: block;
    width: 100%;
    border-radius: 0.35rem;
    background: var(--canvas);
    border: 1px solid var(--border);
    font: inherit;
    margin-top: 0.35rem;
    padding: 0.5rem;
    resize: vertical;
    color: var(--foreground);
  }
  form input[type='checkbox'] {
    width: 1rem;
    height: 1rem;
    vertical-align: middle;
    margin: 0 0.4rem 0 0;
    accent-color: var(--focus);
    flex: none;
  }
  form .sessions {
    background: var(--canvas);
    border: 1px solid var(--border);
    border-radius: 0.35rem;
    overflow: hidden;
  }
  .sessions div {
    height: 9rem;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-gutter: stable;
  }
  .sessions:disabled {
    background: var(--control);
  }
  .sessions:disabled div {
    overflow: hidden;
  }
  .sessions:disabled label {
    color: var(--secondary);
    cursor: default;
  }
  .sessions label {
    display: flex;
    align-items: center;
    min-height: 2.5rem;
    margin: 0;
    padding: 0.5rem 0.6rem;
    font-size: 0.83rem;
    border-bottom: 1px solid var(--divider);
    cursor: pointer;
  }
  .sessions:enabled label:hover,
  .sessions label:has(:checked) {
    background: var(--control-hover);
  }
  .sessions p {
    padding: 0.5rem;
  }
  details,
  .send {
    margin-top: 0.8rem;
    border-top: 1px solid var(--divider);
    padding-top: 0.7rem;
  }
  .send {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.4rem;
  }
  form .send button {
    min-width: min(100%, 10.5rem);
  }
</style>
