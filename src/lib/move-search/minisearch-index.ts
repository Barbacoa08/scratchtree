import MiniSearch from 'minisearch';

export interface MoveSearchDocument {
  id: string;
  first: string;
  body: string;
}

const maxFuzzyLength = 128;
// The radix trie traverses recursively. Keep keys short and beyond the reach of
// even a two-unit fuzzy lookup, so truncation cannot create a fuzzy candidate.
const maxKeyLength = maxFuzzyLength + 3;
const lexicalStart = /[\p{L}\p{N}]/u;
const supplementaryWordCharacter =
  /(?=[\p{L}\p{N}\p{M}])[\u{10000}-\u{10ffff}]/u;
function words(value: string): string[] {
  const tokens = value.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  let count = 0;
  for (const token of tokens) {
    // An unattached combining mark, such as an emoji variation selector,
    // must not become a search word.
    const term =
      token.charCodeAt(0) < 128 ? token : token.replace(/^\p{M}+/u, '');
    if (term) tokens[count++] = term;
  }
  tokens.length = count;
  return tokens;
}

function indexWords(
  value: string,
  collectLongWord?: (word: string) => void,
): string[] {
  const terms = words(value);
  for (let index = 0; index < terms.length; index++) {
    const term = terms[index];
    if (term.length < maxKeyLength) continue;
    collectLongWord?.(term);
    if (term.length > maxKeyLength) terms[index] = term.slice(0, maxKeyLength);
  }
  return terms;
}

function normalizeLine(line: string): string {
  return line.trim().replace(/\s+/gu, ' ').toLowerCase();
}

function allowsFuzzy(term: string): boolean {
  return term.length <= maxFuzzyLength && [...term].length >= 4;
}

function withinOneEdit(word: string, term: string): boolean {
  if (Math.abs(word.length - term.length) > 2) return false;
  const wordPoints = [...word];
  const termPoints = [...term];
  const [shorter, longer] =
    wordPoints.length < termPoints.length
      ? [wordPoints, termPoints]
      : [termPoints, wordPoints];
  if (longer.length - shorter.length > 1) return false;
  const mismatch = shorter.findIndex((point, index) => point !== longer[index]);
  if (mismatch < 0) return true;
  const isSubstitution = shorter.length === longer.length;
  const next = mismatch + (isSubstitution ? 1 : 0);
  return shorter
    .slice(next)
    .every((point, index) => point === longer[mismatch + index + 1]);
}

function firstLineRank(
  line: string,
  query: string,
  terms: string[],
  verify: boolean,
): number | undefined {
  if (normalizeLine(line) === query) return 0;
  const lineWords = words(line);
  const phrase = lineWords.some((_, index) =>
    terms.every((term, offset) => lineWords[index + offset]?.startsWith(term)),
  );
  if (phrase) return 1;
  const prefixes = terms.every((term) =>
    lineWords.some((word) => word.startsWith(term)),
  );
  if (prefixes) return 2;
  if (!verify) return 3;
  const matches = terms.every((term) => {
    const fuzzy = allowsFuzzy(term);
    return lineWords.some(
      (word) => word.startsWith(term) || (fuzzy && withinOneEdit(word, term)),
    );
  });
  if (matches) return 3;
}

function createIndexes() {
  // Separate vocabularies keep title prefix and fuzzy expansion out of bodies.
  const first = new MiniSearch<MoveSearchDocument>({
    fields: ['first'],
    storeFields: ['first'],
    tokenize: (value) => indexWords(value),
  });
  const supplementaryTitles = new Set<string>();
  const symbolTitles = new Map<string, string>();
  const longBodyWords = new Map<string, Set<string>>();
  let addingBodyId: string | undefined;
  const body = new MiniSearch<MoveSearchDocument>({
    fields: ['body'],
    tokenize: (value, field) =>
      indexWords(value, field === 'body' ? rememberLongBodyWord : undefined),
  });

  function rememberLongBodyWord(word: string): void {
    if (addingBodyId === undefined) return;
    let fullWords = longBodyWords.get(addingBodyId);
    if (!fullWords) {
      fullWords = new Set();
      longBodyWords.set(addingBodyId, fullWords);
    }
    fullWords.add(word);
  }

  function remove(id: string): void {
    if (first.has(id)) first.discard(id);
    if (body.has(id)) body.discard(id);
    supplementaryTitles.delete(id);
    symbolTitles.delete(id);
    longBodyWords.delete(id);
  }

  function add(document: MoveSearchDocument): void {
    first.add(document);
    // MiniSearch tokenizes synchronously during add. Capture full body words
    // with their document ID during that pass to verify long candidates later.
    addingBodyId = document.id;
    try {
      body.add(document);
    } finally {
      addingBodyId = undefined;
    }
    if (supplementaryWordCharacter.test(document.first))
      supplementaryTitles.add(document.id);
    if (!lexicalStart.test(document.first)) {
      const title = normalizeLine(document.first);
      if (title) symbolTitles.set(document.id, title);
    }
  }

  function search(query: string): string[] {
    const terms = words(query);
    const normalized = normalizeLine(query);
    if (!terms.length) {
      if (!normalized) return [];
      const ids: string[] = [];
      for (const [id, title] of symbolTitles) {
        if (title === normalized) ids.push(id);
      }
      return ids.sort();
    }

    const expanded =
      supplementaryTitles.size > 0 ||
      terms.some((term) => supplementaryWordCharacter.test(term));
    const verifyFirst =
      expanded || terms.some((term) => term.length > maxKeyLength);
    const firstHits = first.search(query, {
      combineWith: 'AND',
      prefix: true,
      // A scalar edit may span two UTF-16 units. Verify the expanded candidates.
      fuzzy: (term) => (allowsFuzzy(term) ? (expanded ? 2 : 1) : false),
    });
    const ranks: string[][] = [[], [], [], [], []];
    const firstIds = new Set<string>();
    for (const { id, first: line } of firstHits) {
      const rank = firstLineRank(line, normalized, terms, verifyFirst);
      if (rank === undefined) continue;
      firstIds.add(id);
      ranks[rank].push(id);
    }

    const longTerms = terms.filter((term) => term.length >= maxKeyLength);
    for (const { id } of body.search(query, { combineWith: 'AND' })) {
      if (firstIds.has(id)) continue;
      const fullWords = longTerms.length ? longBodyWords.get(id) : undefined;
      if (!longTerms.length || longTerms.every((term) => fullWords?.has(term)))
        ranks[4].push(id);
    }
    return ranks.flatMap((ids) => ids.sort());
  }

  return { add, remove, search };
}

export function createMoveIndex() {
  let indexes = createIndexes();

  return {
    replace(docs: MoveSearchDocument[]): void {
      const replacement = createIndexes();
      for (const document of docs) replacement.add(document);
      indexes = replacement;
    },

    update(upserts: MoveSearchDocument[], removed: string[]): void {
      for (const id of removed) indexes.remove(id);
      for (const document of upserts) {
        indexes.remove(document.id);
        indexes.add(document);
      }
    },

    search(query: string): string[] {
      return indexes.search(query);
    },
  };
}
