<script lang="ts">
  import { reportRetention } from '../diagnostics/retention';
  import { onMount, tick, untrack } from 'svelte';
  import type { WorkspaceSnapshot } from '../domain/notes';
  import {
    diagnostics,
    detachDiagnostics,
    incident,
  } from '../diagnostics/runtime';
  import {
    measure,
    describe,
    sessionLabel,
    summaryLabel,
    type Incident,
    type Troubleshooting,
  } from '../diagnostics/model';
  import { backupSize, diskUsage } from '../diagnostics/size';
  import { configured, locationConfigured } from '../diagnostics/sentry';
  import SessionResults from './SessionResults.svelte';
  import DiagnosticStorage from './DiagnosticStorage.svelte';
  import SupportRequest from './SupportRequest.svelte';
  import Icon from './Icon.svelte';

  let {
    snapshot,
    generation,
    authenticated,
    replyAddress,
    blocked,
    onmodalchange,
    focusHelp,
  }: {
    snapshot: WorkspaceSnapshot;
    generation: number;
    authenticated: boolean;
    replyAddress: () => string | undefined;
    blocked: boolean;
    onmodalchange: (active: boolean) => void;
    focusHelp: () => void;
  } = $props();
  const d = diagnostics();
  const pages = [
    ['Sharing', 'Sharing preferences', 'shield'],
    ['History', 'History', 'history'],
    ['Storage', 'Storage', 'storage'],
    ['Support', 'Contact support', 'message'],
  ] as const;
  type Page = 'Overview' | 'Results' | (typeof pages)[number][0];
  let page = $state<Page>('Overview'),
    opened = $state(false),
    busy = $state(false),
    confirming = $state(false);
  let revision = $state(0),
    lastGeneration = untrack(() => generation);
  let session = $state.raw<Troubleshooting>();
  let dialog: HTMLDialogElement,
    done: HTMLButtonElement,
    content = $state<HTMLDivElement>(),
    returnTo: HTMLElement;
  let fromHistory = $state(false);
  const view = $derived.by(() => {
    revision;
    return {
      dismissed: d.dismissed,
      problem: d.problem,
      withdrawalPending: d.withdrawalPending,
      health: d.health,
      storage: d.storage,
      location: d.location,
      readings: d.readings,
      today: d.today,
      counts: d.counts,
      storageCounts: d.storageCounts,
      urgent: d.urgent,
      running: !!d.until,
      incidents: [...d.incidents].reverse(),
      sessions: [...d.sessions].reverse(),
    };
  });
  const finished = $derived(view.sessions.slice(view.running ? 1 : 0));
  const enabled = $derived(+view.health + +view.storage + +view.location);
  const latest = $derived(view.readings.at(-1));
  const summaries = $derived({
    Sharing: enabled
      ? enabled + ' of 3 categories on'
      : 'Automatic sharing is off',
    History:
      view.sessions.length +
      ' session' +
      (view.sessions.length === 1 ? '' : 's') +
      ' · ' +
      view.incidents.length +
      ' recent problem' +
      (view.incidents.length === 1 ? '' : 's'),
    Storage: latest
      ? latest.notes +
        ' saved ' +
        (latest.notes === 1 ? 'note' : 'notes') +
        ' · ' +
        (latest.bytes == null
          ? 'Backup estimate unavailable'
          : (latest.bytes / 1024).toLocaleString(undefined, {
              maximumFractionDigits: 1,
            }) + ' KiB estimated backup')
      : 'No totals yet',
    Support: 'Describe a problem or share a session',
  });
  function incidentKey(e: Incident) {
    return [e.at, e.code, e.duration, e.queue, e.totalBand].join('/');
  }
  const related = $derived.by(() => {
    const byTime = new Map<string, Troubleshooting>();
    for (const s of finished)
      for (const e of s.events) if ('code' in e) byTime.set(incidentKey(e), s);
    // An incident can survive longer than the 500-event tail of a busy session.
    for (const item of view.incidents) {
      const key = incidentKey(item);
      if (byTime.has(key)) continue;
      const owner = finished.find(
        (s) =>
          s.total > s.events.length &&
          item.at >= s.start &&
          item.at < (s.events[0]?.at ?? s.start),
      );
      if (owner) byTime.set(key, owner);
    }
    return byTime;
  });
  const categories = [
    [
      'health',
      'App health',
      'Daily error counts and save and sync times. Serious failures are reported promptly.',
      '12 saves under 100 ms · 1 failed save',
    ],
    [
      'location',
      'Approximate location',
      'Your country and state or province, estimated from your IP address about once a month.',
      'Canada · Ontario',
    ],
    [
      'storage',
      'Storage trends',
      'Daily ranges for note counts, character counts, and estimated backup size.',
      '100–499 notes · 1–5 MiB backup',
    ],
  ] as const;
  const visible = () => document.visibilityState === 'visible';
  let sampleRequest = 0;
  function sample(refreshDisk = true) {
    try {
      const source = snapshot,
        request = ++sampleRequest;
      const totals = measure(source, backupSize(source));
      const today = d.today;
      const previous = d.readings.at(-1);
      d.sample({
        ...totals,
        diskBytes: previous?.date === today ? previous.diskBytes : undefined,
      });
      if (!refreshDisk && previous?.date === today) return;
      void diskUsage().then((diskBytes) => {
        if (
          request === sampleRequest &&
          source === snapshot &&
          today === d.today
        )
          d.sample({ ...totals, diskBytes });
      });
    } catch {
      /* Diagnostics never block notes. */
    }
  }
  $effect(() => {
    if (generation !== lastGeneration) {
      lastGeneration = generation;
      d.resetLibrary();
      sampleRequest++;
    }
  });
  // Keep today's logical totals current without scanning the desktop profile
  // after every edit. Disk usage refreshes daily and on explicit review.
  $effect(() => {
    snapshot;
    const timer = setTimeout(() => sample(false), 1200);
    return () => clearTimeout(timer);
  });
  function refreshConsent() {
    d.refreshHistory();
    if (configured) d.refreshChoices(locationConfigured);
    else d.checkConsent();
  }
  onMount(() => {
    const stop = d.subscribe(() => {
      revision++;
      if (opened && session && !d.sessions.includes(session)) go('History');
    });
    function flush() {
      if (d.readings.at(-1)?.date !== d.today) sample();
      void d.flush(visible);
    }
    const unexpected = () => incident('render');
    const foreground = () => d.sync.foreground();
    const background = () => d.sync.background();
    const resumed = () => {
      if (document.hidden) background();
      else foreground();
      if (visible()) {
        refreshConsent();
        void d.sampleLocation(visible);
      }
    };
    const timer = setInterval(flush, 60000),
      first = setTimeout(flush, 1500);
    window.addEventListener('focus', foreground);
    window.addEventListener('blur', background);
    window.addEventListener('online', flush);
    window.addEventListener('storage', refreshConsent);
    document.addEventListener('visibilitychange', resumed);
    window.addEventListener('error', unexpected);
    window.addEventListener('unhandledrejection', unexpected);
    return () => {
      ++sampleRequest;
      clearTimeout(first);
      clearInterval(timer);
      window.removeEventListener('focus', foreground);
      window.removeEventListener('blur', background);
      window.removeEventListener('online', flush);
      window.removeEventListener('storage', refreshConsent);
      document.removeEventListener('visibilitychange', resumed);
      window.removeEventListener('error', unexpected);
      window.removeEventListener('unhandledrejection', unexpected);
      stop();
      detachDiagnostics();
      if (opened) onmodalchange(false);
    };
  });
  async function focus(selector: string) {
    await tick();
    if (opened) dialog.querySelector<HTMLElement>(selector)?.focus();
  }
  function go(next: Page, entry?: Troubleshooting) {
    if (busy) return;
    fromHistory = page === 'History' && next === 'Results';
    session = entry;
    const old = page;
    page = next;
    confirming = false;
    if (next === 'Overview' || next === 'Storage') sample();
    if (content) content.scrollTop = 0;
    if (opened)
      void focus(
        next === 'Results'
          ? 'header button'
          : next === 'Overview'
            ? '[data-page="' + old + '"]'
            : 'h3',
      );
  }
  export function open(
    source: HTMLElement,
    entry?: Troubleshooting,
    invitation = false,
  ) {
    if (blocked || opened) return;
    d.prune();
    returnTo = source;
    refreshConsent();
    go(entry ? 'Results' : invitation ? 'Sharing' : 'Overview', entry);
    opened = true;
    onmodalchange(true);
    dialog.showModal();
    done.focus();
  }
  function close() {
    if (busy) return;
    dialog.close();
    opened = false;
    onmodalchange(false);
    session = undefined;
    page = 'Overview';
    void tick().then(() => {
      if (
        returnTo?.isConnected &&
        returnTo.getClientRects().length &&
        !returnTo.matches(':disabled')
      )
        returnTo.focus();
      else focusHelp();
    });
  }
  function chooseAll(on: boolean) {
    const decline = !on && !enabled && !view.dismissed;
    if (d.setSharing(on, locationConfigured) && !d.problem) {
      if (on) void d.sampleLocation(visible);
      if (decline) close();
      else done.focus();
    } else void focus('[role=alert]');
  }
</script>

{#if !view.dismissed && (configured || import.meta.env.DEV)}
  <div class="diagnostic-entry" inert={opened}>
    <div class="invitation">
      <strong>Help improve Scratchtree</strong>
      <p>Choose what to share. Your notes stay private.</p>
      <div class="actions">
        <button
          disabled={blocked}
          onclick={() => {
            d.dismiss();
            void tick().then(focusHelp);
          }}>No thanks</button
        >
        <button
          class="primary"
          disabled={blocked}
          onclick={(e) => open(e.currentTarget, undefined, true)}>Review</button
        >
      </div>
    </div>
  </div>
{/if}
<dialog
  class="diagnostics"
  class:results={page === 'Results'}
  bind:this={dialog}
  aria-labelledby="diagnostics-title"
  oncancel={(e) => {
    e.preventDefault();
    close();
  }}
>
  <header>
    <h2 id="diagnostics-title">
      {page === 'Results' ? 'Session results' : 'Privacy & diagnostics'}
    </h2>
    <button disabled={busy} bind:this={done} onclick={close}>Done</button>
  </header>
  {#if opened}
    {#if page === 'Results' && session}
      <SessionResults
        {session}
        running={view.running}
        back={fromHistory ? () => go('History') : undefined}
        restart={() => {
          close();
          d.start();
        }}
      />
    {:else}
      <div class="body" bind:this={content}>
        {#if page !== 'Overview'}<button
            class="back"
            disabled={busy}
            onclick={() => go('Overview')}><Icon name="back" />Overview</button
          >{/if}
        {#if view.withdrawalPending}
          <div class="notice" role="alert" tabindex="-1">
            Sharing stopped here, but this device couldn't save your change.
            Other windows or a restart could resume sharing. <button
              onclick={() => d.retryWithdrawal()}>Retry stopping sharing</button
            >
          </div>
        {:else if view.problem}<p role="alert" tabindex="-1">
            Diagnostic storage is unavailable. Changes may not persist. Check
            your sharing choices again before reconnecting after a restart.
          </p>{/if}
        {#if page === 'Overview'}
          {#each pages as [key, name, icon]}
            <button
              class="entry"
              data-page={key}
              aria-label={name}
              aria-describedby={'summary-' + key}
              onclick={() => go(key)}
            >
              <Icon name={icon} /><span
                ><strong>{name}</strong><small id={'summary-' + key}
                  >{summaries[key]}</small
                ></span
              ><Icon name="chevron" />
            </button>
          {/each}
        {:else if page === 'Sharing'}
          <div class="row">
            <h3 tabindex="-1">Sharing preferences</h3>
            <small role="status"
              >{enabled ? enabled + ' of 3 on' : 'All off'}</small
            >
          </div>
          <p id="choices">
            Choose what this device sends automatically to Scratchtree in the
            US. Changes take effect immediately.
          </p>
          {#if !configured}<p class="notice">
              Automatic sharing is unavailable in this build. You can still
              review local diagnostics.
            </p>{/if}
          <div id="purposes">
            {#each categories as [key, title, description]}
              <div class="setting">
                <div>
                  <strong>{title}</strong>
                  <p id={'desc-' + key}>
                    {description}{key === 'location' && !locationConfigured
                      ? ' Unavailable in this build.'
                      : ''}
                  </p>
                </div>
                <button
                  class="switch"
                  role="switch"
                  aria-checked={view[key]}
                  aria-label={'Share ' + title.toLowerCase()}
                  aria-describedby={'choices desc-' + key + ' retention'}
                  disabled={!configured ||
                    (key === 'location' && !locationConfigured) ||
                    (view.withdrawalPending && !view[key])}
                  onclick={() => {
                    d.enable(key, !view[key]);
                    if (key === 'location' && d.location)
                      void d.sampleLocation(visible);
                  }}
                >
                  {view[key] ? 'On' : 'Off'}<span></span>
                </button>
              </div>
            {/each}
          </div>
          <p>
            Automatic reports exclude notes, account details, screenshots, and
            keystrokes. Troubleshooting stays local unless you attach a session
            to a support request.
          </p>
          <details>
            <summary>Report examples and privacy</summary>
            {#each categories as [, title, , example]}<p>
                {title} · {example}
              </p>{/each}
            <p>
              Health and storage include app version and platform. Your
              connection reveals your IP address. Stored reports omit your city
              and IP address.
            </p>
            <p>
              Turning off a category stops future reports and clears unsent data
              for that category. Sent reports remain until they expire.
            </p>
            {#each ['health', 'storage'] as const as key}
              {#if view[key]}
                <strong
                  >Pending {key === 'health' ? 'app health' : 'storage'} summary</strong
                >
                {#if key === 'health'}{#each view.urgent as code}<p>
                      {summaryLabel(code)}
                    </p>{/each}{/if}
                {#each Object.entries(key === 'health' ? view.counts : view.storageCounts) as [name, value]}
                  <div class="row">
                    {summaryLabel(name)}
                    {key === 'health' ? value : ''}
                  </div>
                {:else}<p>No daily totals queued.</p>{/each}
              {/if}
            {/each}
          </details>
        {:else if page === 'History'}
          <h3 id="session-history" tabindex="-1">Troubleshooting sessions</h3>
          <p>Available on this device for up to seven days.</p>
          {#each view.sessions as entry, i (entry)}
            <button
              class="entry"
              disabled={view.running && i === 0}
              onclick={() => go('Results', entry)}
              >{sessionLabel(entry)}{view.running && i === 0
                ? ' · In progress'
                : ''}<Icon name="chevron" /></button
            >
          {:else}<p>
              No sessions yet. Start troubleshooting in Help &amp; support.
            </p>{/each}
          <h3 class="problems">Recent problems</h3>
          <p>Available on this device for up to 30 days.</p>
          {#each view.incidents as item}
            {@const linked = related.get(incidentKey(item))}
            <details>
              <summary
                >{new Date(item.at).toLocaleString()} · {describe(
                  item,
                )}</summary
              >
              {#if linked}<button onclick={() => go('Results', linked)}
                  >View related session</button
                >{:else}<p>No related session available.</p>{/if}
            </details>
          {:else}<p>No recent problems recorded.</p>{/each}
          {#if confirming}
            <p id="history-confirmation">
              Clear all troubleshooting sessions and recent problems on this
              device? {view.running
                ? 'This will stop the active session. '
                : ''}Notes, storage totals, and sharing preferences will stay
              unchanged.
            </p>
            <div class="actions">
              <button
                data-cancel
                onclick={() => {
                  confirming = false;
                  void focus('[data-clear]');
                }}>Cancel</button
              >
              <button
                aria-describedby="history-confirmation"
                onclick={() => {
                  d.clear();
                  confirming = false;
                  void focus('#session-history');
                }}>Confirm clear</button
              >
            </div>
          {:else}
            <button
              data-clear
              disabled={!view.incidents.length && !view.sessions.length}
              onclick={() => {
                confirming = true;
                void focus('[data-cancel]');
              }}>Clear history</button
            >
          {/if}
        {:else if page === 'Storage'}
          <DiagnosticStorage readings={view.readings} today={view.today} />
        {:else}
          {#key generation}{#key authenticated}
              <SupportRequest sessions={finished} {replyAddress} bind:busy />
            {/key}{/key}
        {/if}
      </div>
      {#if page === 'Sharing'}
        <footer>
          <small id="retention"
            >Scratchtree keeps daily summaries and location samples for 30 days
            and error reports for {reportRetention}. Backups may last longer.</small
          >
          <div class="actions">
            <button
              disabled={!enabled && view.dismissed && !view.withdrawalPending}
              onclick={() => chooseAll(false)}
              >{!enabled && !view.dismissed
                ? 'No thanks'
                : 'Stop sharing'}</button
            >
            <button
              aria-describedby="purposes retention"
              disabled={!configured ||
                view.withdrawalPending ||
                (view.health &&
                  view.storage &&
                  (!locationConfigured || view.location))}
              onclick={() => chooseAll(true)}>Share all</button
            >
          </div>
        </footer>
      {/if}
    {/if}
  {/if}
</dialog>

<style>
  .diagnostic-entry {
    border-top: 1px solid var(--divider);
    padding: 0.45rem 0;
    font-size: 0.78rem;
    color: var(--secondary);
  }
  .invitation {
    border: 1px solid var(--border);
    padding: 0.65rem;
    border-radius: 7px;
    background: var(--canvas);
  }
  .invitation p {
    margin: 0.3rem 0 0.55rem;
  }
  .diagnostic-entry button {
    padding: 0.25rem 0.4rem;
    border-color: var(--border);
  }
  .diagnostic-entry .primary,
  .diagnostics :global(button.primary) {
    color: var(--canvas);
    background: var(--focus);
  }
  .diagnostic-entry .primary:hover:enabled,
  .diagnostics :global(button.primary:hover:enabled) {
    filter: brightness(1.1);
  }
  .actions,
  .row,
  header,
  .setting {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .actions,
  .row,
  header {
    flex-wrap: wrap;
  }
  dialog.diagnostics {
    box-sizing: border-box;
    width: min(33rem, 94vw);
    max-width: 94vw;
    max-height: 88dvh;
    padding: 0;
    overflow: auto;
    background: var(--panel);
    color: var(--foreground);
    border: 1px solid var(--border);
    border-radius: 10px;
    font-size: 0.88rem;
    line-height: 1.43;
    box-shadow: 0 14px 60px #0004;
    overflow-wrap: anywhere;
  }
  dialog[open] {
    display: flex;
    flex-direction: column;
  }
  dialog.results {
    max-height: 80dvh;
    width: min(35rem, 94vw);
  }
  dialog::backdrop {
    background: rgb(0 0 0 / 55%);
  }
  header {
    padding: 0.85rem 1.2rem 0.6rem;
    flex: none;
  }
  .diagnostics h2 {
    font-size: 1.12rem;
    text-transform: none;
    letter-spacing: normal;
    color: var(--heading);
    margin: 0;
  }
  .diagnostics :global(h3) {
    font-size: 1rem;
    color: var(--heading);
    margin: 0;
  }
  .diagnostics :global(button) {
    padding: 0.36rem 0.6rem;
    background: var(--control);
    color: var(--foreground);
    border: 1px solid var(--border);
    font-size: 0.86rem;
  }
  .diagnostics :global(button:hover:enabled) {
    color: var(--foreground);
    background: var(--control-hover);
  }
  .diagnostics header button,
  .diagnostics .back {
    background: transparent;
    border-color: transparent;
    color: var(--focus);
  }
  .diagnostics .back {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    padding-left: 0;
    margin-bottom: 0.45rem;
  }
  .diagnostics :global(svg) {
    width: 1rem;
    height: 1rem;
    flex: none;
  }
  .body {
    padding: 0.15rem 1.2rem 1.1rem;
    overflow: auto;
    overscroll-behavior: contain;
  }
  .body :global(p) {
    font-size: 0.84rem;
    margin: 0.35rem 0 0.7rem;
    color: var(--secondary);
  }
  .diagnostics :global(small) {
    color: var(--secondary);
    font-size: 0.78rem;
  }
  .diagnostics button.entry {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.7rem;
    text-align: left;
    width: 100%;
    background: transparent;
    border: 0;
    border-top: 1px solid var(--divider);
    padding: 0.85rem 0.2rem;
    border-radius: 0;
  }
  .entry span {
    flex: 1;
  }
  .entry small {
    display: block;
    margin-top: 0.15rem;
  }
  .entry :global(svg:first-child) {
    width: 1.15rem;
    height: 1.15rem;
  }
  .diagnostics .problems {
    margin-top: 1.2rem;
  }
  .diagnostics :global(details) {
    margin: 0.6rem 0;
  }
  .diagnostics :global(summary) {
    font-size: 0.83rem;
    cursor: pointer;
    color: var(--focus);
  }
  .diagnostics .notice {
    padding: 0.5rem;
    color: var(--error-text);
    background: var(--error-background);
    border-radius: 5px;
  }
  .setting {
    border-top: 1px solid var(--divider);
    padding: 0.6rem 0;
  }
  .setting p {
    margin: 0.15rem 0 0;
  }
  .diagnostics button.switch {
    background: transparent;
    color: var(--secondary);
    border: none;
    display: flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.35rem 0.15rem;
    min-width: 4.7rem;
    justify-content: end;
  }
  .switch span {
    background: var(--secondary);
    width: 2.25rem;
    border-radius: 2rem;
    display: flex;
    padding: 0.18rem;
  }
  .switch span::before {
    content: '';
    background: var(--canvas);
    border-radius: 50%;
    width: 0.95rem;
    height: 0.95rem;
  }
  .switch[aria-checked='true'] span {
    justify-content: end;
    background: var(--focus);
  }
  footer {
    padding: 0.75rem 1.2rem;
    border-top: 1px solid var(--divider);
  }
  footer .actions {
    justify-content: end;
    margin-top: 0.7rem;
  }
  footer button {
    min-width: 7rem;
  }
  @media (max-height: 430px) {
    dialog.results header {
      padding: 0.25rem 0.75rem;
    }
    dialog[open]:not(.results) {
      display: block;
    }
    .body {
      overflow: visible;
    }
  }
</style>
