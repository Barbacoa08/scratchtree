<script lang="ts">
  import type { Reading } from '../diagnostics/model';
  import { platform } from '../diagnostics/sentry';
  let { readings, today }: { readings: Reading[]; today: number } = $props();
  let days = $state(0);
  const latest = $derived(readings.find((r) => r.date === today));
  const earlier = $derived(readings.find((r) => r.date === today - days));
  const rows: {
    label: string;
    value: (r: Reading) => number | null | undefined;
    size?: boolean;
    total?: boolean;
  }[] = [
    { label: 'Total notes', value: (r) => r.notes + r.trash, total: true },
    { label: 'Saved notes', value: (r) => r.notes },
    { label: 'Notes in Trash', value: (r) => r.trash },
    {
      label: 'Disk space used',
      value: (r) => r.diskBytes,
      size: true,
      total: true,
    },
    { label: 'Saved notes', value: (r) => r.savedBytes, size: true },
    { label: 'Notes in Trash', value: (r) => r.trashBytes, size: true },
    {
      label: 'Estimated backup size',
      value: (r) => r.bytes,
      size: true,
      total: true,
    },
  ];
  function number(n: number, size = false) {
    if (!size) return n.toLocaleString();
    const i = Math.min(
      3,
      Math.max(0, Math.floor(Math.log2(Math.max(1, n)) / 10)),
    );
    return (
      (n / 1024 ** i).toLocaleString(undefined, { maximumFractionDigits: 1 }) +
      ' ' +
      ['B', 'KiB', 'MiB', 'GiB'][i]
    );
  }
</script>

<div class="period">
  <h3 tabindex="-1">Storage</h3>
  <div role="group" aria-label="Storage comparison period">
    {#each [0, 7, 30] as period}<button
        aria-pressed={days === period}
        onclick={() => (days = period)}
        >{period ? period + ' days ago' : 'Total'}</button
      >{/each}
  </div>
</div>
<table aria-label="Note counts and storage">
  <thead
    ><tr
      ><th scope="col">Measure</th><th scope="col">{days ? 'Change' : ''}</th
      ><th scope="col">Today</th></tr
    ></thead
  >
  <tbody>
    {#each rows as row}
      {@const current = latest && row.value(latest)}
      {@const before = earlier && row.value(earlier)}
      {@const diff =
        current == null || before == null ? null : current - before}
      <tr class:total={row.total}>
        <th scope="row">{row.label}</th>
        <td
          >{days
            ? diff === null
              ? '—'
              : (diff > 0 ? '+' : diff < 0 ? '−' : '') +
                number(Math.abs(diff), row.size)
            : ''}</td
        >
        <td>{current == null ? '—' : number(current, row.size)}</td>
      </tr>
    {/each}
  </tbody>
</table>
<p aria-live="polite">
  Note counts are exact. Storage sizes are estimates.
  {#if latest?.diskBytes == null}
    Disk usage is unavailable on this device.{/if}
  {#if days && !earlier}
    No totals were recorded {days} days ago.{/if}
</p>
<details>
  <summary>What counts?</summary>
  <p>
    Each note or tree counts once. Total notes includes saved notes and notes in
    Trash. Drafts are excluded.
  </p>
  <p>
    {platform() === 'web'
      ? 'Disk space is the browser’s estimate for this site.'
      : platform() === 'arch'
        ? 'Disk space estimates the app executable and accessible app data and caches. Desktop icons, launchers, and browser data stored elsewhere may be omitted.'
        : 'Disk space estimates the app bundle and accessible local data, including drafts, indexes, and caches.'}
    The two rows below it count the Markdown text in each group, which accounts for
    only part of that space.
  </p>
  <p>
    The estimated export includes Trash, drafts, recovery data, and metadata.
    Daily totals stay on this device for 90 days. A dash means a reading is
    unavailable.
  </p>
</details>

<style>
  .period {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.4rem;
  }
  [role='group'] {
    display: flex;
    gap: 0.15rem;
    background: var(--control-hover);
    padding: 0.18rem;
    border-radius: 6px;
  }
  .period button {
    font-size: 0.8rem;
    background: transparent;
    color: var(--foreground);
    padding: 0.3rem 0.55rem;
    border-color: transparent;
  }
  .period button[aria-pressed='true'] {
    background: var(--canvas);
    border-color: var(--border);
    box-shadow: 0 1px 3px #0002;
  }
  table {
    border-collapse: collapse;
    width: 100%;
    table-layout: fixed;
    font-size: 0.86rem;
    font-variant-numeric: tabular-nums;
    margin-top: 0.75rem;
  }
  th,
  td {
    text-align: right;
    padding: 0.42rem 0;
    font-weight: 400;
    overflow-wrap: anywhere;
  }
  th:first-child {
    text-align: left;
    width: 46%;
    padding-right: 0.3rem;
  }
  tr:not(.total) th[scope='row'] {
    padding-left: 0.9rem;
  }
  .total th,
  .total td:last-child {
    font-weight: 600;
  }
  td:nth-child(2),
  thead th {
    color: var(--secondary);
  }
  thead th {
    font-size: 0.76rem;
  }
  .total > * {
    padding-top: 0.75rem;
    border-top: 1px solid var(--divider);
  }
  tbody tr:last-child > * {
    border-bottom: 1px solid var(--divider);
    padding-bottom: 0.75rem;
  }
  @media (max-width: 460px) {
    table {
      font-size: 0.77rem;
    }
    .period button {
      padding-inline: 0.25rem;
      font-size: 0.75rem;
    }
  }
</style>
