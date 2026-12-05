<script lang="ts">
  import type { Location } from '../domain/notes';
  import SearchChoiceDialog from './SearchChoiceDialog.svelte';

  export type MoveDestination = {
    key: string;
    label: string;
    path: string;
    location: Location;
  };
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
    destinations: MoveDestination[];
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

  const byId = $derived(new Map(destinations.map((row) => [row.key, row])));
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
  {searchDestinations}
  {pending}
  {error}
  {locked}
  onconfirm={(key) => {
    const destination = byId.get(key);
    if (destination) onconfirm(destination.location);
  }}
  {oncancel}
/>
