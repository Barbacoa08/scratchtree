<script lang="ts">
  import {
    groupNameKey,
    MAX_GROUP_NAME_LENGTH,
    type NoteGroup,
  } from '../domain/notes';
  import { validNoteGroup } from '../domain/validation';
  import SearchChoiceDialog, {
    type SearchChoice,
  } from './SearchChoiceDialog.svelte';

  let {
    groups,
    itemIds,
    createOnly,
    pending,
    error,
    locked,
    onretry,
    onadd,
    oncreate,
    onclose,
  }: {
    groups: NoteGroup[];
    itemIds: string[];
    createOnly: boolean;
    pending: boolean;
    error: string;
    locked: boolean;
    onretry: () => void;
    onadd: (id: string) => void;
    oncreate: (name: string) => void;
    onclose: () => void;
  } = $props();

  const createKey = crypto.randomUUID();
  let query = $state('');
  const name = $derived(query.trim());
  const normalized = $derived(groupNameKey(name));
  const exists = $derived(
    groups.some((group) => groupNameKey(group.name) === normalized),
  );
  const choices = $derived.by(() => {
    const matches: SearchChoice[] = createOnly
      ? []
      : groups
          .filter((group) => groupNameKey(group.name).includes(normalized))
          .map((group) => {
            const added = itemIds.every((id) => group.itemIds.includes(id));
            return {
              key: group.id,
              label: group.name,
              path: added ? 'Already added' : undefined,
              disabled: added,
            };
          });
    if (!exists && validNoteGroup({ id: createKey, name, itemIds: [] }))
      matches.push({
        key: createKey,
        label: `Create “${name}”${createOnly ? '' : ' and add'}`,
      });
    return matches;
  });
</script>

<SearchChoiceDialog
  title={createOnly ? 'New group' : 'Add to group'}
  description={createOnly
    ? 'Name your new group.'
    : itemIds.length === 1
      ? 'Choose a group for this note.'
      : `Choose a group for ${itemIds.length} notes.`}
  searchLabel={createOnly ? 'Group name' : 'Find or create a group'}
  listLabel="Groups"
  emptyMessage={() =>
    createOnly
      ? exists
        ? 'That name is already in use.'
        : name
          ? 'Enter a valid group name.'
          : 'Enter a group name to create it.'
      : 'No matching groups.'}
  actionLabel={createOnly ? 'Create group' : 'Add to group'}
  inputType={createOnly ? 'text' : 'search'}
  maxlength={MAX_GROUP_NAME_LENGTH}
  destinations={choices}
  onquery={(value) => (query = value)}
  pendingLabel={createOnly ? 'Creating…' : 'Adding…'}
  retryLabel={createOnly ? 'Retry create' : 'Retry add'}
  {pending}
  {locked}
  {error}
  {onretry}
  onconfirm={(key) => (key === createKey ? oncreate(name) : onadd(key))}
  oncancel={onclose}
/>
