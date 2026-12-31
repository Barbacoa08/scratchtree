import { prepareMarkdownContext } from '../domain/markdown';

type Context = ReturnType<typeof prepareMarkdownContext>;
type Excerpt = ReturnType<Context['render']>;
type Preview = {
  source: string;
  long: boolean;
  wrapSample: Context['wrapSample'];
  excerpts: Map<string, Excerpt>;
  size: number;
};

// Keep only the rendered excerpts for recently displayed results. All layout,
// selection, editor state, and full-note rendering still belong to each card.
// The parser tree can be much larger than the Markdown and is never retained
// by this map. A page of unrelated results evicts the oldest previews first.
export class SearchPreviews {
  private entries = new Map<string, Preview>();
  private size = 0;
  constructor(
    private limit = 384,
    private characters = 4 * 1024 * 1024,
  ) {}
  clear() {
    this.entries.clear();
    this.size = 0;
  }
  private remove(id: string) {
    const row = this.entries.get(id);
    if (row) this.size -= row.size;
    this.entries.delete(id);
  }
  prepare(id: string, source: string): Context {
    if (source.length > 32 * 1024) return prepareMarkdownContext(source);
    let parsed: Context | undefined;
    const parse = () => (parsed ??= prepareMarkdownContext(source));
    const prior = this.entries.get(id);
    const preview: Preview =
      prior?.source === source
        ? prior
        : {
            source,
            long: parse().long,
            wrapSample: parse().wrapSample,
            excerpts: new Map(),
            size: source.length + (parse().wrapSample?.length ?? 0),
          };
    this.remove(id);
    this.entries.set(id, preview);
    this.size += preview.size;
    const trim = () => {
      while (this.entries.size > this.limit || this.size > this.characters)
        this.remove(this.entries.keys().next().value!);
    };
    trim();
    return {
      long: preview.long,
      wrapSample: preview.wrapSample,
      full: () => parse().full(),
      render: (start, end) => {
        const key = start + ':' + end;
        const saved = preview.excerpts.get(key);
        if (saved) return saved;
        const result = parse().render(start, end);
        if (this.entries.get(id) === preview && preview.excerpts.size < 3) {
          const added =
            result.html.length + result.code.reduce((n, s) => n + s.length, 0);
          preview.excerpts.set(key, result);
          preview.size += added;
          this.size += added;
          trim();
        }
        return result;
      },
    };
  }
}
