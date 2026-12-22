<script lang="ts">
  import {
    describe,
    eventCount,
    problemKind,
    type Troubleshooting,
  } from '../diagnostics/model';
  let {
    session,
    running,
    restart,
    back,
  }: {
    session: Troubleshooting;
    running: boolean;
    restart: () => void;
    back?: () => void;
  } = $props();
  let current = $state(-1),
    log = $state<HTMLOListElement>();
  const problems = $derived(
    session.events
      .map(problemKind)
      .map((kind) => (kind === 'slow' ? 'warning' : kind)),
  );
  const warnings = $derived(problems.filter((k) => k === 'warning').length);
  const errors = $derived(problems.filter((k) => k === 'error').length);
  const dropped = $derived(session.total - session.events.length);
  function jump(kind: 'error' | 'warning') {
    const next = problems.findIndex((k, i) => i > current && k === kind);
    current = next >= 0 ? next : problems.indexOf(kind);
    if (!log) return;
    const row = log.children[current] as HTMLElement;
    log.scrollTop +=
      row.getBoundingClientRect().top -
      log.getBoundingClientRect().top -
      (log.clientHeight - row.offsetHeight) / 2;
  }
  function elapsed(at: number) {
    const s = Math.max(0, Math.floor((at - session.start) / 1000));
    return (
      String(Math.floor(s / 60)).padStart(2, '0') +
      ':' +
      String(s % 60).padStart(2, '0')
    );
  }
</script>

<div class="summary">
  {#if back}<button onclick={back}>‹ History</button>{/if}
  <p>
    {new Date(session.start).toLocaleString()}{session.end !== undefined
      ? ' · ' + elapsed(session.end)
      : ''}
  </p>
  <div class="line">
    <strong>{eventCount(session.total)} recorded</strong>
    {#if warnings}<button class="warning" onclick={() => jump('warning')}
        >{warnings} {warnings === 1 ? 'warning' : 'warnings'} ↓</button
      >{/if}
    {#if errors}<button class="session-error" onclick={() => jump('error')}
        >{errors} {errors === 1 ? 'error' : 'errors'} ↓</button
      >
    {:else}<span
        >{dropped ? 'No errors in retained events' : 'No errors recorded'}</span
      >{/if}
  </div>
  {#if dropped}<small
      >Showing the latest {session.events.length} events. The first {dropped}
      {dropped === 1 ? 'is' : 'are'} no longer available.</small
    >{/if}
</div>
{#if session.events.length}
  <div class="columns"><span>Elapsed</span><span>Activity</span></div>
  <!-- Keyboard users can scroll the bounded activity list. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <ol bind:this={log} aria-label="Session events" tabindex="0">
    {#each session.events as event, i}
      {@const kind = problems[i]}
      <li
        class:session-error={kind === 'error'}
        class:warning={kind === 'warning'}
        class:recovery={'code' in event &&
          ['recovered', 'syncRecovered', 'connectionRestored'].includes(
            event.code,
          )}
        aria-current={current === i ? 'true' : undefined}
      >
        <time>{elapsed(event.at)}</time>
        <span
          >{#if kind}<strong
              >{problemKind(event) === 'slow'
                ? 'Slow save'
                : kind === 'warning'
                  ? 'Warning'
                  : 'Error'} ·
            </strong>{' '}{/if}{describe(event)}</span
        >
      </li>
    {/each}
  </ol>
  <span class="sr-only" role="status"
    >{#if current >= 0}{problems[current] === 'error' ? 'Error' : 'Warning'} · {elapsed(
        session.events[current].at,
      )}
      {describe(session.events[current])}{/if}</span
  >
{:else}<p class="empty">No events were recorded.</p>{/if}
<footer>
  {#if running}<small>A session is already running.</small>{:else}<button
      onclick={restart}>Start another session</button
    >{/if}
</footer>

<style>
  .summary,
  footer,
  .empty {
    padding: 0.5rem 1.25rem 0.85rem;
    flex: none;
  }
  p {
    margin: 0 0 0.5rem;
  }
  p,
  time,
  .columns,
  small,
  .line span {
    color: var(--secondary);
    font-size: 0.8rem;
  }
  .line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .line strong {
    margin-right: auto;
  }
  .line button {
    font-size: 0.82rem;
    padding: 0.25rem 0.5rem;
  }
  ol {
    list-style: none;
    padding: 0;
    margin: 0;
    min-height: 3rem;
    overflow: auto;
    overscroll-behavior: contain;
  }
  li,
  .columns {
    display: grid;
    grid-template-columns: 4rem minmax(0, 1fr);
    gap: 0.5rem;
    padding: 0.55rem 1.25rem;
    border-top: 1px solid var(--divider);
    font-size: 0.85rem;
  }
  time {
    font-variant-numeric: tabular-nums;
  }
  .warning {
    --accent: light-dark(#80500a, #fac870);
  }
  .session-error {
    --accent: light-dark(#a02c22, #ffaca6);
  }
  .recovery {
    --accent: light-dark(#215841, #b4efce);
  }
  .warning,
  .session-error,
  .recovery {
    --tone: color-mix(in srgb, var(--accent) 62%, var(--foreground));
    background: color-mix(in srgb, var(--accent) 8%, var(--panel));
    color: var(--tone);
  }
  li[aria-current] {
    background: var(--tone);
    color: var(--panel);
  }
  li:is(.warning, .session-error, .recovery) time {
    color: inherit;
  }
  footer {
    border-top: 1px solid var(--divider);
    text-align: right;
    padding-top: 0.85rem;
  }
  @media (max-height: 510px) {
    .summary,
    footer {
      padding: 0.25rem 0.75rem;
    }
    .summary > button,
    .summary p {
      display: inline-block;
      margin: 0 0.5rem 0.15rem 0;
    }
    li,
    .columns {
      padding: 0.25rem 0.75rem;
    }
    .columns {
      display: none;
    }
    .summary {
      max-height: max(3rem, 80dvh - 10rem);
      overflow: auto;
    }
    ol {
      flex: 1 1 auto;
    }
  }
</style>
