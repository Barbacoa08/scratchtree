<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { version } from '../../../package.json';
  import { diagnostics } from '../diagnostics/runtime';
  import { describe, type Incident } from '../diagnostics/model';
  import Icon from './Icon.svelte';

  let {
    visible,
    blocked,
    onactive,
    onopen,
  }: {
    visible: boolean;
    blocked: boolean;
    onactive: (running: boolean) => void;
    onopen: (
      page: 'History' | 'Sharing' | 'Support' | 'Storage',
      source: HTMLElement,
      section?: 'latest' | 'sessions' | 'problems',
    ) => void;
  } = $props();

  const d = diagnostics();
  let rail: HTMLElement;
  let review = $state<HTMLButtonElement>();
  let start: HTMLButtonElement;
  let remaining = $state(0);
  let notice = $state(false);
  let noticeFocused = $state(false);
  let problem = $state(false);
  let events = $state.raw<Incident[]>();
  let started = $state<number>();
  const last = $derived(events?.at(-1));
  const count = $derived(events?.length ?? 0);
  const failures = $derived(
    events?.filter(
      ({ code }) =>
        ![
          'capture',
          'draft',
          'edit',
          'confirmed',
          'syncStarted',
          'recovered',
        ].includes(code),
    ).length ?? 0,
  );
  const slow = $derived(
    events?.filter(
      ({ duration, queue }) => (duration ?? 0) >= 3 || (queue ?? 0) >= 3,
    ).length ?? 0,
  );

  function refresh() {
    const current = d.sessions.at(-1);
    events = current?.events;
    started = current?.start;
    problem = d.problem;
    const wasRunning = remaining > 0;
    remaining = Math.max(0, Math.ceil((d.until - Date.now()) / 1000));
    if (wasRunning !== !!remaining) {
      onactive(!!remaining);
      notice = wasRunning && !visible && !!current;
    }
    if (!current) notice = false;
  }
  onMount(() => {
    d.prune();
    refresh();
    return d.subscribe(refresh);
  });
  const running = $derived(remaining > 0);
  $effect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      if (Date.now() >= d.until) d.stop();
      else refresh();
    }, 1000);
    return () => clearInterval(timer);
  });
  $effect(() => {
    if (visible) {
      notice = false;
      noticeFocused = false;
      rail.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      d.prune();
    }
  });
  $effect(() => {
    if (!notice || noticeFocused) return;
    const timer = setTimeout(() => (notice = false), 8000);
    return () => clearTimeout(timer);
  });
  async function toggle() {
    if (running) d.stop();
    else d.start();
    await tick();
    if (visible) (running ? start : review)?.focus();
  }
</script>

<aside
  id="workspace-help"
  aria-label="Help & support"
  hidden={!visible}
  bind:this={rail}
>
  <h2>Help &amp; support</h2>
  <section>
    <h3 aria-live="polite">
      {running
        ? 'Troubleshooting in progress'
        : events
          ? 'Troubleshooting complete'
          : 'Troubleshoot a problem'}
    </h3>
    {#if running}
      <p class="timer">
        {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, '0')} remaining
      </p>
      <p>
        Repeat the steps that caused the problem. You can close Help and keep
        working. Stop when you’re done.
      </p>
      <p>{count} {count === 1 ? 'event' : 'events'} recorded</p>
      {#if last}<p class="latest">{describe(last)}</p>{/if}
    {:else if events && started !== undefined}
      <p class="date">{new Date(started).toLocaleString()}</p>
      {#if count}
        <p>
          {count}
          {count === 1 ? 'event' : 'events'} recorded · {failures
            ? failures + ' ' + (failures === 1 ? 'problem' : 'problems')
            : 'No errors recorded'}{slow ? ' · ' + slow + ' slow' : ''}
        </p>
      {:else}
        <p>
          No events were recorded. Searching and opening panels don’t create
          entries. Try saving a note, or describe the problem to support.
        </p>
      {/if}
      <button
        class="primary"
        bind:this={review}
        disabled={blocked}
        onclick={(e) => onopen('History', e.currentTarget, 'latest')}
        >Review results</button
      >
    {:else}
      <p>
        Is saving or syncing slow or failing? Start a session, then repeat the
        steps that caused the problem.
      </p>
    {/if}
    {#if !events}
      <p>
        Scratchtree logs timings and errors for up to 15 minutes. You can stop
        early.
      </p>
    {/if}
    <button
      class:secondary={!!events && !running}
      class:primary={running || !events}
      bind:this={start}
      disabled={blocked}
      onclick={toggle}
      >{running
        ? 'Stop and review'
        : events
          ? count
            ? 'Start another session'
            : 'Try again'
          : 'Start troubleshooting'}</button
    >
    <p class="privacy">
      Logs stay on this device for up to seven days. They exclude note text,
      screenshots, and keystrokes. Sharing a log with support is optional.
    </p>
    {#if problem}<p class="warning" role="alert">
        Diagnostic storage is unavailable. Results may be lost on restart.
      </p>{/if}
  </section>
  <div class="links">
    <button
      disabled={blocked}
      onclick={(e) => onopen('History', e.currentTarget, 'sessions')}
      >Past sessions <Icon name="chevron" /></button
    >
    <button
      disabled={blocked}
      onclick={(e) => onopen('History', e.currentTarget, 'problems')}
      >Recent problems <Icon name="chevron" /></button
    >
    <button
      disabled={blocked}
      onclick={(e) => onopen('Support', e.currentTarget)}
      >Contact support <Icon name="chevron" /></button
    >
  </div>
  <div class="links">
    <button
      disabled={blocked}
      onclick={(e) => onopen('Sharing', e.currentTarget)}
      >Privacy &amp; diagnostics <Icon name="chevron" /></button
    >
    <button
      disabled={blocked}
      onclick={(e) => onopen('Storage', e.currentTarget)}
      >Storage overview <Icon name="chevron" /></button
    >
  </div>
  <details>
    <summary>Markdown reference</summary>
    <p>
      <code>**Bold**</code><br /><code>*Italic*</code><br /><code
        >~~Strikethrough~~</code
      ><br /><code># Heading</code><br /><code>- List item</code><br /><code
        >&gt; Quote</code
      ><br /><code>[Link](https://example.com)</code>
    </p>
    <p>
      Wrap inline code in backticks. Use three backticks on separate lines to
      open and close a code block.
    </p>
  </details>
  <details>
    <summary>Storage and editor limits</summary>
    <p>
      Each note or draft can hold 1 MiB of Markdown. The complete backup,
      including Trash and drafts, must fit within 10 MiB. A library can hold up
      to 20,000 notes.
    </p>
    <p>
      Search shows up to 50 matches. Workspace Undo keeps up to 100 changes
      until you restart or replace the library.
    </p>
  </details>
  <details>
    <summary>About Scratchtree</summary>
    <p>Scratchtree {version}</p>
    <p>
      Write Markdown notes and organize them into trees. Export a backup to keep
      a separate copy of your notes and drafts.
    </p>
  </details>
</aside>
{#if notice && !visible}
  <div class="completion" role="status">
    Troubleshooting complete
    <button
      disabled={blocked}
      onfocus={() => (noticeFocused = true)}
      onblur={() => (noticeFocused = false)}
      onclick={(e) => {
        onopen('History', e.currentTarget, 'latest');
        notice = false;
      }}>Review results</button
    >
  </div>
{/if}

<style>
  aside {
    min-height: 0;
    min-width: 0;
    overflow: auto;
    padding: 1rem;
    border-left: 1px solid var(--rail-border);
    background: var(--panel);
    font-size: 0.8rem;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }
  h2,
  h3 {
    margin: 0;
    color: var(--heading);
  }
  h2 {
    font-size: 1rem;
    margin-bottom: 1.1rem;
  }
  h3 {
    font-size: 0.86rem;
  }
  p {
    margin: 0.45rem 0 0.65rem;
    color: var(--secondary);
  }
  .timer {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    color: var(--focus);
  }
  .date,
  .privacy {
    font-size: 0.75rem;
    color: var(--muted);
  }
  .warning {
    color: var(--error-text);
  }
  .latest {
    border-left: 2px solid var(--focus);
    padding-left: 0.5rem;
  }
  button {
    width: 100%;
    font-size: inherit;
    padding: 0.45rem 0.5rem;
  }
  .secondary {
    margin-top: 0.45rem;
  }
  .primary {
    background: var(--focus);
    color: var(--canvas);
    border-color: transparent;
    font-weight: 600;
  }
  .primary:hover:enabled {
    background: var(--focus);
    filter: brightness(1.1);
  }
  .links {
    border-top: 1px solid var(--divider);
    padding: 0.45rem 0;
  }
  .links button {
    display: flex;
    align-items: center;
    justify-content: space-between;
    text-align: left;
    gap: 0.25rem;
    background: transparent;
    border-color: transparent;
    padding-left: 0;
  }
  .links button:hover:enabled {
    background: var(--control-hover);
  }
  .links :global(.icon) {
    width: 0.8rem;
    height: 0.8rem;
    flex: none;
  }
  details {
    border-top: 1px solid var(--divider);
    padding: 0.65rem 0;
  }
  summary {
    cursor: pointer;
  }
  code {
    font-family: var(--code-font);
    font-size: 0.75rem;
  }
  .completion {
    position: absolute;
    top: 0.75rem;
    right: 0.75rem;
    z-index: 5;
    border: 1px solid var(--border);
    background: var(--panel);
    padding: 0.75rem;
    font-size: 0.8rem;
    box-shadow: 0 4px 12px var(--overlay-shadow);
    border-radius: 0.4rem;
  }
  .completion button {
    display: block;
    margin-top: 0.4rem;
  }
</style>
