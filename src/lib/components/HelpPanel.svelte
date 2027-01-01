<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import { version } from '../../../package.json';
  import { diagnostics } from '../diagnostics/runtime';
  import {
    describe,
    eventCount,
    type Troubleshooting,
  } from '../diagnostics/model';
  import { diagnosticPages, type DiagnosticTarget } from './diagnostic-pages';
  import Icon from './Icon.svelte';
  import TroubleshootingNotice from './TroubleshootingNotice.svelte';
  let {
    footer,
    visible,
    blocked,
    onstorage,
    onaccount,
    onopen,
  }: {
    footer?: Snippet;
    visible: boolean;
    blocked: boolean;
    onstorage?: (source: HTMLButtonElement) => void;
    onaccount?: (source: HTMLButtonElement) => void;
    onopen: (source: HTMLElement, target: DiagnosticTarget) => void;
  } = $props();
  const d = diagnostics();
  let rail: HTMLElement, control: HTMLButtonElement;
  let remaining = $state(0),
    total = $state(0),
    latest = $state(''),
    problem = $state(false);
  let notice = $state.raw<Troubleshooting>();
  let deadline = 0;
  const running = $derived(remaining > 0);
  const saveAlert = $derived(
    problem
      ? 'This device couldn’t save diagnostic history or preferences.'
      : undefined,
  );
  export function status() {
    return { running, saveAlert };
  }
  function refresh() {
    const session = d.sessions.at(-1);
    if (deadline && !d.until && session && session.end === deadline)
      notice = session;
    if (!session || d.until || notice !== session) notice = undefined;
    deadline = d.until;
    remaining = deadline
      ? Math.max(1, Math.ceil((deadline - Date.now()) / 1000))
      : 0;
    total = session?.total ?? 0;
    const last = session?.events.at(-1);
    latest = last ? describe(last) : 'Waiting for activity…';
    problem = d.problem;
  }
  onMount(() => {
    d.prune();
    refresh();
    return d.subscribe(refresh);
  });
  $effect(() => {
    if (!running) return;
    const update = () => {
      if (d.until && Date.now() >= d.until) d.stop();
      else refresh();
    };
    const timer = setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  });
  $effect(() => {
    if (visible) {
      rail.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      d.prune();
    }
  });
  function toggle() {
    if (!running) {
      control.focus();
      d.start();
      return;
    }
    const entry = d.sessions.at(-1);
    d.stop();
    notice = undefined;
    if (entry) onopen(control, entry);
  }
</script>

<aside
  id="workspace-help"
  aria-label="Help & support"
  hidden={!visible}
  bind:this={rail}
>
  <div class="help-body">
    <h2>Help &amp; support</h2>
    <section>
      <div class="slot">
        {#if running}
          <div class="row">
            <strong>Troubleshooting</strong><time
              >{Math.floor(remaining / 60)}:{String(remaining % 60).padStart(
                2,
                '0',
              )}</time
            >
          </div>
          <small>{eventCount(total)} recorded</small>
          <p class="last" aria-live="polite">{latest}</p>
        {:else}
          <p>Start a session, then repeat the steps that caused the problem.</p>
          <small class="caption">Up to 15 minutes · Local only</small>
        {/if}
      </div>
      <button
        data-session-control
        class="primary"
        disabled={blocked}
        bind:this={control}
        onclick={toggle}
      >
        <span class:reserve={running} aria-hidden={running}
          >Start troubleshooting</span
        >
        {#if running}<span>Stop</span>{/if}
      </button>
    </section>
    {#if onstorage || onaccount}
      <div class="library destinations">
        <h3>Library</h3>
        {#if onstorage}
          <button
            aria-haspopup="dialog"
            disabled={blocked}
            onclick={(e) => onstorage?.(e.currentTarget)}
          >
            <Icon name="storage" /><span>View Storage</span><Icon
              name="chevron"
            />
          </button>
        {/if}
        {#if onaccount}
          <button
            aria-haspopup="dialog"
            disabled={blocked}
            onclick={(e) => onaccount?.(e.currentTarget)}
          >
            <Icon name="account" /><span>Account &amp; plan</span><Icon
              name="chevron"
            />
          </button>
        {/if}
      </div>
    {/if}
    <div class="privacy destinations">
      <h3>Privacy &amp; diagnostics</h3>
      {#each diagnosticPages as [label, icon]}
        <button
          aria-haspopup="dialog"
          disabled={blocked}
          onclick={(e) => onopen(e.currentTarget, label)}
        >
          <Icon name={icon} /><span>{label}</span><Icon name="chevron" />
        </button>
      {/each}
    </div>
    {#if saveAlert}<p role="alert">{saveAlert}</p>{/if}
  </div>
  {@render footer?.()}
  <small class="version">Scratchtree {version}</small>
</aside>
{#if notice}
  <TroubleshootingNotice
    {blocked}
    onexpire={() => (notice = undefined)}
    onreview={() => {
      if (notice) onopen(control, notice);
      notice = undefined;
    }}
  />
{/if}

<style>
  aside {
    min-width: 0;
    min-height: 0;
    overflow: auto;
    background: var(--panel);
    border-left: 1px solid var(--rail-border);
    padding: 0 1rem 1rem;
    font-size: 0.8rem;
    line-height: 1.45;
    overflow-wrap: anywhere;
    --gap: 0.75rem;
  }
  aside:not([hidden]) {
    display: flex;
    flex-direction: column;
  }
  .help-body {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 88px;
    overflow: auto;
    margin: 0 -1rem;
    padding: 1rem;
    scrollbar-width: thin;
    scroll-padding-block: 0.5rem;
  }
  .help-body > * {
    flex: none;
  }
  /* Soften clipped rows without obscuring keyboard focus or the footer. */
  .help-body:not(:focus-within) {
    mask-image: linear-gradient(
      transparent,
      black 1rem,
      black calc(100% - 1rem),
      transparent
    );
  }
  .privacy.destinations:last-child {
    margin-bottom: 0;
  }
  h2 {
    font-size: 1rem;
    color: var(--heading);
    margin: 0 0 1.1rem;
  }
  p {
    margin: 0;
    color: var(--secondary);
  }
  small {
    font-size: 0.75rem;
    color: var(--secondary);
    display: block;
    margin-top: 0.25rem;
  }
  section {
    container-type: inline-size;
  }
  .slot .row {
    flex-wrap: wrap;
    overflow-wrap: normal;
  }
  .slot {
    display: flex;
    flex-direction: column;
    height: 9.5em;
    overflow: auto;
    padding-bottom: 0.55rem;
  }
  @container (width < 13em) {
    .slot {
      height: 13em;
    }
  }
  .slot > * {
    flex: none;
  }
  .caption {
    margin-top: auto;
    text-align: center;
  }
  .last {
    border-left: 2px solid var(--focus);
    padding-left: 0.5rem;
    margin-top: 0.55rem;
  }
  time {
    color: var(--focus);
    font-variant-numeric: tabular-nums;
  }
  button {
    width: 100%;
    font-size: inherit;
  }
  .primary span {
    grid-area: 1/1;
  }
  .reserve {
    visibility: hidden;
  }
  .primary {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    place-items: center;
    padding: 0.45rem 0.15rem;
    background: var(--focus);
    color: var(--canvas);
    font-weight: 600;
    border-color: transparent;
  }
  .primary:hover:enabled {
    background: var(--focus);
    filter: brightness(1.12);
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.2rem;
  }
  .library.destinations {
    margin-bottom: 0.18rem;
  }
  .destinations {
    display: grid;
    gap: 0.375rem;
    margin: var(--gap) 0 1rem;
    padding-top: var(--gap);
    border-top: 1px solid var(--divider);
  }
  h3 {
    color: var(--heading);
    font-size: 0.875rem;
    margin: 0 0 0.2rem;
  }
  .destinations button {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    padding: 0.45rem 0.55rem;
    text-align: left;
    min-height: max(44px, 2.75rem);
    border-radius: 5px;
    font-weight: 500;
  }
  .destinations span {
    flex: 1;
  }
  .destinations :global(svg) {
    width: 1.06rem;
    height: 1.06rem;
    flex: none;
  }
  .destinations :global(svg:last-child) {
    width: 0.8rem;
    color: var(--secondary);
  }
  .version {
    flex: none;
    margin-top: 0;
    padding-top: 0.75rem;
    border-top: 1px solid var(--divider);
  }
  @media (max-height: 420px) {
    aside {
      padding-bottom: 6px;
    }
    .version {
      padding-top: 6px;
    }
  }
</style>
