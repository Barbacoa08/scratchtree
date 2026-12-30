import type { Location } from '../domain/notes';
import type {
  IndexedMoveChoices,
  WorkspaceIndex,
  WorkspaceSearchResults,
} from '../workspace/workspace-index';
import { CatalogMove } from './catalog-move';
import type { CatalogDatabase, Receipt, SnapshotHeader } from './database';
import { CatalogSearch } from './search';
import type { CatalogSession } from './session';

export class CatalogWorkspaceIndex implements WorkspaceIndex {
  #search: CatalogSearch;
  #move?: CatalogMove;
  #disposed = false;
  #sequence?: number;
  #pending?: Promise<void>;

  constructor(private readonly session: CatalogSession) {
    this.#search = new CatalogSearch(session.db);
    this.#move = new CatalogMove(session.db);
  }

  structureHeaders(db: CatalogDatabase, bound: SnapshotHeader) {
    return this.#move?.structureHeaders(db, bound);
  }

  build(): Promise<void> {
    this.#checkOpen();
    if (this.#pending) return this.#pending;
    if (this.#sequence !== this.session.bound.sequence)
      return this.#schedule(() => this.#initialize());
    if (this.#search.ready) return Promise.resolve();
    return this.#schedule(async () => {
      // Move's verified metadata and captured destinations survive worker loss.
      await this.#search.build(this.session.bound);
      this.#checkOpen();
      if (this.#sequence !== this.session.bound.sequence) await this.#catchUp();
    });
  }

  async update(receipt: Receipt): Promise<void> {
    if (this.#disposed) return;
    // The saved operation can acknowledge as soon as maintenance is queued.
    // Search and Move wait for the indexes to reach their captured revision.
    void this.#schedule(async () => {
      const current = this.session.bound;
      if (this.#sequence === current.sequence) return;
      if (
        receipt.command.change.kind === 'structure' &&
        receipt.command.change.intent.kind === 'purgeItem'
      )
        return this.#initialize();
      if (this.#sequence === undefined || !this.#search.ready)
        return this.#initialize();
      if (
        this.#sequence + 1 === receipt.sequence &&
        receipt.sequence === current.sequence
      ) {
        try {
          await this.#applyBoth(
            this.#search.update(receipt),
            this.#moveIndex().update(receipt),
          );
          this.#sequence = receipt.sequence;
          return;
        } catch {
          // Newer writes can supersede the single-receipt fast path.
        }
      }
      await this.#catchUp();
    });
  }

  // Durations let the disposable browser run distinguish worker time,
  // reading exact source, and the time left for rendering the cards.
  lastSearch?: { ready: number; query: number; lookup: number };
  async search(
    query: string,
    scope: Location['scope'],
    revision: number,
    signal?: AbortSignal,
  ): Promise<WorkspaceSearchResults> {
    const start = performance.now();
    signal?.throwIfAborted();
    await this.#atRevision(revision);
    signal?.throwIfAborted();
    const ready = performance.now();
    const { total, matches } = await this.#search.query(query, scope);
    const queried = performance.now();
    const items = await this.#lookupAtRevision(
      matches.map(({ id }) => id),
      revision,
      signal,
    );
    this.lastSearch = {
      ready: ready - start,
      query: queried - ready,
      lookup: performance.now() - queried,
    };
    return {
      total,
      matches: matches.map(({ lineIndex }, i) => ({
        lineIndex,
        item: items[i],
      })),
    };
  }

  async openMove(
    ids: readonly string[],
    revision: number,
  ): Promise<IndexedMoveChoices> {
    const selection = [...ids];
    await this.#atRevision(revision);
    await this.#lookupAtRevision([], revision);
    const destinations = this.#moveIndex().capture(selection, revision);
    return {
      destinations,
      search: async (query, signal) => {
        signal.throwIfAborted();
        this.#checkRevision(revision);
        if (!query.trim()) return null;
        if (!this.#search.ready) {
          await this.#atRevision(revision);
          signal.throwIfAborted();
        }
        const { bound, excluded } =
          this.#moveIndex().searchBinding(destinations);
        const matches = await this.#search.moveQuery(
          query,
          bound,
          excluded,
          signal,
        );
        signal.throwIfAborted();
        this.#checkRevision(revision);
        return matches;
      },
    };
  }

  dispose(): void {
    this.#disposed = true;
    this.#move = undefined;
    this.#search.close();
  }

  #checkOpen() {
    if (this.#disposed) throw Error('The catalog index is closed.');
  }

  #moveIndex() {
    if (!this.#move) throw Error('The catalog index is closed.');
    return this.#move;
  }

  #checkRevision(revision: number) {
    this.#checkOpen();
    if (this.session.bound.sequence !== revision)
      throw Error('The catalog changed during the index request.');
  }

  async #lookupAtRevision(
    ids: readonly string[],
    revision: number,
    signal?: AbortSignal,
  ) {
    while (true) {
      this.#checkRevision(revision);
      signal?.throwIfAborted();
      const generation = this.session.bound.revision;
      try {
        const items = await this.session.lookup(ids, 'display');
        this.#checkRevision(revision);
        signal?.throwIfAborted();
        return items;
      } catch (error) {
        this.#checkRevision(revision);
        signal?.throwIfAborted();
        // A draft checkpoint changes the storage generation but leaves saved
        // search matches and destinations at the same content revision.
        if (generation === this.session.bound.revision) throw error;
      }
    }
  }

  async #atRevision(revision: number) {
    this.#checkRevision(revision);
    await this.build();
    this.#checkRevision(revision);
    if (this.#sequence !== revision || !this.#search.ready)
      throw Error('The catalog index is stale.');
  }

  #schedule(work: () => Promise<void>) {
    const previous = this.#pending?.catch(() => {});
    const pending = (previous ?? Promise.resolve()).then(() => {
      this.#checkOpen();
      return work();
    });
    this.#pending = pending;
    const settled = () => {
      if (this.#pending === pending) this.#pending = undefined;
    };
    void pending.then(settled, settled);
    return pending;
  }

  async #applyBoth<Search, Move>(search: Promise<Search>, move: Promise<Move>) {
    const [searchResult, moveResult] = await Promise.allSettled([search, move]);
    if (searchResult.status === 'rejected') throw searchResult.reason;
    if (moveResult.status === 'rejected') throw moveResult.reason;
    return [searchResult.value, moveResult.value] as const;
  }

  async #initialize() {
    this.#sequence = undefined;
    const bound = this.session.bound;
    await this.#applyBoth(
      this.#search.build(bound),
      this.#moveIndex().build(bound),
    );
    this.#checkOpen();
    if (bound.sequence === this.session.bound.sequence)
      this.#sequence = bound.sequence;
    else await this.#catchUp();
  }

  async #catchUp() {
    this.#sequence = undefined;
    while (true) {
      this.#checkOpen();
      const bound = this.session.bound;
      const [search, move] = await this.#applyBoth(
        this.#search.catchUp(bound),
        this.#moveIndex().catchUp(bound),
      );
      this.#checkOpen();
      const { sequence } = this.session.bound;
      if (search.sequence === sequence && move.sequence === sequence) {
        this.#sequence = sequence;
        return;
      }
      if (search.sequence > sequence || move.sequence > sequence)
        throw Error('Another session changed the catalog.');
    }
  }
}
