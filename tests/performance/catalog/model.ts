import type { Item, Location } from '../../../src/lib/domain/notes';
import { composeKey } from '../../../src/lib/domain/hierarchy';
import type { CaptureItem } from '../../../src/lib/platform/workspace';
import type { MoveDestinations } from '../../../src/lib/move-search/destinations';
import type { Command, Receipt } from '../../../src/lib/catalog/database';
import type {
  CatalogSession,
  CatalogPage,
} from '../../../src/lib/catalog/session';
import { CatalogSearch } from '../../../src/lib/catalog/search';
import { CatalogMove } from '../../../src/lib/catalog/catalog-move';

export interface CatalogState {
  page: CatalogPage;
  query: string;
  results: {
    total: number;
    matches: { item: Item; lineIndex: number }[];
  } | null;
  pending: CaptureItem | null;
  error: string;
  refreshFailed?: boolean;
  roots: Item[];
  destinations: MoveDestinations | null;
  indexed: boolean;
}
const width = 12;
function feedbackPaint() {
  // The write starts immediately. Give the pending card a paint opportunity
  // before replacing a distant page with a batch of rich Markdown.
  return new Promise<void>((resolve) => {
    let frame: number;
    const fallback = setTimeout(() => {
      cancelAnimationFrame(frame);
      resolve();
    }, 80);
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        clearTimeout(fallback);
        // Keep layout for the replacement page out of this paint.
        setTimeout(resolve, 0);
      });
    });
  });
}
const root: Location = { scope: 'live', itemId: null };
type Listener = (state: CatalogState) => void;

export class CatalogModel {
  private listeners = new Set<Listener>();
  private reader = 0;
  private checkpoint?: Promise<void>;
  private draftGeneration = 0;
  private moving = '';
  private index: CatalogSearch;
  private choices: CatalogMove;
  private building = false;
  private readySearch = false;
  private readyMove = false;
  private buildingSearch: Receipt[] = [];
  private buildingMove: Receipt[] = [];
  busy = false;
  timings = { reserved: 0, committed: 0, ready: 0, query: 0, hydrated: 0 };
  private constructor(
    readonly session: CatalogSession,
    public state: CatalogState,
  ) {
    this.index = new CatalogSearch(session.db);
    this.choices = new CatalogMove(session.db);
  }
  static async open(session: CatalogSession) {
    const page = await session.read(root, 0, width);
    if (page.total > width) throw Error('Pilot requires a small Root.');
    return new CatalogModel(session, {
      page,
      roots: page.items.filter((i) => i.kind === 'tree' && !i.done),
      query: '',
      results: null,
      pending: null,
      error: session.interrupted
        ? 'Interrupted input is available for recovery.'
        : '',
      destinations: null,
      indexed: false,
    });
  }
  async build() {
    if (this.building || this.busy) throw Error('Another operation is active.');
    this.building = true;
    this.readySearch = false;
    this.readyMove = false;
    this.patch({ indexed: false });
    const start = this.session.bound;
    const search = async () => {
      await this.index.build(start);
      for (const receipt of this.buildingSearch)
        await this.index.update(receipt);
      this.readySearch = true;
    };
    const move = async () => {
      const revision = await this.choices.build(start);
      for (const receipt of this.buildingMove)
        if (receipt.result.revision > revision)
          await this.choices.update(receipt);
      this.readyMove = true;
    };
    try {
      const checks = await Promise.allSettled([search(), move()]);
      for (const check of checks)
        if (check.status === 'rejected') throw check.reason;
      if (!this.readyMove || !this.readySearch)
        throw Error('Read indexes invalidated.');
      this.patch({ indexed: true });
    } finally {
      this.buildingSearch = [];
      this.buildingMove = [];
      this.building = false;
    }
  }
  private async refreshIndexes(receipt: Receipt) {
    if (!this.state.indexed && !this.building) return;
    if (!this.readySearch) this.buildingSearch.push(receipt);
    if (!this.readyMove) this.buildingMove.push(receipt);
    await Promise.all([
      this.readySearch ? this.index.update(receipt) : undefined,
      this.readyMove ? this.choices.update(receipt) : undefined,
    ]);
  }
  close() {
    this.index.close();
  }
  subscribe(listener: Listener) {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private patch(patch: Partial<CatalogState>) {
    this.state = { ...this.state, ...patch };
    for (const f of this.listeners) f(this.state);
  }
  private free() {
    if (this.busy || this.state.error)
      throw Error('Finish saving or reopen this catalog first.');
  }
  async checkpointComposer(key: string, markdown: string) {
    this.free();
    const page = this.state.page;
    if (composeKey(page.location) !== key) throw Error('Composer changed.');
    const prior = page.drafts.find((d) => d.key === key);
    if ((prior?.markdown ?? '') === markdown) return;
    const draft = {
      key,
      markdown,
      revision: (prior?.revision ?? 0) + 1,
      updatedAt: Date.now(),
    };
    this.busy = true;
    // Drafts supersede older page reads, but do not change saved-source
    // results. Serialize hydration with the checkpoint's revision update.
    ++this.draftGeneration;
    try {
      this.checkpoint = this.session.checkpoint(draft);
      await this.checkpoint;
      this.patch({
        page: {
          ...page,
          bound: this.session.bound,
          drafts: [...page.drafts.filter((d) => d.key !== key), draft],
        },
      });
    } finally {
      this.checkpoint = undefined;
      this.busy = false;
    }
  }
  private async load(
    location: Location,
    start: number,
    current?: () => boolean,
  ) {
    this.free();
    const token = ++this.reader;
    const generation = this.draftGeneration;
    const page = await this.session.read(location, start, width);
    if (
      token === this.reader &&
      generation === this.draftGeneration &&
      (!current || current())
    )
      this.patch({ page, query: '', results: null });
  }
  navigate(location: Location, current?: () => boolean) {
    return this.load(location, 0, current);
  }
  scroll(start: number) {
    return this.load(this.state.page.location, start);
  }
  private draft(key: string) {
    const revision =
      this.state.page.drafts.find((d) => d.key === key)?.revision ?? 0;
    return { key, revision };
  }
  private position(id: string) {
    const pos = this.state.page.order.indexOf(id);
    if (pos < 0) throw Error('Expected item in current order.');
    return pos;
  }
  private async write(command: Command) {
    this.free();
    this.busy = true;
    ++this.reader;
    const change = command.change;
    const { page, query } = this.state;
    let committed = false;
    try {
      if (change.kind === 'capture') this.patch({ pending: change.request });
      const feedback = change.kind === 'capture' ? feedbackPaint() : undefined;
      if (change.kind === 'capture' || change.kind === 'edit') {
        await this.session.reserve(command);
        this.timings.reserved = performance.now();
      }
      const receipt = await this.session.commit(command);
      committed = true;
      this.timings.committed = performance.now();
      const start =
        change.kind === 'capture'
          ? Math.max(0, page.total + 1 - width)
          : Math.min(page.start, Math.max(0, page.total - 1));
      const [fresh] = await Promise.all([
        this.session.read(page.location, start, width),
        feedback,
        this.refreshIndexes(receipt).catch(() => {
          // The database has committed. Never represent an index failure as a failed save.
          this.readySearch = this.readyMove = false;
          this.patch({ indexed: false });
        }),
      ]);
      const roots =
        page.location.itemId === null && page.location.scope === 'live'
          ? fresh.items.filter((i) => i.kind === 'tree' && !i.done)
          : this.state.roots;
      this.patch({
        page: fresh,
        pending: null,
        roots,
        destinations: null,
        results: null,
        query: '',
      });
      this.moving = '';
      this.timings.ready = performance.now();
    } catch (e) {
      if (committed) {
        this.patch({
          pending: null,
          indexed: false,
          refreshFailed: true,
          error: 'Saved locally. Reopen to refresh the displayed notes.',
        });
        return;
      }
      this.patch({ pending: null, error: String(e) });
      throw e;
    } finally {
      this.busy = false;
    }
    if (query && change.kind !== 'capture') await this.search(query);
  }
  submit(markdown: string) {
    const location = this.state.page.location;
    return this.write(
      this.session.command({
        kind: 'capture',
        request: {
          id: crypto.randomUUID(),
          markdown,
          location,
          draft: this.draft(composeKey(location)),
        },
      }),
    );
  }
  private async version(id: string) {
    this.free();
    this.position(id);
    const page = this.state.page;
    const { version } = await this.session.header(id);
    if (page !== this.state.page) throw Error('Changed page.');
    return version;
  }
  async edit(id: string, markdown: string) {
    const version = await this.version(id);
    await this.write(
      this.session.command({
        kind: 'edit',
        id,
        markdown,
        version,
        draft: this.draft(id),
      }),
    );
  }
  async done(id: string) {
    const version = await this.version(id);
    const item = this.state.page.items.find((i) => i.id === id);
    if (!item) throw Error('Expected mounted note.');
    await this.write(
      this.session.command({ kind: 'done', id, version, done: !item.done }),
    );
  }
  trash(id: string) {
    return this.write(
      this.session.command({
        kind: 'trash',
        id,
        location: this.state.page.location,
        position: this.position(id),
      }),
    );
  }
  async openMove(id: string) {
    this.free();
    this.position(id);
    if (!this.state.indexed) throw Error('Preparing destinations.');
    const destinations = this.choices.capture(id);
    this.moving = id;
    this.patch({ destinations });
  }
  closeMove() {
    this.moving = '';
    this.patch({ destinations: null });
  }
  move(destination: Location) {
    const id = this.moving;
    return this.write(
      this.session.command({
        kind: 'move',
        id,
        location: this.state.page.location,
        position: this.position(id),
        destination,
      }),
    );
  }
  async moveQuery(query: string, signal: AbortSignal) {
    const captured = this.state.destinations;
    if (!captured || !query.trim() || signal.aborted) return null;
    try {
      const { bound, excluded } = this.choices.searchBinding(captured);
      const ids = await this.index.moveQuery(query, bound, excluded, signal);
      return !signal.aborted && captured === this.state.destinations
        ? ids
        : null;
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    }
  }
  async search(query: string) {
    if (this.checkpoint) await this.checkpoint;
    this.free();
    const token = ++this.reader;
    this.patch({ query, results: null });
    if (!query.trim()) return;
    if (!this.state.indexed) throw Error('Index not ready.');
    const { total, matches } = await this.index.query(
      query,
      this.state.page.location.scope,
    );
    this.timings.query = performance.now();
    if (this.checkpoint) await this.checkpoint;
    if (token !== this.reader) return;
    const items = await this.session.lookup(matches.map((m) => m.id));
    if (token !== this.reader) return;
    this.timings.hydrated = performance.now();
    this.patch({
      results: {
        total,
        matches: matches.map(({ lineIndex }, i) => ({
          lineIndex,
          item: items[i],
        })),
      },
    });
  }
}
