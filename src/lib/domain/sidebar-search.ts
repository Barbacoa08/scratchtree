import { parser, Strikethrough } from '@lezer/markdown';
import MarkdownIt, {
  type Env,
  type MarkdownIt as MarkdownParser,
} from 'markdown-it';
import type { Item } from './notes';
import {
  DensePostings,
  type LineNumbers,
  type Postings,
  SinglePosting,
} from './sidebar-search-postings';
import { SidebarSearchVocabulary } from './sidebar-search-vocabulary';

export interface SidebarSearchMatch {
  item: Item;
  lineIndex: number;
}

interface SearchResult {
  total: number;
  matches: SidebarSearchMatch[];
}

interface IndexedItem {
  item: Item;
  // References to the distinct postings this item contributes to.
  words: Word[];
  revision: number;
  slot: number;
}

interface Word {
  text: string;
  postings?: SinglePosting<IndexedItem> | Map<IndexedItem, LineNumbers>;
}

const lineBreak = /\r\n|\r|\n/;
const markdownSyntax = new Set([
  'CodeInfo',
  'CodeMark',
  'EmphasisMark',
  'HeaderMark',
  'HorizontalRule',
  'LinkLabel',
  'LinkMark',
  'LinkReference',
  'LinkTitle',
  'ListMark',
  'QuoteMark',
  'StrikethroughMark',
]);
const possibleMarkup =
  /[#*_~`[\]<!>&\\-]|(?:^|[\r\n])[ \t]*\d{1,9}[.)](?:[ \t]|$)/;
let markdownParser: typeof parser | undefined;
let renderingParser: MarkdownParser | undefined;

type MarkdownNode = ReturnType<typeof parser.parse>['topNode'];

function referenceText(
  source: string,
  node: MarkdownNode,
  from: number,
  to: number,
): string {
  let text = '';
  for (const mark of node.getChildren('QuoteMark')) {
    if (mark.from < from || mark.to > to) continue;
    text += source.slice(from, mark.from);
    from = mark.to;
  }
  return text + source.slice(from, to);
}

export function plainMarkdown(source: string): string {
  if (!possibleMarkup.test(source)) return source;

  // Lezer maps syntax to source offsets. Remove invisible markup without changing
  // physical line numbers, and keep the literal contents of code spans and blocks.
  const pieces: string[] = [];
  let cursor = 0;
  markdownParser ??= parser.configure(Strikethrough);
  source = source.replace(/\r\n?/g, '\n');

  let literalLinkParts: Set<number> | undefined;
  const mayDefineReferences = source.includes(']:');
  let environment: Env | undefined;
  function resolves(label: string): boolean {
    if (!mayDefineReferences) return false;
    renderingParser ??= new MarkdownIt();
    if (!environment) {
      environment = {};
      renderingParser.parse(source, environment);
    }
    // Use the renderer's reference rules. A label with no valid definition
    // stays visible, even though Lezer has parsed it as link syntax.
    const key = renderingParser.utils.normalizeReference(label);
    return (
      !!environment.references && Object.hasOwn(environment.references, key)
    );
  }

  markdownParser.parse(source).iterate({
    enter(node) {
      if (node.name === 'CodeText') return false;

      if (node.name === 'Link' || node.name === 'Image') {
        const link = node.node;
        const url = link.getChild('URL');
        if (url) {
          renderingParser ??= new MarkdownIt();
          const raw = source.slice(url.from, url.to);
          const destination = raw.startsWith('<') ? raw.slice(1, -1) : raw;
          const href = renderingParser.normalizeLink(
            renderingParser.utils.unescapeAll(destination),
          );
          // Markdown-it leaves a rejected inline link as ordinary visible text.
          if (!renderingParser.validateLink(href)) return false;
        }
        const last = link.lastChild;
        const label = last?.name === 'LinkLabel' ? last : null;
        const close = label ? label.prevSibling : last;
        const open = link.firstChild;
        if (open && close?.name === 'LinkMark' && source[close.from] === ']') {
          const key =
            label && label.to - label.from > 2
              ? referenceText(source, label, label.from + 1, label.to - 1)
              : referenceText(source, link, open.to, close.from);
          if (!resolves(key)) {
            literalLinkParts ??= new Set();
            literalLinkParts.add(open.from);
            literalLinkParts.add(close.from);
            if (label) literalLinkParts.add(label.from);
          }
        }
        return;
      }

      if (node.name === 'LinkReference') {
        const label = node.node.getChild('LinkLabel');
        if (
          !label ||
          !resolves(referenceText(source, label, label.from + 1, label.to - 1))
        ) {
          return false;
        }
      }

      const literalMark =
        node.name === 'LinkMark' && literalLinkParts?.has(node.from);
      if (literalMark) return;
      const literalLabel =
        node.name === 'LinkLabel' && literalLinkParts?.has(node.from);
      const skip =
        markdownSyntax.has(node.name) ||
        (node.name === 'URL' && node.node.parent?.name !== 'Autolink');
      const decode = node.name === 'Escape' || node.name === 'Entity';
      if (!skip && !decode) return;

      const text = source.slice(node.from, node.to);
      pieces.push(
        source.slice(cursor, node.from),
        literalLabel
          ? `[${plainMarkdown(referenceText(source, node.node, node.from + 1, node.to - 1))}]`
          : decode
            ? (renderingParser ??= new MarkdownIt()).utils
                .unescapeAll(text)
                .replace(/[\r\n]/g, ' ')
            : text.replace(/[^\r\n]/g, ''),
      );
      cursor = node.to;
      return false;
    },
  });
  pieces.push(source.slice(cursor));
  return pieces.join('');
}

export function words(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? []
  );
}

function lowerBound<T>(sorted: readonly T[], precedes: (value: T) => boolean) {
  let start = 0;
  let end = sorted.length;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (precedes(sorted[middle])) start = middle + 1;
    else end = middle;
  }
  return start;
}

function firstLine(lines: LineNumbers): number {
  return typeof lines === 'number' ? lines : lines[0];
}

function hasLine(lines: LineNumbers, line: number): boolean {
  return typeof lines === 'number'
    ? lines === line
    : lines[lowerBound(lines, (index) => index < line)] === line;
}

function firstSharedLine(
  entry: IndexedItem,
  lines: LineNumbers,
  others: readonly Postings<IndexedItem>[],
): number | undefined {
  if (!others.length) return firstLine(lines);
  if (typeof lines === 'number') {
    for (const posting of others) {
      const other = posting.get(entry);
      if (other === undefined || !hasLine(other, lines)) return;
    }
    return lines;
  }
  const shared: LineNumbers[] = [];
  for (const posting of others) {
    const other = posting.get(entry);
    if (other === undefined) return;
    shared.push(other);
  }
  return lines.find((line) => shared.every((other) => hasLine(other, line)));
}

function combinePostings(
  words: readonly Word[],
  slots: readonly (IndexedItem | undefined)[],
  earliestOnly: boolean,
): { postings: Postings<IndexedItem>; partial: boolean } {
  if (words.length === 1)
    return { postings: words[0].postings!, partial: false };

  const possibleMatches = words.reduce(
    (count, word) => count + word.postings!.size,
    0,
  );
  const union =
    slots.length > 512 && possibleMatches > slots.length / 8
      ? new DensePostings(slots)
      : new Map<IndexedItem, LineNumbers>();
  const merged = new Map<IndexedItem, number[]>();
  let partial = false;

  const append = (entry: IndexedItem, lines: LineNumbers) => {
    const existing = union.get(entry);
    if (existing === lines) return;
    if (earliestOnly) {
      const first = firstLine(lines);
      if (
        typeof lines !== 'number' ||
        (existing !== undefined && first !== existing)
      )
        partial = true;
      if (existing === undefined || first < firstLine(existing))
        union.set(entry, first);
      return;
    }
    if (existing === undefined) {
      union.set(entry, lines);
      return;
    }

    let combined = merged.get(entry);
    if (!combined) {
      combined = typeof existing === 'number' ? [existing] : existing.slice();
      merged.set(entry, combined);
      union.set(entry, combined);
    }
    if (typeof lines === 'number') combined.push(lines);
    else for (const line of lines) combined.push(line);
  };

  for (const word of words) {
    const posting = word.postings!;
    if (posting instanceof SinglePosting) append(posting.entry, posting.lines);
    else for (const [entry, lines] of posting) append(entry, lines);
  }
  for (const lines of merged.values()) lines.sort((a, b) => a - b);
  return { postings: union, partial };
}

const visibleLimit = 50;
const termCacheLimit = 24;
const termCacheBytes = 8 * 1024 * 1024;

function estimatePostingBytes(posting: Postings<IndexedItem>): number {
  let bytes = 0;
  if (posting instanceof DensePostings) {
    bytes = posting.allocationBytes;
    for (const lines of posting.multipleLines) {
      bytes += 64 + lines.length * 8;
      if (bytes > termCacheBytes) break;
    }
  } else {
    bytes = posting.size * 48;
    for (const [, lines] of posting) {
      if (typeof lines !== 'number') bytes += 24 + lines.length * 8;
      if (bytes > termCacheBytes) break;
    }
  }
  return bytes;
}

function compareEntries({ item: a }: IndexedItem, { item: b }: IndexedItem) {
  return b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Incremental line index over the immutable, scope-filtered saved snapshot. */
export class SidebarSearchIndex {
  #snapshot: readonly Item[] | undefined;
  #revision = 0;
  #entries = new Map<string, IndexedItem>();
  #slots: Array<IndexedItem | undefined> = [];
  #freeSlots: number[] = [];
  #ranked: IndexedItem[] | undefined;
  #words = new Map<string, Word>();
  #vocabulary = new SidebarSearchVocabulary<Word>();
  #termCache = new Map<
    string | object,
    { postings: Postings<IndexedItem>; bytes: number; earliestOnly: boolean }
  >();
  #cachedBytes = 0;

  search(items: readonly Item[], query: string): SearchResult {
    const terms = [...new Set(words(plainMarkdown(query)))];
    if (!terms.length) return { total: 0, matches: [] };

    this.#update(items);
    const postings: Postings<IndexedItem>[] = [];
    for (const term of terms) {
      const posting = this.#postingsFor(term, terms.length === 1);
      if (!posting.size) return { total: 0, matches: [] };
      postings.push(posting);
    }
    const [smallest, ...others] = postings.sort((a, b) => a.size - b.size);

    // A selective result can come from anywhere in the modified-time order.
    // Rank its candidates directly to avoid visiting unrelated newer items.
    if (
      smallest.size <= visibleLimit ||
      smallest.size < this.#entries.size / 16
    ) {
      const matches: Array<{ entry: IndexedItem; lineIndex: number }> = [];
      for (const [entry, lines] of smallest) {
        const lineIndex = firstSharedLine(entry, lines, others);
        if (lineIndex !== undefined) matches.push({ entry, lineIndex });
      }
      matches.sort((a, b) => compareEntries(a.entry, b.entry));
      return {
        total: matches.length,
        matches: matches
          .slice(0, visibleLimit)
          .map(({ entry, lineIndex }) => ({ item: entry.item, lineIndex })),
      };
    }

    this.#ranked ??= [...this.#entries.values()].sort(compareEntries);
    const matches: SidebarSearchMatch[] = [];
    let total = others.length ? 0 : smallest.size;
    for (const entry of this.#ranked) {
      const lines = smallest.get(entry);
      if (lines === undefined) continue;
      const lineIndex = firstSharedLine(entry, lines, others);
      if (lineIndex === undefined) continue;
      if (others.length) total++;
      if (matches.length < visibleLimit)
        matches.push({ item: entry.item, lineIndex });
      if (!others.length && matches.length === visibleLimit) break;
    }
    return { total, matches };
  }

  #update(items: readonly Item[]): void {
    if (items === this.#snapshot) return;
    const previousItems = this.#snapshot;
    const samePositions =
      previousItems?.length === items.length &&
      items.every(
        (item, index) =>
          item === previousItems[index] || item.id === previousItems[index].id,
      );
    const revision = ++this.#revision;
    let remaining = samePositions ? 0 : this.#entries.size;
    let contentChanged = false;
    const changedOrder = this.#ranked ? new Set<IndexedItem>() : undefined;

    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (samePositions && item === previousItems[index]) continue;
      let entry = this.#entries.get(item.id);
      if (!entry) {
        const slot = this.#freeSlots.pop() ?? this.#slots.length;
        entry = { item, words: [], revision, slot };
        this.#slots[slot] = entry;
        this.#entries.set(item.id, entry);
        this.#addPostings(entry);
        changedOrder?.add(entry);
        contentChanged = true;
      } else {
        if (!samePositions && entry.revision !== revision) remaining--;
        entry.revision = revision;
        const previous = entry.item;
        if (previous === item) continue;
        entry.item = item;
        if (item.updatedAt !== previous.updatedAt) changedOrder?.add(entry);
        if (item.markdown !== previous.markdown) {
          // Words that still occur after the edit retain their vocabulary edge.
          const previousWords = entry.words;
          this.#removePostings(entry);
          entry.words = [];
          this.#addPostings(entry);
          this.#pruneWords(previousWords);
          contentChanged = true;
        }
      }
    }

    if (remaining) {
      for (const [id, entry] of this.#entries) {
        if (entry.revision === revision) continue;
        this.#removePostings(entry);
        this.#pruneWords(entry.words);
        this.#entries.delete(id);
        this.#slots[entry.slot] = undefined;
        this.#freeSlots.push(entry.slot);
        changedOrder?.add(entry);
        contentChanged = true;
      }
    }

    if (contentChanged) {
      this.#termCache.clear();
      this.#cachedBytes = 0;
      if (this.#slots.length > this.#entries.size * 2) {
        this.#slots = [...this.#entries.values()];
        for (const [slot, entry] of this.#slots.entries()) entry!.slot = slot;
        this.#freeSlots = [];
      }
    }
    if (this.#ranked && changedOrder?.size) {
      if (changedOrder.size > 4) {
        this.#ranked = undefined;
      } else {
        const ranked = this.#ranked;
        for (const entry of changedOrder) {
          const index = ranked.indexOf(entry);
          if (index !== -1) ranked.splice(index, 1);
        }
        for (const entry of changedOrder) {
          if (entry.revision !== revision) continue;
          const index = lowerBound(
            ranked,
            (other) => compareEntries(other, entry) < 0,
          );
          ranked.splice(index, 0, entry);
        }
      }
    }
    this.#snapshot = items;
  }

  #addPostings(entry: IndexedItem): void {
    const lines = plainMarkdown(entry.item.markdown).split(lineBreak);
    for (const [line, source] of lines.entries()) {
      for (const text of words(source)) {
        let word = this.#words.get(text);
        if (!word) {
          word = { text };
          this.#words.set(text, word);
          this.#vocabulary.add(text, word);
        }

        const posting = word.postings;
        if (!posting) {
          entry.words.push(word);
          word.postings = new SinglePosting(entry, line);
        } else if (posting instanceof SinglePosting) {
          if (posting.entry === entry) {
            if (typeof posting.lines === 'number') {
              if (posting.lines !== line) posting.lines = [posting.lines, line];
            } else if (posting.lines.at(-1) !== line) {
              posting.lines.push(line);
            }
          } else {
            entry.words.push(word);
            word.postings = new Map([
              [posting.entry, posting.lines],
              [entry, line],
            ]);
          }
        } else {
          const lines = posting.get(entry);
          if (lines === undefined) {
            entry.words.push(word);
            posting.set(entry, line);
          } else if (typeof lines === 'number') {
            if (lines !== line) posting.set(entry, [lines, line]);
          } else if (lines.at(-1) !== line) {
            lines.push(line);
          }
        }
      }
    }
  }

  #removePostings(entry: IndexedItem): void {
    for (const word of entry.words) {
      if (word.postings instanceof Map) {
        word.postings.delete(entry);
        if (!word.postings.size) word.postings = undefined;
      } else {
        word.postings = undefined;
      }
    }
  }

  #pruneWords(words: readonly Word[]): void {
    for (const word of words) {
      if (word.postings) continue;
      this.#words.delete(word.text);
      this.#vocabulary.remove(word.text);
    }
  }

  #postingsFor(term: string, earliestOnly: boolean): Postings<IndexedItem> {
    const termResult = this.#termCache.get(term);
    if (termResult && (earliestOnly || !termResult.earliestOnly)) {
      return termResult.postings;
    }

    const fuzzy = /^.{4}/u.test(term)
      ? [...this.#vocabulary.oneEdit(term)]
      : [];
    const prefix = this.#vocabulary.prefix(term);
    // Terms ending inside the same radix edge have the same prefix matches.
    // They share a union when neither has additional one-edit matches.
    const key = !fuzzy.length && prefix ? prefix.branch : term;
    const previous = this.#termCache.get(key);
    if (previous && (earliestOnly || !previous.earliestOnly)) {
      return previous.postings;
    }

    const matchingWords = fuzzy;
    prefix?.visit((word) => matchingWords.push(word));
    const { postings: result, partial } = combinePostings(
      matchingWords,
      this.#slots,
      earliestOnly,
    );
    // A direct posting shares its storage with the index. Charge the cache
    // only for materialized unions, and keep broad-query buffers bounded.
    const isUnion = matchingWords.length > 1;
    const bytes = isUnion ? estimatePostingBytes(result) : 0;
    if (bytes > termCacheBytes) return result;
    if (previous) {
      this.#termCache.delete(key);
      this.#cachedBytes -= previous.bytes;
    }
    while (
      this.#termCache.size >= termCacheLimit ||
      this.#cachedBytes + bytes > termCacheBytes
    ) {
      const oldest = this.#termCache.keys().next().value!;
      this.#cachedBytes -= this.#termCache.get(oldest)!.bytes;
      this.#termCache.delete(oldest);
    }
    this.#termCache.set(key, {
      postings: result,
      bytes,
      earliestOnly: partial,
    });
    this.#cachedBytes += bytes;
    return result;
  }
}
