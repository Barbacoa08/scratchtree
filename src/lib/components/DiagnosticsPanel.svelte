<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import type { WorkspaceSnapshot } from '../domain/notes';
  import {
    diagnostics,
    detachDiagnostics,
    incident,
  } from '../diagnostics/runtime';
  import { measure } from '../diagnostics/service';
  import { backupSize } from '../diagnostics/size';
  import {
    attachment,
    describe,
    summaryLabel,
    labels,
    type Totals,
    type Incident,
    type Troubleshooting,
    type Attachment,
  } from '../diagnostics/model';
  import {
    configured,
    locationConfigured,
    envelope,
    postEnvelope,
    platform,
  } from '../diagnostics/sentry';
  import { version } from '../../../package.json';
  let {
    snapshot,
    generation,
    authenticated,
    replyAddress,
    blocked,
    onmodalchange,
  }: {
    snapshot: WorkspaceSnapshot;
    generation: number;
    authenticated: boolean;
    replyAddress: () => string | undefined;
    blocked: boolean;
    onmodalchange: (active: boolean) => void;
  } = $props();
  const d = diagnostics();
  const pages = ['Sharing', 'History', 'Storage', 'Support'] as const;
  type Page = (typeof pages)[number];
  let customize = $state(false);
  let page = $state<Page>('Sharing'),
    opened = $state(false),
    confirming = $state(false);
  let dialog: HTMLDialogElement,
    trigger: HTMLButtonElement,
    done: HTMLButtonElement;
  let returnTo: HTMLElement | undefined;
  let revision = $state(0);
  let time = $state(Date.now());
  let lastGeneration = untrack(() => generation);
  let lastAuth = untrack(() => authenticated);
  let days = $state(7);
  let message = $state(''),
    email = $state(''),
    reply = $state(false),
    status = $state(''),
    busy = $state(false);
  let retry: { payload: string; body: string } | undefined;
  let addressAtSelection: string | undefined;
  let selected = $state.raw<Incident>(),
    session = $state.raw<Troubleshooting>();
  let attachIncident = $state(false),
    attachSession = $state(false);
  let sessionCopy = $state.raw<Incident[]>([]);
  const view = $derived.by(() => {
    revision;
    return {
      health: d.health,
      location: d.location,
      storage: d.storage,
      dismissed: d.dismissed,
      problem: d.problem,
      withdrawalPending: d.withdrawalPending,
      until: d.until,
      incidents: [...d.incidents].reverse(),
      sessions: [...d.sessions].reverse(),
      readings: d.readings,
      counts: { ...d.counts },
      storageCounts: d.storageCounts,
      urgent: d.urgent,
    };
  });
  const sharing = $derived(view.health || view.storage || view.location);
  function chooseAll(on: boolean) {
    if (d.setSharing(on, locationConfigured) && !d.problem) {
      if (on) void d.sampleLocation(visible);
      close();
    } else {
      customize = true;
      void focusAfterChange('[role="alert"]');
    }
  }
  async function showChoices() {
    customize = true;
    await tick();
    if (content) content.scrollTop = 0;
    const target =
      content?.querySelector<HTMLElement>('.switch:enabled') ??
      content?.querySelector<HTMLElement>('#sharing-choices');
    target?.focus();
  }
  const remaining = $derived(
    Math.max(0, Math.ceil((view.until - time) / 1000)),
  );
  const latest = $derived(view.readings.at(-1));
  const prior = $derived(
    view.readings.find((row) => row.date === d.today - days),
  );
  const rows: { name: string; key: keyof Totals }[] = [
    { name: 'Saved notes', key: 'notes' },
    { name: 'Characters', key: 'characters' },
    { name: 'Notes in Trash', key: 'trash' },
    { name: 'Estimated backup', key: 'bytes' },
  ];
  const attachments = $derived.by(() => {
    const list: Attachment[] = [];
    if (attachIncident && selected && view.incidents.includes(selected))
      list.push(attachment('incident.json', [selected]));
    if (attachSession && session && view.sessions.includes(session))
      list.push(attachment('troubleshooting.json', sessionCopy));
    return list;
  });
  const grouped = $derived.by(() => {
    const groups = new Map<string, Incident[]>();
    for (const item of view.incidents) {
      const date = new Date(item.at).toLocaleDateString();
      const group = groups.get(date) ?? [];
      group.push(item);
      groups.set(date, group);
    }
    return [...groups];
  });
  function number(n: number | null, bytes = false) {
    return n === null
      ? 'Unavailable'
      : bytes
        ? (n / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 }) +
          ' KiB'
        : n.toLocaleString();
  }
  function reset() {
    retry = undefined;
    reply = false;
    email = '';
    addressAtSelection = undefined;
    attachIncident = false;
    attachSession = false;
    selected = undefined;
    session = undefined;
    sessionCopy = [];
  }
  function sample() {
    try {
      d.sample(measure(snapshot, backupSize(snapshot)));
    } catch {
      /* Diagnostics never block the workspace. */
    }
  }
  $effect(() => {
    if (generation !== lastGeneration || authenticated !== lastAuth) {
      if (generation !== lastGeneration) d.resetLibrary();
      lastGeneration = generation;
      lastAuth = authenticated;
      reset();
      message = '';
    }
    snapshot;
    const timer = setTimeout(sample, 1200);
    return () => clearTimeout(timer);
  });
  const visible = () => document.visibilityState === 'visible';
  function toggleLocation() {
    d.enable('location', !d.location);
    if (d.location) void d.sampleLocation(visible);
  }
  function refreshConsent() {
    if (configured) d.refreshChoices(locationConfigured);
    else d.checkConsent();
  }
  onMount(() => {
    const stop = d.subscribe(() => revision++);
    function flush() {
      if (d.readings.at(-1)?.date !== d.today) sample();
      void d.flush(visible);
    }
    const unexpected = () => incident('render');
    const resumed = () => {
      if (visible()) {
        refreshConsent();
        void d.sampleLocation(visible);
      }
    };
    document.addEventListener('visibilitychange', resumed);
    window.addEventListener('error', unexpected);
    window.addEventListener('unhandledrejection', unexpected);
    window.addEventListener('storage', refreshConsent);
    const timer = setInterval(flush, 60000);
    const countdown = setInterval(() => {
      if (d.until) {
        time = Date.now();
        if (time >= d.until) d.stop();
      }
    }, 1000);
    const first = setTimeout(flush, 1500);
    window.addEventListener('online', flush);
    return () => {
      stop();
      clearTimeout(first);
      clearInterval(timer);
      clearInterval(countdown);
      window.removeEventListener('online', flush);
      window.removeEventListener('error', unexpected);
      window.removeEventListener('unhandledrejection', unexpected);
      window.removeEventListener('storage', refreshConsent);
      document.removeEventListener('visibilitychange', resumed);
      detachDiagnostics();
      if (opened) onmodalchange(false);
    };
  });
  let content = $state<HTMLDivElement>();
  function toggleTroubleshooting() {
    time = Date.now();
    if (d.until > time) d.stop();
    else d.start();
  }
  async function focusAfterChange(selector: string) {
    await tick();
    if (opened) content?.querySelector<HTMLElement>(selector)?.focus();
  }
  function go(next: Page) {
    if (content) content.scrollTop = 0;
    page = next;
    confirming = false;
    status = '';
    if (next === 'Storage') sample();
    if (next === 'Support') {
      selected ??= d.incidents.at(-1);
      session ??= d.sessions.at(-1);
    }
  }
  function open(next: Page, source: HTMLElement) {
    if (blocked || opened) return;
    d.prune();
    returnTo = source;
    refreshConsent();
    customize = false;
    go(next);
    opened = true;
    onmodalchange(true);
    dialog.showModal();
    done.focus();
  }
  function close() {
    if (busy) return;
    if (view.health || view.storage || view.location) d.dismiss();
    dialog.close();
    opened = false;
    onmodalchange(false);
    message = '';
    reset();
    confirming = false;
    status = '';
    void tick().then(() => {
      (returnTo?.isConnected ? returnTo : trigger)?.focus();
    });
  }
  function toggleReply(checked: boolean) {
    if (!checked) retry = undefined;
    reply = checked;
    addressAtSelection = checked ? replyAddress() : undefined;
    email = addressAtSelection ?? '';
  }
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!configured || !message.trim() || busy) return;
    if (reply && addressAtSelection !== replyAddress()) {
      toggleReply(false);
      status =
        'Your sign-in changed. Review your reply preference before sending.';
      return;
    }
    d.prune();
    if (
      (attachIncident && !d.incidents.includes(selected!)) ||
      (attachSession && !d.sessions.includes(session!))
    ) {
      reset();
      status = 'An attachment expired. Please review your message again.';
      return;
    }
    busy = true;
    const report = {
      kind: 'support' as const,
      message: message.trim(),
      email: reply ? email.trim() || undefined : undefined,
      attachments,
    };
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
      /* Retain for explicit retry only. */
    }
    busy = false;
    if (ok) {
      message = '';
      reset();
      status = 'Report sent. Thank you.';
      void focusAfterChange('textarea');
    } else
      status =
        'Delivery could not be confirmed. A retry could send a duplicate. Check your connection before trying again.';
  }
</script>

<div class="diagnostic-entry" inert={opened}>
  {#if !view.dismissed && (configured || import.meta.env.DEV)}
    <div class="invitation">
      <strong>Help improve Scratchtree</strong>
      <p>Choose what to share. Your notes stay private.</p>
      <div class="actions">
        <button
          disabled={blocked}
          onclick={() => {
            d.dismiss();
            void tick().then(() => trigger.focus());
          }}>No thanks</button
        >
        <button
          class="primary"
          disabled={blocked}
          onclick={(event) => open('Sharing', event.currentTarget)}
          >Review</button
        >
      </div>
    </div>
  {/if}
  <button
    class="entry"
    disabled={blocked}
    bind:this={trigger}
    onclick={() => open('Sharing', trigger)}
  >
    <svg
      width="15"
      height="15"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      aria-hidden="true"
      ><path d="M10 2 17 5v5q0 5-7 8-7-3-7-8V5Z" /><path
        d="m6 10 3 3 5-6"
      /></svg
    >
    Privacy &amp; diagnostics</button
  >
  <div class="actions">
    {#if remaining}
      <span
        >Troubleshooting · {Math.floor(remaining / 60)}:{String(
          remaining % 60,
        ).padStart(2, '0')}</span
      >
    {/if}
    <button
      class:start={!remaining}
      disabled={blocked}
      onclick={toggleTroubleshooting}
      >{remaining ? 'Stop' : 'Troubleshoot for 15 min'}</button
    >
  </div>
</div>

<dialog
  class="diagnostics"
  bind:this={dialog}
  aria-labelledby="diagnostics-title"
  oncancel={(e) => {
    e.preventDefault();
    close();
  }}
>
  <header>
    <h2 id="diagnostics-title">Privacy &amp; diagnostics</h2>
    <button disabled={busy} bind:this={done} onclick={close}>Done</button>
  </header>
  <nav aria-label="Diagnostics sections">
    {#each pages as tab}<button
        aria-pressed={page === tab}
        disabled={busy}
        onclick={() => go(tab)}>{tab}</button
      >{/each}
  </nav>
  {#if opened}
    <div class="body" bind:this={content}>
      {#if view.withdrawalPending}
        <div class="notice" role="alert" tabindex="-1">
          Sharing stopped here, but this device couldn't save your change. Other
          windows or a restart could resume sharing.
          <button onclick={() => d.retryWithdrawal()}
            >Retry stopping sharing</button
          >
        </div>
      {:else if view.problem}<p role="alert" tabindex="-1">
          Diagnostic storage is unavailable. Changes may not persist. Check your
          sharing choices again before reconnecting after a restart.
        </p>{/if}
      {#if page === 'Sharing'}
        <h3>Help improve Scratchtree</h3>
        <p>
          Choose what this device shares with Sentry in the US. All choices are
          optional. We never include your notes, account details, screenshots,
          or keystrokes in automatic reports.
        </p>
        {#if !configured}<p class="notice">
            Online reporting is unavailable in this build. You can still review
            local diagnostics.
          </p>{/if}
        <p class="foot" id="sharing-retention">
          <span id="summary-retention"
            >Sentry keeps daily summaries and location samples for 30 days.</span
          >
          <span id="error-retention"
            >Errors are kept for 30 days, or up to 90 days if sent during our
            trial through Jan 1, 2027.</span
          >
          Backups may last longer.
        </p>
        {#if !customize}
          <dl class="sharing-overview" id="sharing-purposes">
            <div>
              <dt>App health <span>{view.health ? 'On' : 'Off'}</span></dt>
              <dd>
                Identify errors and slow saves or syncs. We send daily counts
                and timing ranges, and report serious failures promptly.
              </dd>
            </div>
            {#if locationConfigured || !configured}
              <div>
                <dt>
                  Approximate location <span
                    >{view.location ? 'On' : 'Off'}</span
                  >
                </dt>
                <dd>
                  To help prioritize improvements, Sentry estimates your country
                  and state or province from your IP address during ordinary
                  use, about every 30 days.
                </dd>
              </div>
            {/if}
            <div>
              <dt>Storage trends <span>{view.storage ? 'On' : 'Off'}</span></dt>
              <dd>
                Plan for storage needs using daily ranges for note counts,
                character counts, and estimated backup size.
              </dd>
            </div>
          </dl>
          <p class="foot">
            Health and storage include app version and platform. Stored reports
            omit your city and IP address. You can change your choices here
            anytime.
          </p>
        {:else}
          <p id="sharing-choices" tabindex="-1">
            Each switch takes effect immediately.
          </p>
          {#each ['health', 'storage'] as const as key}
            {@const health = key === 'health'}
            {@const title = health
              ? 'Share app health'
              : 'Share storage trends'}
            {@const summary = health ? view.counts : view.storageCounts}
            <section>
              <div class="row">
                <strong>{title}</strong>
                <button
                  class="switch"
                  role="switch"
                  aria-checked={view[key]}
                  aria-label={title}
                  aria-describedby={health
                    ? 'sharing-choices describe-health summary-retention error-retention'
                    : 'sharing-choices describe-storage summary-retention'}
                  disabled={!configured ||
                    (view.withdrawalPending && !view[key])}
                  onclick={() => d.enable(key, !d[key])}><span></span></button
                >
              </div>
              <p id={'describe-' + key}>
                {health
                  ? 'Share daily save and sync times and error counts. Serious failures are sent promptly, at most once per category every 24 hours.'
                  : 'Daily ranges for saved notes, character counts, and backup size. After 30 days, include whether each grew, stayed steady, or shrank.'}
              </p>
              <details>
                <summary>See an example</summary>
                <p>
                  {health
                    ? '18 new notes saved · 1 local write failed · 12 saves under 100 ms'
                    : '100–499 notes · 10,000–99,999 characters · 1–5 MiB backup'}
                </p>
                <small>Example only · App version and platform included</small>
              </details>
              {#if view[key]}
                <details>
                  <summary>Pending summary</summary>
                  {#if Object.keys(summary).length || (health && view.urgent.length)}
                    <p>Scratchtree {version} · {platform()}</p>
                    {#if health}{#each view.urgent as code}<p>
                          Immediate · {labels[code]}
                        </p>{/each}{/if}
                    {#each Object.entries(summary) as [name, value]}<div
                        class="row"
                      >
                        {summaryLabel(name)}{#if health}<strong>{value}</strong
                          >{/if}
                      </div>{/each}
                  {:else}<p>Nothing queued yet.</p>{/if}
                </details>
              {/if}
            </section>
          {/each}
          <section>
            <div class="row">
              <strong>Share approximate location</strong>
              <button
                class="switch"
                role="switch"
                aria-checked={view.location}
                aria-label="Share approximate location"
                aria-describedby="sharing-choices describe-location summary-retention"
                disabled={!locationConfigured ||
                  (view.withdrawalPending && !view.location)}
                onclick={toggleLocation}><span></span></button
              >
            </div>
            <p id="describe-location">
              Help us decide where to focus improvements. Sentry uses your IP
              address to estimate your country and state or province when
              available. Stored samples omit your city and IP address. We send a
              separate sample when you use the app after opting in and about
              every 30 days after that.
              {#if !locationConfigured && configured}Location sharing is
                unavailable in this build.{/if}
            </p>
            <details>
              <summary>See an example</summary>
              <p>Canada · Ontario</p>
              <small
                >Example only · No account, app version, or platform included</small
              >
            </details>
          </section>
          <p class="foot">
            Sentry receives connection details including your IP address.
            Switching off stops future reports and clears unsent summaries.
            Reports already sent stay until expiry.
          </p>
          {#if sharing}<button onclick={() => chooseAll(false)}
              >Stop sharing</button
            >{/if}
        {/if}
      {:else if page === 'History'}
        <h3>On this device</h3>
        <p>
          Keep up to 500 incidents for 30 days. Details stay here unless you
          choose to attach them to a support request.
        </p>
        <section>
          <strong>Temporary troubleshooting</strong>
          <p>
            Collect extra timing and outcome details for 15 minutes. Sessions
            expire after seven days.
          </p>
          <div class="row">
            {#if remaining}<span>{Math.ceil(remaining / 60)} min remaining</span
              >{/if}
            <button data-session onclick={toggleTroubleshooting}
              >{remaining ? 'Stop' : 'Start troubleshooting'}</button
            >
          </div>
          {#each view.sessions as entry}
            <details>
              <summary
                >{new Date(entry.start).toLocaleString()} · {entry.events
                  .length} events</summary
              >
              {#each entry.events as item}<p>
                  {new Date(item.at).toLocaleTimeString()} · {describe(item)}
                </p>{:else}<p>No events yet.</p>{/each}
            </details>
          {/each}
        </section>
        {#each grouped as [date, items]}
          <h4>{date}</h4>
          {#each items as item}
            <details>
              <summary
                >{new Date(item.at).toLocaleTimeString()} · {labels[
                  item.code
                ]}</summary
              >
              <p>{describe(item)}</p>
              <button
                onclick={() => {
                  go('Support');
                  void focusAfterChange('textarea');
                  selected = item;
                  attachIncident = false;
                }}>Report this issue</button
              >
            </details>
          {/each}
        {:else}<p>No incidents recorded.</p>{/each}
        {#if confirming}<p id="history-confirmation">
            Clear incidents and troubleshooting sessions and stop active
            troubleshooting? Notes and storage totals will stay unchanged.
          </p>
          <div class="actions">
            <button
              data-cancel
              aria-describedby="history-confirmation"
              onclick={() => {
                confirming = false;
                void focusAfterChange('[data-clear]');
              }}>Cancel</button
            ><button
              onclick={() => {
                reset();
                d.clear();
                void focusAfterChange('[data-session]');
                confirming = false;
              }}>Confirm clear</button
            >
          </div>
        {:else}<button
            disabled={!view.incidents.length && !view.sessions.length}
            data-clear
            onclick={() => {
              confirming = true;
              void focusAfterChange('[data-cancel]');
            }}>Clear history</button
          >{/if}
      {:else if page === 'Storage'}
        <h3>Storage at a glance</h3>
        <p>
          Daily totals stay on this device for 90 days. Only broad ranges and
          trends can be shared.
        </p>
        <div class="actions">
          {#each [7, 30] as period}<button
              aria-pressed={days === period}
              onclick={() => (days = period)}>{period} days</button
            >{/each}
        </div>
        {#if latest}
          <div class="stats">
            {#each rows as row}
              {@const n = latest[row.key]}
              {@const old = prior?.[row.key]}
              <section>
                <span>{row.name}</span><strong
                  >{number(n, row.key === 'bytes')}</strong
                >
                <small
                  >{n === null || old == null
                    ? 'No comparison yet'
                    : (n > old ? '+' : '') +
                      number(n - old, row.key === 'bytes') +
                      ' over ' +
                      days +
                      ' days'}</small
                >
              </section>
            {/each}
          </div>
        {/if}
        <details>
          <summary>What counts?</summary>
          <p>
            Each saved note or tree counts once. Active totals exclude Trash and
            drafts. Characters include Markdown. Backup size includes Trash,
            recovery, drafts, and metadata. Disk usage and cloud billing may
            differ.
          </p>
        </details>
      {:else}
        <h3>Contact support</h3>
        <p>
          Please leave out note contents and sensitive information. Only what
          you choose below goes to Sentry for this report.
        </p>
        {#if !configured}<p class="notice">
            Online support is unavailable in this build. You can contact
            support@barbajoe.tech.
          </p>{/if}
        <form autocomplete="off" onsubmit={submit}>
          <fieldset disabled={busy}>
            <label
              >What happened?
              <textarea
                rows="4"
                maxlength="4000"
                required
                bind:value={message}
                placeholder="What did you expect to happen?"></textarea></label
            >
            {#if view.incidents.length}
              <label
                ><input
                  type="checkbox"
                  bind:checked={attachIncident}
                  onchange={() => (selected ??= view.incidents[0])}
                /> Include an incident</label
              >
              <select
                aria-label="Incident"
                value={selected?.at}
                onchange={(e) =>
                  (selected = view.incidents[e.currentTarget.selectedIndex])}
              >
                {#each view.incidents as entry}<option value={entry.at}
                    >{new Date(entry.at).toLocaleString()} · {labels[
                      entry.code
                    ]}</option
                  >{/each}
              </select>
            {/if}
            {#if view.sessions.length}
              <label
                ><input
                  type="checkbox"
                  checked={attachSession}
                  onchange={(e) => {
                    session ??= view.sessions[0];
                    attachSession = e.currentTarget.checked;
                    sessionCopy = session.events.slice();
                  }}
                /> Include a troubleshooting session</label
              >
              <select
                aria-label="Troubleshooting session"
                value={session?.start}
                onchange={(e) => {
                  session = view.sessions[e.currentTarget.selectedIndex];
                  sessionCopy = session.events.slice();
                }}
              >
                {#each view.sessions as entry}<option value={entry.start}
                    >{new Date(entry.start).toLocaleString()} · {entry.events
                      .length} events</option
                  >{/each}
              </select>
            {/if}
            {#each attachments as item}<small>{item.filename}</small>
              <pre>{item.text}</pre>{/each}
            <label
              ><input
                type="checkbox"
                checked={reply}
                onchange={(e) => toggleReply(e.currentTarget.checked)}
              /> You can email me about this report</label
            >
            {#if reply}<label
                >Reply address (optional)<input
                  type="email"
                  maxlength="254"
                  autocomplete="off"
                  bind:value={email}
                /></label
              >
              <small>Used only for this report. We won’t remember it.</small
              >{/if}
            <p class="foot" id="support-retention">
              Sentry processes reports in the US. Reports and attachments are
              kept for 30 days, or up to 90 days if sent during our Sentry trial
              through Jan 1, 2027. Your connection reveals your IP address.
              Backups and email correspondence may last longer.
            </p>
            <button
              class="primary"
              aria-describedby="support-retention"
              disabled={!configured || !message.trim() || busy}
              >{busy
                ? 'Sending…'
                : attachments.length
                  ? 'Send with ' +
                    attachments.length +
                    ' attachment' +
                    (attachments.length === 1 ? '' : 's')
                  : 'Send message'}</button
            >
          </fieldset>
          <p role="status">{status}</p>
        </form>
      {/if}
    </div>
    {#if page === 'Sharing' && !customize}
      <div class="sharing-actions">
        <button
          aria-describedby="sharing-purposes sharing-retention"
          disabled={!configured ||
            view.withdrawalPending ||
            (view.health &&
              view.storage &&
              (!locationConfigured || view.location))}
          onclick={() => chooseAll(true)}>Share all</button
        >
        <button onclick={() => chooseAll(false)}
          >{sharing ? 'Stop sharing' : 'No thanks'}</button
        >
        <button onclick={showChoices}>Customize</button>
      </div>
    {/if}
  {/if}
</dialog>

<style>
  .diagnostic-entry {
    border-top: 1px solid var(--divider);
    margin-top: 0.45rem;
    padding: 0.4rem 0;
    font-size: 0.78rem;
    color: var(--secondary);
  }
  .invitation {
    border: 1px solid var(--border);
    padding: 0.65rem;
    border-radius: 7px;
    margin-bottom: 0.25rem;
    background: var(--canvas);
    line-height: 1.38;
  }
  .invitation strong {
    color: var(--heading);
  }
  .invitation p {
    margin: 0.3rem 0 0.55rem;
  }
  .actions,
  .row,
  header,
  nav,
  .entry {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }
  .actions,
  .row,
  header {
    justify-content: space-between;
  }
  .diagnostic-entry .entry {
    width: 100%;
    flex-wrap: nowrap;
    gap: 0.45rem;
    line-height: 1.25;
  }
  .entry svg {
    flex: none;
  }
  .diagnostic-entry .start {
    font-size: 0.76rem;
    color: var(--muted);
    padding: 0.25rem 0;
  }
  .diagnostic-entry .actions button {
    padding: 0.25rem 0.4rem;
    border-color: var(--border);
  }
  dialog.diagnostics {
    box-sizing: border-box;
    width: min(36rem, 94vw);
    max-width: 94vw;
    height: min(40rem, 88vh);
    max-height: 88vh;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 0;
    background: var(--panel);
    color: var(--foreground);
    font-size: 0.92rem;
    line-height: 1.45;
    overflow: auto;
    box-shadow: 0 14px 60px #0004;
    overflow-wrap: anywhere;
  }
  dialog[open] {
    display: flex;
    flex-direction: column;
  }
  dialog::backdrop {
    background: rgb(0 0 0 / 55%);
  }
  header {
    padding: 1.1rem 1.3rem 0.75rem;
  }
  .diagnostics h2 {
    font-size: 1.13rem;
    text-transform: none;
    letter-spacing: normal;
    color: var(--heading);
    margin: 0;
  }
  nav {
    padding: 0 1.3rem 0.85rem;
    border-bottom: 1px solid var(--border);
    gap: 0.35rem;
  }
  .diagnostics button {
    padding: 0.34rem 0.65rem;
    background: var(--control);
    color: var(--foreground);
    border: 1px solid var(--border);
    font-size: 0.86rem;
  }
  .diagnostics nav button {
    background: transparent;
    border-color: transparent;
    color: var(--secondary);
  }
  .diagnostics button[aria-pressed='true'] {
    background: var(--nav-background);
    color: var(--nav-text);
    border-color: var(--nav-border);
  }
  .diagnostic-entry .actions button.primary,
  .diagnostics button.primary {
    background: var(--focus);
    color: var(--canvas);
  }
  .diagnostic-entry .actions button.primary:hover,
  .diagnostics button.primary:hover:enabled {
    filter: brightness(1.12);
  }
  .body {
    padding: 1.1rem 1.35rem 1.4rem;
    overflow: auto;
    overscroll-behavior: contain;
  }
  h3,
  h4 {
    margin: 0;
    color: var(--heading);
  }
  h3 {
    font-size: 1.03rem;
  }
  .body p {
    margin: 0.4rem 0 0.75rem;
    color: var(--secondary);
  }
  .sharing-overview {
    margin: 0;
  }
  .sharing-overview div {
    padding: 0.6rem 0;
    border-top: 1px solid var(--border);
  }
  .sharing-overview dt {
    color: var(--heading);
    font-weight: 600;
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .sharing-overview span {
    color: var(--secondary);
    font-weight: 400;
  }
  .sharing-overview dd {
    margin: 0.2rem 0 0;
    color: var(--secondary);
  }
  .sharing-actions {
    padding: 0.8rem 1.35rem;
    border-top: 1px solid var(--border);
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .sharing-actions button {
    flex: 1 0 auto;
    text-align: center;
    justify-content: center;
  }
  .body .notice {
    padding: 0.6rem;
    background: var(--error-background);
    color: var(--error-text);
    border-radius: 4px;
  }
  section {
    background: var(--canvas);
    border: 1px solid var(--border);
    border-radius: 7px;
    margin: 0.7rem 0;
    padding: 0.85rem;
  }
  details {
    margin: 0.5rem 0;
  }
  summary {
    color: var(--focus);
    cursor: pointer;
    font-size: 0.88rem;
  }
  small,
  .body .foot {
    font-size: 0.8rem;
    color: var(--muted);
  }
  .diagnostics button.switch {
    width: 2.45rem;
    border-radius: 2rem;
    padding: 0.16rem;
    background: var(--control-hover);
  }
  .switch span {
    display: block;
    width: 1rem;
    height: 1rem;
    background: var(--foreground);
    border-radius: 50%;
  }
  .diagnostics .switch[aria-checked='true'] {
    background: var(--focus);
  }
  .switch[aria-checked='true'] span {
    margin-left: auto;
    background: var(--canvas);
  }
  .stats {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(11rem, 100%), 1fr));
    gap: 0.6rem;
    margin: 0.9rem 0;
  }
  .stats section {
    margin: 0;
  }
  .stats strong {
    display: block;
    font-size: 1.3rem;
    line-height: 1.8;
    font-variant-numeric: tabular-nums;
  }
  fieldset {
    border: 0;
    margin: 0;
    padding: 0;
    min-width: 0;
  }
  .diagnostics label {
    display: block;
    margin: 0.75rem 0 0.35rem;
    text-transform: none;
    letter-spacing: normal;
    font-size: 0.9rem;
  }
  .diagnostics input[type='checkbox'] {
    width: 1rem;
    height: 1rem;
    margin: 0 0.2rem 0 0;
    vertical-align: middle;
    accent-color: var(--focus);
  }
  .diagnostics textarea,
  .diagnostics input[type='email'],
  .diagnostics select {
    box-sizing: border-box;
    display: block;
    margin-top: 0.35rem;
    width: 100%;
    font: inherit;
    color: var(--foreground);
    background: var(--canvas);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 0.6rem;
  }
  textarea {
    resize: vertical;
  }
  pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-height: 10rem;
    overflow: auto;
    font-size: 0.8rem;
  }
  @media (max-height: 480px) {
    dialog[open] {
      display: block;
    }
    .body {
      overflow: visible;
    }
  }
</style>
