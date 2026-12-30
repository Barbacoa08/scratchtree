<script lang="ts">
  import type { Location } from '../domain/notes';
  import type { MoveDestinations } from '../move-search/destinations';
  import SearchChoiceDialog from './SearchChoiceDialog.svelte';
  let {
    destinations,
    searchDestinations,
    count,
    pending,
    error,
    locked,
    onconfirm,
    oncancel,
  }: {
    destinations: MoveDestinations;
    searchDestinations: (
      query: string,
      signal: AbortSignal,
    ) => Promise<string[] | null>;
    count: number;
    pending: boolean;
    error: string;
    locked: boolean;
    onconfirm: (location: Location) => void;
    oncancel: () => void;
  } = $props();

  async function search(query: string, signal: AbortSignal) {
    const ids = await searchDestinations(query, signal);
    signal.throwIfAborted();
    return ids ? destinations.matching(ids) : destinations;
  }
</script>

<SearchChoiceDialog
  title="Move notes"
  description={`Choose a destination for ${count} ${count === 1 ? 'note' : 'notes'}. Independently deleted descendants stay in Trash when their parent moves to Root.`}
  searchLabel="Search destinations"
  searchId="move-search"
  listLabel="Destination"
  emptyMessage="No matching destinations."
  searchFailure="Destination search failed. Type again to retry."
  actionLabel="Move"
  pendingLabel="Moving…"
  retryLabel="Retry move"
  {destinations}
  searchDestinations={search}
  {pending}
  {error}
  {locked}
  onconfirm={(key) => {
    const destination = destinations.get(key);
    if (destination) onconfirm(destination.location);
  }}
  {oncancel}
/>
