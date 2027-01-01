<script lang="ts">
  import { reportRetention } from '../diagnostics/retention';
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
    email = $state('');
  let selected = $state.raw<Troubleshooting[]>([]),
    status = $state(''),
    textarea: HTMLTextAreaElement;
  let addressAtSelection: string | undefined;
  let retry = $state.raw<{ payload: string; body: string }>();
  function toggleSession(entry: Troubleshooting, checked: boolean) {
    selected = checked
      ? [...selected, entry]
      : selected.filter((s) => s !== entry);
  }
  // Never silently downgrade a request when history expires or is cleared.
  function validateSelection(available: Troubleshooting[]) {
    const retained = selected.filter((s) => available.includes(s));
    if (retained.length === selected.length) return true;
    selected = retained;
    edit();
    status =
      'A selected session is no longer available. Review your selection before sending.';
    return false;
  }
  $effect(() => {
    if (!busy) validateSelection(sessions);
  });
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
    if (!validateSelection(d.sessions)) return;
    const report = {
      kind: 'support' as const,
      message: message.trim(),
      email: reply ? email.trim() : undefined,
      attachments: selected.map((entry, index) =>
        attachment(
          selected.length === 1
            ? 'troubleshooting.json'
            : `troubleshooting-${index + 1}.json`,
          entry.events,
        ),
      ),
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
      selected = [];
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
    <div class="session-heading">
      <span id="support-sessions">Include a troubleshooting session</span>
      <span role="status" aria-atomic="true">{selected.length} selected</span>
    </div>
    <fieldset class="sessions" aria-labelledby="support-sessions">
      <div>
        {#each sessions as entry (entry)}
          <label
            ><input
              type="checkbox"
              checked={selected.includes(entry)}
              onchange={(e) => toggleSession(entry, e.currentTarget.checked)}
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
        Support receives your message, any selected sessions, and your reply
        address if provided. Session events include actions, timing, and errors.
        They exclude note text, identifiers, and keystrokes. This request leaves
        automatic sharing unchanged.
      </p>
      <p id="support-retention">
        Scratchtree processes reports in the US and keeps messages and
        attachments for {reportRetention}. Your connection reveals your IP
        address. Backups and correspondence may last longer.
      </p>
    </details>
  </fieldset>
  <div class="send">
    <button
      class="primary"
      aria-describedby="support-retention"
      disabled={!configured ||
        busy ||
        !message.trim() ||
        (reply && !email.trim())}
      >{busy
        ? 'Sending…'
        : retry
          ? 'Retry'
          : selected.length === 0
            ? 'Send message'
            : selected.length === 1
              ? 'Send with session'
              : 'Send with sessions'}</button
    >
  </div>
  <p role="status">{status}</p>
</form>

<style>
  form {
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow-wrap: anywhere;
  }
  form fieldset {
    min-width: 0;
    margin: 0;
    border: none;
    padding: 0;
  }
  form > fieldset {
    min-height: 4rem;
    overflow: auto;
    padding: 0.25rem;
  }
  /* Keep the live region exposed before its first announcement. */
  form > p[role='status']:empty {
    margin: 0;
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
  }
  .session-heading {
    margin: 0.85rem 0 0.25rem;
    display: flex;
    align-items: baseline;
    gap: 0.6rem;
    justify-content: space-between;
    color: var(--foreground);
    font-size: 0.88rem;
  }
  .session-heading [role='status'] {
    color: var(--secondary);
    font-size: 0.82rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    min-width: 11ch;
    text-align: right;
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
    justify-content: flex-end;
  }
  form .send button {
    min-width: min(100%, 10.5rem);
    text-align: center;
    justify-content: center;
  }
</style>
