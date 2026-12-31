import { scopeIndex } from '../domain/hierarchy';
import { plainMarkdown, words } from '../domain/sidebar-search';
import { SidebarSearchVocabulary } from '../domain/sidebar-search-vocabulary';
import type { Header } from './database';
import type { SearchResult, SearchScope } from './search-protocol';

// The source ceiling is 1 MiB, so a note cannot have 2 MiB of line breaks.
const lineStride = 2 ** 21;
const comparedLineBreak = /\r\n|\r|\n/;
const visibleLimit = 50;
const incrementalLimit = 128;

/** Keep singleton title words and lines out of Set allocations. */
class Members<T> {
  #one?: T;
  #many?: Set<T>;

  get size(): number {
    return this.#many?.size ?? Number(this.#one !== undefined);
  }

  add(value: T): void {
    if (this.#many) this.#many.add(value);
    else if (this.#one === undefined) this.#one = value;
    else if (this.#one !== value) {
      this.#many = new Set([this.#one, value]);
      this.#one = undefined;
    }
  }

  delete(value: T): void {
    if (this.#many) {
      this.#many.delete(value);
      if (this.#many.size <= 1) {
        this.#one = this.#many.values().next().value;
        this.#many = undefined;
      }
    } else if (this.#one === value) this.#one = undefined;
  }

  visit(callback: (value: T) => void): void {
    if (this.#many) this.#many.forEach(callback);
    else if (this.#one !== undefined) callback(this.#one);
  }
}

interface Term {
  text: string;
  ordinal: number;
  lines: Members<Line>;
}
interface Line {
  signature: string;
  terms: Term[];
  positions: Members<number>;
}
interface Note {
  id: string;
  parentId: string | null;
  kind: Header['kind'];
  deletedAt: number | null;
  updatedAt: number;
  slot: number;
  lines: Array<Line | undefined>;
}
export interface SearchRow {
  header: Header;
  markdown?: string;
}

function byTime(a: Note, b: Note): number {
  return b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The index owns normalized term sets and line positions, plus bounded reuse of raw lines. */
export class CatalogSearchIndex {
  #notes = new Map<string, Note>();
  #slots: Note[] = [];
  #ranked: Note[] = [];
  #children = new Map<string, Set<Note>>();
  #vocabulary = new SidebarSearchVocabulary<Term>();
  #terms = new Map<string, Term>();
  #nextTerm = 0;
  #lines = new Map<string, Line>();
  #repeatedLines = new Map<string, Line>();
  #hits = new Int32Array();
  // Keep scope beside the dense hit counters. Broad terms can touch nearly
  // every slot, even though only the highest-ranked 50 need a Note object.
  #scopes: SearchScope[] = [];

  get size(): number {
    return this.#notes.size;
  }

  /** Apply atomic rows to a candidate, deferring scope and ranking until publish. */
  load(rows: readonly SearchRow[]): void {
    for (const row of rows) this.#upsert(row);
  }

  finish(): void {
    const scopes = scopeIndex(this.#slots);
    this.#scopes = this.#slots.map((note) => scopes.get(note.id)!);
    this.#ranked = this.#slots.toSorted(byTime);
  }

  update(rows: readonly SearchRow[]): void {
    const changed: Note[] = [];
    const scopeRoots: Note[] = [];
    for (const row of rows) {
      const previous = this.#notes.get(row.header.id);
      const orderChanged =
        !previous || previous.updatedAt !== row.header.updatedAt;
      const scopeChanged =
        !previous ||
        previous.parentId !== row.header.parentId ||
        previous.deletedAt !== row.header.deletedAt;
      const note = this.#upsert(row);
      if (orderChanged) changed.push(note);
      if (scopeChanged) scopeRoots.push(note);
    }
    // Limit repeated ancestry walks and array splices for large ranges.
    // A completion-only batch changes rank without invalidating any scopes.
    if (scopeRoots.length > incrementalLimit) return this.finish();
    for (const root of scopeRoots) this.#refreshScope(root);
    if (changed.length > incrementalLimit) {
      this.#ranked = this.#slots.toSorted(byTime);
      return;
    }
    for (const note of changed) {
      const index = this.#ranked.indexOf(note);
      if (index !== -1) this.#ranked.splice(index, 1);
    }
    for (const note of changed) {
      let start = 0;
      let end = this.#ranked.length;
      while (start < end) {
        const middle = (start + end) >>> 1;
        if (byTime(this.#ranked[middle], note) < 0) start = middle + 1;
        else end = middle;
      }
      this.#ranked.splice(start, 0, note);
    }
  }

  query(text: string, scope: SearchScope): SearchResult {
    const query = [...new Set(words(plainMarkdown(text)))];
    if (!query.length) return { total: 0, matches: [] };
    const groups = query
      .map((word) => {
        const terms = new Set<Term>();
        this.#vocabulary.prefix(word)?.visit((term) => terms.add(term));
        if (/^.{4}/u.test(word)) {
          for (const term of this.#vocabulary.oneEdit(word)) terms.add(term);
        }
        let size = 0;
        for (const term of terms) size += term.lines.size;
        return { terms, size };
      })
      .sort((a, b) => a.size - b.size);
    if (groups[0].size === 0) return { total: 0, matches: [] };
    if (this.#hits.length < this.#slots.length)
      this.#hits = new Int32Array(this.#slots.length + 512);
    const found: Note[] = [];
    const sparseLimit = Math.max(
      visibleLimit,
      Math.floor(this.#slots.length / 16),
    );
    let total = 0;
    const others = groups.slice(1);
    const visited = others.length ? new Set<Line>() : undefined;
    const record = (position: number) => {
      const slot = Math.floor(position / lineStride);
      if (this.#scopes[slot] !== scope) return;
      const line = (position % lineStride) + 1;
      const previous = this.#hits[slot];
      if (previous === 0 && ++total <= sparseLimit)
        found.push(this.#slots[slot]);
      if (!previous || line < previous) this.#hits[slot] = line;
    };
    const match = (line: Line) => {
      if (visited?.has(line)) return;
      visited?.add(line);
      if (
        others.length &&
        !others.every(({ terms }) => line.terms.some((term) => terms.has(term)))
      )
        return;
      line.positions.visit(record);
    };
    try {
      for (const term of groups[0].terms) term.lines.visit(match);
      const ranked = total <= sparseLimit ? found.sort(byTime) : this.#ranked;
      const matches: SearchResult['matches'] = [];
      for (const note of ranked) {
        const line = this.#hits[note.slot];
        if (!line) continue;
        matches.push({ id: note.id, lineIndex: line - 1 });
        if (matches.length === visibleLimit) break;
      }
      return { total, matches };
    } finally {
      if (total > sparseLimit) this.#hits.fill(0);
      else for (const note of found) this.#hits[note.slot] = 0;
    }
  }

  #upsert({ header, markdown }: SearchRow): Note {
    const existing = this.#notes.get(header.id);
    const { id, parentId, kind, deletedAt, updatedAt } = header;
    const note =
      existing ??
      ({
        id,
        parentId,
        kind,
        deletedAt,
        updatedAt,
        slot: this.#slots.length,
        lines: [],
      } satisfies Note);
    if (!existing) {
      if (markdown === undefined) throw Error('Search source is missing.');
      this.#notes.set(id, note);
      this.#slots.push(note);
    }
    if (existing?.parentId !== parentId) {
      const oldParent = existing?.parentId;
      if (oldParent != null) {
        const siblings = this.#children.get(oldParent)!;
        siblings.delete(note);
        if (!siblings.size) this.#children.delete(oldParent);
      }
      if (parentId !== null) {
        const children = this.#children.get(parentId) ?? new Set<Note>();
        children.add(note);
        this.#children.set(parentId, children);
      }
    }
    Object.assign(note, { parentId, kind, deletedAt, updatedAt });
    if (markdown !== undefined) this.#replaceLines(note, markdown);
    return note;
  }

  #refreshScope(root: Note): void {
    let ancestor: Note | undefined = root;
    let scope: SearchScope = 'live';
    let hops = 0;
    while (ancestor) {
      if (++hops > this.#slots.length)
        throw Error('Search hierarchy contains a cycle.');
      if (ancestor.deletedAt !== null) scope = 'trash';
      const parentId: string | null = ancestor.parentId;
      if (parentId === null) break;
      ancestor = this.#notes.get(parentId);
      if (ancestor?.kind !== 'tree')
        throw Error('Search parent is missing or invalid.');
    }
    const pending: Array<[Note, SearchScope]> = [[root, scope]];
    while (pending.length) {
      const [note, inherited] = pending.pop()!;
      const own = note.deletedAt !== null ? 'trash' : inherited;
      this.#scopes[note.slot] = own;
      for (const child of this.#children.get(note.id) ?? [])
        pending.push([child, own]);
    }
  }

  #replaceLines(note: Note, markdown: string): void {
    const previous = note.lines;
    const next: Note['lines'] = [];
    const lines = plainMarkdown(markdown).split(comparedLineBreak);
    for (const [index, source] of lines.entries()) {
      const line = this.#lineFor(source);
      if (!line) continue;
      const offset = note.slot * lineStride + index;
      line.positions.add(offset);
      next[index] = line;
    }
    for (const [index, line] of previous.entries()) {
      if (!line || next[index] === line) continue;
      line.positions.delete(note.slot * lineStride + index);
      if (line.positions.size) continue;
      this.#lines.delete(line.signature);
      for (const term of line.terms) {
        term.lines.delete(line);
        if (term.lines.size) continue;
        this.#terms.delete(term.text);
        this.#vocabulary.remove(term.text);
      }
    }
    note.lines = next;
  }

  #lineFor(source: string): Line | undefined {
    // This small cache avoids retokenizing repeated prose in every fixture note.
    // Bound retained keys even if each note's prose is different.
    const cacheable = source.length >= 64 && source.length <= 16_384;
    const cached = cacheable ? this.#repeatedLines.get(source) : undefined;
    if (cached && this.#lines.get(cached.signature) === cached) return cached;
    const terms = [...new Set(words(source))]
      .map((text) => {
        let term = this.#terms.get(text);
        if (!term) {
          term = { text, ordinal: this.#nextTerm++, lines: new Members() };
          this.#terms.set(text, term);
          this.#vocabulary.add(text, term);
        }
        return term;
      })
      .sort((a, b) => a.ordinal - b.ordinal);
    if (!terms.length) return;
    const signature = terms.map(({ ordinal }) => ordinal).join(',');
    let line = this.#lines.get(signature);
    if (!line) {
      line = { signature, terms, positions: new Members() };
      this.#lines.set(signature, line);
      for (const term of terms) term.lines.add(line);
    }
    if (cacheable) {
      if (this.#repeatedLines.size >= 32)
        this.#repeatedLines.delete(this.#repeatedLines.keys().next().value!);
      this.#repeatedLines.set(source, line);
    }
    return line;
  }
}
