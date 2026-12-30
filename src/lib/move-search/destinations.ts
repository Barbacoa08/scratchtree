import type {
  SearchChoice,
  SearchChoiceList,
} from '../components/SearchChoiceDialog.svelte';
import { createHierarchyPresentation, itemLabel } from '../domain/hierarchy';
import type { Item, Location } from '../domain/notes';

export interface MoveDestination extends SearchChoice {
  path: string;
  location: Location;
}

export interface MoveDestinations extends SearchChoiceList<MoveDestination> {
  get(key: string): MoveDestination | undefined;
  matching(keys: readonly string[]): SearchChoiceList<MoveDestination>;
}

const roots = { live: 'Root', trash: 'Trash' } as const;

function lowerBound(length: number, before: (index: number) => boolean) {
  let start = 0;
  let end = length;
  while (start < end) {
    const midpoint = start + Math.floor((end - start) / 2);
    if (before(midpoint)) start = midpoint + 1;
    else end = midpoint;
  }
  return start;
}

/** Index the immutable saved order once. Read labels and paths only as needed. */
export function createMoveDestinationCatalog(
  items: readonly Item[],
  scopes: ReadonlyMap<string, Location['scope']>,
) {
  type Scope = Location['scope'];
  const scoped: Record<Scope, Item[]> = { live: [], trash: [] };
  for (const item of items) {
    const scope = scopes.get(item.id);
    if (!scope) throw new Error('Missing destination scope.');
    scoped[scope].push(item);
  }

  const ordered: (Item | Scope)[] = [];
  const positions = new Map<string, number>();
  const children = new Map<string, number[]>();
  const trees: Record<Scope, Item[]> = { live: [], trash: [] };
  for (const scope of ['live', 'trash'] as const) {
    positions.set(scope, ordered.length);
    ordered.push(scope);
    for (const item of scoped[scope]) {
      const position = ordered.length;
      positions.set(item.id, position);
      ordered.push(item);
      if (item.kind === 'tree') trees[scope].push(item);
      if (item.parentId !== null) {
        const siblings = children.get(item.parentId);
        if (siblings) siblings.push(position);
        else children.set(item.parentId, [position]);
      }
    }
  }

  const presentations: Partial<
    Record<Scope, ReturnType<typeof createHierarchyPresentation>>
  > = {};
  const rows = new Map<number, MoveDestination>();
  function rowAt(position: number): MoveDestination {
    const cached = rows.get(position);
    if (cached) return cached;
    const candidate = ordered[position];
    if (typeof candidate === 'string') {
      const row = {
        key: candidate,
        label: roots[candidate],
        path: '',
        location: { scope: candidate, itemId: null },
      };
      rows.set(position, row);
      return row;
    }
    const scope = scopes.get(candidate.id)!;
    const presentation = (presentations[scope] ??= createHierarchyPresentation(
      trees[scope],
      roots[scope],
    ));
    const row = {
      key: candidate.id,
      label: itemLabel(candidate),
      path: presentation.label(candidate.parentId).text,
      location: { scope, itemId: candidate.id },
    };
    rows.set(position, row);
    return row;
  }

  return {
    capture(ids: readonly string[]): MoveDestinations {
      const excluded = new Set<number>();
      const pending: number[] = [];
      for (const id of ids) {
        const position = positions.get(id);
        if (position !== undefined && !excluded.has(position)) {
          excluded.add(position);
          pending.push(position);
        }
      }
      for (let i = 0; i < pending.length; i++) {
        const item = ordered[pending[i]];
        if (typeof item === 'string') continue;
        for (const child of children.get(item.id) ?? []) {
          if (excluded.has(child)) continue;
          excluded.add(child);
          pending.push(child);
        }
      }
      pending.sort((a, b) => a - b);

      function eligiblePosition(key: string) {
        const position = positions.get(key);
        return position !== undefined && !excluded.has(position)
          ? position
          : undefined;
      }

      return {
        length: ordered.length - excluded.size,
        at(index) {
          // Skipping the first i exclusions gives exclusion i its visible rank.
          const skipped = lowerBound(
            pending.length,
            (i) => pending[i] - i <= index,
          );
          return rowAt(index + skipped);
        },
        indexOf(key) {
          const position = eligiblePosition(key);
          if (position === undefined) return -1;
          return (
            position - lowerBound(pending.length, (i) => pending[i] < position)
          );
        },
        get(key) {
          const position = eligiblePosition(key);
          return position === undefined ? undefined : rowAt(position);
        },
        matching(keys) {
          const matches: number[] = [];
          const ranks = new Map<string, number>();
          for (const key of keys) {
            const position = eligiblePosition(key);
            if (position === undefined) continue;
            ranks.set(key, matches.length);
            matches.push(position);
          }
          return {
            length: matches.length,
            at: (index) => rowAt(matches[index]),
            indexOf: (key) => ranks.get(key) ?? -1,
          };
        },
      };
    },
  };
}
