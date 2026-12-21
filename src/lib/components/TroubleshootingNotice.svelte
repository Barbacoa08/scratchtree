<script lang="ts">
  import { onMount } from 'svelte';
  let {
    blocked,
    onexpire,
    onreview,
  }: { blocked: boolean; onexpire: () => void; onreview: () => void } =
    $props();
  let hovered = $state(false),
    focused = $state(false),
    hidden = $state(true);
  let remaining = 8000;
  onMount(() => {
    const update = () => (hidden = document.hidden);
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  });
  $effect(() => {
    if (hovered || focused || hidden || blocked) return;
    const start = performance.now();
    const t = setTimeout(onexpire, remaining);
    return () => {
      clearTimeout(t);
      remaining = Math.max(0, remaining - (performance.now() - start));
    };
  });
</script>

<section
  aria-label="Troubleshooting ended"
  onpointerenter={() => (hovered = true)}
  onpointerleave={() => (hovered = false)}
  onfocusin={() => (focused = true)}
  onfocusout={(e) =>
    (focused =
      e.relatedTarget instanceof Node &&
      e.currentTarget.contains(e.relatedTarget))}
>
  <strong role="status">Troubleshooting ended</strong>
  <button aria-label="Dismiss notification" onclick={onexpire}>×</button>
  <span>15 minutes elapsed</span>
  <button disabled={blocked} onclick={onreview}>Review results</button>
</section>

<style>
  section {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 0.4rem;
    align-items: center;
    position: fixed;
    z-index: 30;
    top: 3rem;
    right: 1rem;
    max-width: calc(100vw - 2rem);
    background: var(--panel);
    padding: 0.7rem;
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    font-size: 0.82rem;
    box-shadow: 0 6px 20px #0002;
  }
  strong {
    grid-area: 1/1/2/3;
    padding-right: 2rem;
  }
  button {
    color: var(--focus);
    background: transparent;
    border-color: transparent;
    padding: 0.25rem;
  }
  button:first-of-type {
    grid-area: 1/2;
    justify-self: end;
    font-size: 1.1rem;
    color: var(--secondary);
  }
  span {
    font-size: 0.75rem;
    color: var(--secondary);
  }
</style>
