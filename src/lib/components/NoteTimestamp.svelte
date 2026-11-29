<script lang="ts">
  import { timestampPresentation } from '../domain/timestamps';

  let { timestamp }: { timestamp: number } = $props();
  let available = $state(0);
  let preferred = $state(0);
  let numericWidth = $state(0);
  let updated = $derived(timestampPresentation(timestamp));
  let useNumeric = $derived(available > 0 && preferred > available);
</script>

{#snippet label(value: ReturnType<typeof timestampPresentation>)}
  {#if value.lines}
    <span class="timestamp-inline">{value.label}</span>
    <span class="timestamp-stacked">
      <span>{value.lines.date}</span>
      <span>{value.lines.time}</span>
    </span>
  {:else}
    {value.label}
  {/if}
{/snippet}

<time
  datetime={updated.datetime}
  title={updated.label}
  bind:clientWidth={available}
>
  {#if updated.lines}
    <!-- Keep the preferred label measurable across resize and locale changes. -->
    <span
      class="preferred"
      class:oversize={useNumeric}
      aria-hidden={useNumeric}
      bind:offsetWidth={preferred}
    >
      {@render label(updated)}
    </span>
    {#if useNumeric}
      <span
        class="numeric"
        bind:offsetWidth={numericWidth}
        style:--fit={numericWidth > available && available > 0
          ? available / numericWidth
          : 1}
        >{@render label(timestampPresentation(timestamp, 'numeric'))}</span
      >
    {/if}
  {:else}
    {updated.label}
  {/if}
</time>

<style>
  time {
    position: relative;
    width: 100%;
    overflow: hidden;
  }
  .preferred {
    display: block;
    width: max-content;
    margin-left: auto;
  }
  .oversize {
    visibility: hidden;
  }
  .numeric {
    position: absolute;
    top: 0;
    right: 0;
    width: max-content;
    transform: scaleX(var(--fit));
    transform-origin: right;
  }
</style>
