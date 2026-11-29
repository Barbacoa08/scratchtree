import { scopeIndex } from './hierarchy';
import type { Item, Location } from './notes';
import { SidebarSearchIndex } from './sidebar-search';

/** The controller supplies immutable repository snapshots. A move of a parent
 * can change every descendant's scope without changing its own source. */
export class ScopedNoteSearch {
  private index = new SidebarSearchIndex();
  private source?: readonly Item[];
  private scope?: Location['scope'];
  private eligible: Item[] = [];

  search(items: readonly Item[], scope: Location['scope'], query: string) {
    if (items !== this.source || this.scope !== scope) {
      const scopes = scopeIndex(items);
      this.eligible = items.filter((item) => scopes.get(item.id) === scope);
      this.source = items;
      this.scope = scope;
    }
    return this.index.search(this.eligible, query);
  }
}
