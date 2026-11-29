import { parser, Strikethrough } from '@lezer/markdown';
import MarkdownIt, {
  type Env,
  type MarkdownIt as MarkdownParser,
} from 'markdown-it';
import type { Item } from './notes';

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
}

// One physical line is a common case. Keep repeated hits in ascending order.
type LineNumbers = number | number[];
type Postings = Map<IndexedItem, LineNumbers>;

interface Word {
  text: string;
  points: string[];
  postings: Postings;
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

function plainMarkdown(source: string): string {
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

function words(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? []
  );
}

function withinOneEdit(a: string[], b: string[]): boolean {
  // Callers already restricted the length difference to one code point.
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  let mismatch = 0;
  while (mismatch < shorter.length && shorter[mismatch] === longer[mismatch]) {
    mismatch++;
  }
  const substitution = shorter.length === longer.length;
  for (let i = mismatch + (substitution ? 1 : 0); i < shorter.length; i++) {
    if (shorter[i] !== longer[i + (substitution ? 0 : 1)]) return false;
  }
  return true;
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

function firstSharedLine(
  lines: LineNumbers,
  others: readonly LineNumbers[],
): number | undefined {
  const matches = (line: number) =>
    others.every((posting) =>
      typeof posting === 'number'
        ? posting === line
        : posting[lowerBound(posting, (index) => index < line)] === line,
    );
  if (typeof lines === 'number') return matches(lines) ? lines : undefined;
  return lines.find(matches);
}

function combinePostings(words: readonly Word[]): Postings {
  if (words.length === 1) return words[0].postings;

  const union: Postings = new Map();
  const merged = new Map<IndexedItem, number[]>();
  for (const word of words) {
    for (const [entry, lines] of word.postings) {
      const existing = union.get(entry);
      if (existing === undefined) {
        union.set(entry, lines);
        continue;
      }

      let combined = merged.get(entry);
      if (!combined) {
        combined = typeof existing === 'number' ? [existing] : existing.slice();
        merged.set(entry, combined);
        union.set(entry, combined);
      }
      if (typeof lines === 'number') combined.push(lines);
      else for (const line of lines) combined.push(line);
    }
  }
  for (const lines of merged.values()) lines.sort((a, b) => a - b);
  return union;
}

const visibleLimit = 20;
const termCacheLimit = 24;

/** Incremental line index over the immutable, scope-filtered saved snapshot. */
export class SidebarSearchIndex {
  #snapshot: readonly Item[] | undefined;
  #entries = new Map<string, IndexedItem>();
  #ranked: IndexedItem[] = [];
  #words = new Map<string, Word>();
  #vocabulary: { sorted: Word[]; byLength: Map<number, Word[]> } | undefined;
  #termCache = new Map<string, Postings>();

  search(items: readonly Item[], query: string): SearchResult {
    const terms = [...new Set(words(plainMarkdown(query)))];
    if (!terms.length) return { total: 0, matches: [] };

    this.#update(items);
    const [smallest, ...others] = terms
      .map((term) => this.#postingsFor(term))
      .sort((a, b) => a.size - b.size);
    if (!smallest.size) return { total: 0, matches: [] };

    let matchingLines = smallest;
    if (others.length) {
      matchingLines = new Map();
      for (const [entry, lines] of smallest) {
        const shared: LineNumbers[] = [];
        for (const posting of others) {
          const other = posting.get(entry);
          if (other === undefined) break;
          shared.push(other);
        }
        if (shared.length !== others.length) continue;
        const first = firstSharedLine(lines, shared);
        if (first !== undefined) matchingLines.set(entry, first);
      }
    }

    const matches: SidebarSearchMatch[] = [];
    const limit = Math.min(visibleLimit, matchingLines.size);
    if (limit) {
      for (const entry of this.#ranked) {
        const lines = matchingLines.get(entry);
        if (lines === undefined) continue;
        matches.push({
          item: entry.item,
          lineIndex: typeof lines === 'number' ? lines : lines[0],
        });
        if (matches.length === limit) break;
      }
    }
    return { total: matchingLines.size, matches };
  }

  #update(items: readonly Item[]): void {
    if (items === this.#snapshot) return;
    const absent = new Set(this.#entries.keys());
    let orderChanged = false;
    let contentChanged = false;

    for (const item of items) {
      absent.delete(item.id);
      let entry = this.#entries.get(item.id);
      if (!entry) {
        entry = { item, words: [] };
        this.#entries.set(item.id, entry);
        this.#addPostings(entry);
        orderChanged = true;
        contentChanged = true;
      } else {
        const previous = entry.item;
        entry.item = item;
        if (item.updatedAt !== previous.updatedAt) orderChanged = true;
        if (item.markdown !== previous.markdown) {
          this.#removePostings(entry);
          this.#addPostings(entry);
          contentChanged = true;
        }
      }
    }

    for (const id of absent) {
      this.#removePostings(this.#entries.get(id)!);
      this.#entries.delete(id);
      orderChanged = true;
      contentChanged = true;
    }

    if (orderChanged) {
      this.#ranked = [...this.#entries.values()].sort(
        ({ item: a }, { item: b }) =>
          b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    }
    if (contentChanged) this.#termCache.clear();
    this.#snapshot = items;
  }

  #addPostings(entry: IndexedItem): void {
    const lines = plainMarkdown(entry.item.markdown).split(lineBreak);
    for (const [line, source] of lines.entries()) {
      for (const text of new Set(words(source))) {
        let word = this.#words.get(text);
        if (!word) {
          word = { text, points: Array.from(text), postings: new Map() };
          this.#words.set(text, word);
          this.#vocabulary = undefined;
        }

        const lines = word.postings.get(entry);
        if (lines === undefined) {
          entry.words.push(word);
          word.postings.set(entry, line);
        } else if (typeof lines === 'number') {
          word.postings.set(entry, [lines, line]);
        } else {
          lines.push(line);
        }
      }
    }
  }

  #removePostings(entry: IndexedItem): void {
    for (const word of entry.words) {
      word.postings.delete(entry);
      if (!word.postings.size) {
        this.#words.delete(word.text);
        this.#vocabulary = undefined;
      }
    }
    entry.words.length = 0;
  }

  #postingsFor(term: string): Postings {
    const cached = this.#termCache.get(term);
    if (cached) return cached;

    if (!this.#vocabulary) {
      const sorted = [...this.#words.values()].sort((a, b) =>
        a.text < b.text ? -1 : a.text > b.text ? 1 : 0,
      );
      const byLength = new Map<number, Word[]>();
      for (const word of sorted) {
        const bucket = byLength.get(word.points.length);
        if (bucket) bucket.push(word);
        else byLength.set(word.points.length, [word]);
      }
      this.#vocabulary = { sorted, byLength };
    }

    const { sorted, byLength } = this.#vocabulary;
    const start = lowerBound(sorted, (word) => word.text < term);
    const matchingWords = [];
    for (
      let i = start;
      i < sorted.length && sorted[i].text.startsWith(term);
      i++
    ) {
      matchingWords.push(sorted[i]);
    }

    const points = Array.from(term);
    if (points.length >= 4) {
      for (const length of [
        points.length - 1,
        points.length,
        points.length + 1,
      ]) {
        for (const word of byLength.get(length) ?? []) {
          if (!word.text.startsWith(term) && withinOneEdit(points, word.points))
            matchingWords.push(word);
        }
      }
    }

    const result = combinePostings(matchingWords);
    if (this.#termCache.size >= termCacheLimit) {
      this.#termCache.delete(this.#termCache.keys().next().value!);
    }
    this.#termCache.set(term, result);
    return result;
  }
}
