import type { Location } from '../domain/notes';
import type { SidebarSearchMatch } from '../domain/sidebar-search';
import type { MoveDestinations } from '../move-search/destinations';

export interface WorkspaceSearchResults {
  total: number;
  matches: SidebarSearchMatch[];
}

export interface IndexedMoveChoices {
  destinations: MoveDestinations;
  search(query: string, signal: AbortSignal): Promise<string[] | null>;
}

/** Optional search and destination reads for a repository with windowed views. */
export interface WorkspaceIndex {
  search(
    query: string,
    scope: Location['scope'],
    revision: number,
    signal?: AbortSignal,
  ): Promise<WorkspaceSearchResults>;
  openMove(
    ids: readonly string[],
    revision: number,
  ): Promise<IndexedMoveChoices>;
  dispose(): void;
}
