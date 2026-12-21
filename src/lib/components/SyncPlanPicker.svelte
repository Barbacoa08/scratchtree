<script lang="ts">
  import { stagingOffers, type StagingOffer } from '../sync/staging-account';
  let {
    selected,
    onselect,
    disabled,
    expanded = $bindable(false),
    selectable,
    summary,
  }: {
    selected: StagingOffer | null;
    onselect: (id: StagingOffer) => void;
    disabled: boolean;
    expanded: boolean;
    selectable: boolean;
    summary: string;
  } = $props();
  const group = $props.id();
</script>

<details bind:open={expanded}>
  <summary>{summary}</summary>
  <table aria-label="Sync plans and pricing">
    <thead
      ><tr
        ><th scope="col">Plan</th><th scope="col">Monthly</th><th scope="col"
          >Yearly</th
        ></tr
      ></thead
    >
    <tbody>
      {#each ['Standard', 'Generous'] as name}
        <tr
          ><th scope="row">{name}</th>
          {#each stagingOffers.filter((plan) => plan.name === name) as choice (choice.id)}
            <td>
              {#if selectable}
                <label>
                  <input
                    type="radio"
                    name={group}
                    value={choice.id}
                    aria-label={choice.name +
                      ', ' +
                      choice.price +
                      ' ' +
                      choice.cadence}
                    {disabled}
                    checked={choice.id === selected}
                    onchange={() => onselect(choice.id)}
                  />
                  {choice.price}
                </label>
              {:else}{choice.price}{/if}
            </td>
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
  <p>
    Both plans include the same sync access. Generous adds optional support for
    Scratchtree.
  </p>
</details>

<style>
  details {
    border-block: 1px solid var(--line);
    padding-block: 0.8rem;
  }
  summary {
    color: var(--action);
    font-weight: 600;
    cursor: pointer;
    list-style: none;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  summary::after {
    content: '';
    width: 0.45rem;
    height: 0.45rem;
    border: solid currentColor;
    border-width: 0 2px 2px 0;
    transform: rotate(-45deg);
    margin-right: 0.45rem;
  }
  details[open] summary::after {
    transform: rotate(45deg);
  }
  table {
    width: 100%;
    border-spacing: 0;
    font-variant-numeric: tabular-nums;
    margin: 0.75rem 0;
    font-size: 0.9rem;
  }
  th,
  td {
    border-bottom: 1px solid var(--line);
    text-align: left;
    padding: 0.48rem 0.35rem;
  }
  th {
    font-weight: 600;
  }
  thead {
    background: var(--surface);
    color: var(--detail);
  }
  td:has(label) {
    padding: 0.2rem;
  }
  label {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.35rem;
    cursor: pointer;
    border-radius: 0.35rem;
    border: 1px solid transparent;
    padding: 0.4rem 0.25rem;
    font: inherit;
    letter-spacing: normal;
    text-transform: none;
    color: inherit;
  }
  label:has(:checked) {
    background: var(--surface);
    border-color: var(--action);
    color: var(--action);
  }
  label input[type='radio'] {
    appearance: auto;
    accent-color: var(--action);
    flex: none;
    width: 1rem;
    height: 1rem;
    min-height: 0;
    margin: 0;
    padding: 0;
    box-shadow: none;
  }
  p {
    font-size: 0.85rem;
    color: var(--detail);
  }
  @media (max-width: 390px) {
    th,
    td {
      padding-inline: 0.16rem;
    }
    table {
      font-size: 0.82rem;
    }
    label {
      gap: 0.2rem;
      padding-inline: 0.12rem;
    }
  }
</style>
