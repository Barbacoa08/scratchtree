import MarkdownIt from 'markdown-it';
import { parser as markdownParser } from '@lezer/markdown';
import {
  javascriptLanguage,
  typescriptLanguage,
} from '@codemirror/lang-javascript';
import { jsonLanguage } from '@codemirror/lang-json';
import { classHighlighter, highlightTree } from '@lezer/highlight';
import { copyIcon } from '../copy-icon';

/** Links are explicit external actions, never navigation in the app WebView. */
export function externalUrl(source: string): string | null {
  if (!source || source.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(source))
    return null;
  try {
    const url = new URL(source);
    return ['http:', 'https:', 'mailto:'].includes(url.protocol)
      ? source
      : null;
  } catch {
    return null;
  }
}
const parser = new MarkdownIt({
  html: false,
  linkify: false,
  typographer: false,
  breaks: true,
});
export const PREVIEW_ROWS = 5;
// Limit the first layout probe, never the text shown to the reader.
export const PREVIEW_PROBE_CHARS = 1024;
export type SingleRowSource = 'paragraph' | 'link' | 'rule';

/** Source eligible for compact card alignment when it fits on one row. */
export function singleRowCardSource(
  source: string,
): SingleRowSource | undefined {
  if (!isSingleLine(source)) return;
  return classifyRow(parser.parse(source, {}));
}

function isSingleLine(source: string) {
  return !/[\r\n]/.test(source) && !!source.trim();
}

function classifyRow(
  tokens: ReturnType<typeof parser.parse>,
): SingleRowSource | undefined {
  if (tokens.length === 1 && tokens[0].type === 'hr') return 'rule';
  if (tokens.length !== 3 || tokens[0].type !== 'paragraph_open') return;

  const inline = tokens[1];
  const children = inline.children ?? [];
  const first = children[0];
  if (
    children.length === 1 &&
    (first.type === 'code_inline' ||
      (first.type === 'text' && first.content === inline.content))
  )
    return 'paragraph';

  if (
    first?.type === 'link_open' &&
    children.findIndex((child) => child.type === 'link_close') ===
      children.length - 1 &&
    externalUrl(String(first.attrGet('href') ?? '')) !== null
  )
    return 'link';
}

const escape = parser.utils.escapeHtml;
function highlightCode(source: string, info: string) {
  const language = info.trim().split(/\s/)[0].toLowerCase();
  const grammar = /^(js|javascript)$/.test(language)
    ? javascriptLanguage
    : /^(ts|typescript)$/.test(language)
      ? typescriptLanguage
      : language === 'json'
        ? jsonLanguage
        : null;
  const lines = [''];
  function append(text: string, classes = '') {
    text.split('\n').forEach((part, index) => {
      if (index) lines.push('');
      lines[lines.length - 1] +=
        classes && part
          ? `<span class="${classes}">${escape(part)}</span>`
          : escape(part);
    });
  }
  let cursor = 0;
  if (grammar)
    highlightTree(
      grammar.parser.parse(source),
      classHighlighter,
      (from, to, classes) => {
        append(source.slice(cursor, from));
        append(source.slice(from, to), classes);
        cursor = to;
      },
    );
  append(source.slice(cursor));
  // A multiline syntax token must close on each line before the row wrapper.
  if (source.endsWith('\n')) lines.pop();
  return lines
    .map((line) => `<span class="code-line">${line || ' '}</span>`)
    .join('');
}
type SourceLine = { text: string; ending: string };
type CodeEnvironment = {
  code: string[];
  lines: SourceLine[];
  excerpt?: boolean;
};
type CodeToken = {
  type: string;
  content: string;
  map: [number, number] | null;
};
function codeSource(
  token: CodeToken,
  lines: SourceLine[],
  envExcerpt = false,
): string {
  if (!token.map) return token.content;
  const body = token.content.split('\n');
  if (body.at(-1) === '') body.pop();
  const start = token.map[0] + (token.type === 'fence' ? 1 : 0);
  let source = body
    .map((text, index) => {
      const raw = lines[start + index];
      const suffix = text.length ? raw?.text.slice(-text.length) : '';
      const exact = suffix?.replace(/\0/g, '\ufffd') === text ? suffix : text;
      return exact + (raw?.ending ?? '');
    })
    .join('');
  if (token.type === 'code_block' && body.length && !envExcerpt) {
    const prefix = lines[start].text.slice(
      0,
      lines[start].text.length - body[0].length,
    );
    const columns = Array.from(prefix).reduce(
      (column, char) =>
        char === '\t' ? column + 4 - (column % 4) : column + 1,
      0,
    );
    const container = prefix.replace(/[ \t]+$/, '');
    // Explicitly indented trailing blanks belong to the code; unindented separators do not.
    for (let index = token.map[1]; index < lines.length; index++) {
      const raw = lines[index];
      const blank = /^[ \t]+$/.test(raw.text);
      const containerBlank =
        container &&
        raw.text.startsWith(container) &&
        /^[ \t]+$/.test(raw.text.slice(container.length));
      if (!blank && !containerBlank) break;
      let position = 0,
        column = 0;
      while (position < raw.text.length && column < columns) {
        column += raw.text[position++] === '\t' ? 4 - (column % 4) : 1;
      }
      if (column < columns) break;
      source +=
        ' '.repeat(column - columns) + raw.text.slice(position) + raw.ending;
    }
  }
  return source;
}
function codeBlock(
  token: CodeToken,
  info: string,
  environment: object | undefined,
) {
  // This private parser is rendered only through renderMarkdownBlocks.
  const env = environment as CodeEnvironment;
  const index = env.code.push(codeSource(token, env.lines, env.excerpt)) - 1;
  return `<pre class="code-block"><button type="button" class="code-copy" aria-label="Copy code" title="Copy code" data-code-index="${index}">${copyIcon}</button><code>${highlightCode(token.content, info)}</code></pre>\n`;
}
parser.renderer.rules.fence = (tokens, index, _options, env) =>
  codeBlock(tokens[index], tokens[index].info, env);
parser.renderer.rules.code_block = (tokens, index, _options, env) =>
  codeBlock(tokens[index], '', env);
parser.renderer.rules.image = (tokens, index) =>
  escape(`[Image: ${tokens[index].content || 'image'}]`);
parser.renderer.rules.link_open = (tokens, index) => {
  const url = externalUrl(String(tokens[index].attrGet('href') ?? ''));
  return url
    ? `<a href="${escape(url)}" data-external-url="${escape(url)}" rel="noreferrer noopener">`
    : '<span>';
};
parser.renderer.rules.link_close = (tokens, index) => {
  // Pair with the matching opening token, including nested inline formatting.
  let depth = 1;
  for (let i = index - 1; i >= 0; i--) {
    if (tokens[i].type === 'link_close') depth++;
    if (tokens[i].type === 'link_open' && --depth === 0)
      return externalUrl(String(tokens[i].attrGet('href') ?? ''))
        ? '</a>'
        : '</span>';
  }
  return '</span>';
};
function sourceLines(source: string) {
  return Array.from(source.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g))
    .filter((match) => match[0].length > 0)
    .map((match) => ({ text: match[1], ending: match[2] }));
}

// The collapsed card still checks the rendered prefix for overflow at its
// actual width. The limits here control work, not expansion eligibility.
const PLAIN_PREVIEW_MIN_SOURCE = 64 * 1024;
const PLAIN_PREVIEW_PREFIX = 4 * PREVIEW_PROBE_CHARS;

export function prepareLargeParagraph(source: string) {
  if (source.length < PLAIN_PREVIEW_MIN_SOURCE || /[^ -~\r\n]|&/.test(source))
    return;

  const tokens = parser.parse(source, {});
  let rendered: ReturnType<typeof renderFull> | undefined;
  return {
    prefix: plainParagraphPrefix(source, tokens),
    full: () =>
      (rendered ??= renderFull(source, tokens, {
        code: [],
        lines: sourceLines(source),
      })),
  };
}

function plainParagraphPrefix(
  source: string,
  tokens: ReturnType<typeof parser.parse>,
) {
  if (tokens.length !== 3 || tokens[0].type !== 'paragraph_open') return;

  const children = tokens[1].children ?? [];
  if (
    children.some(
      ({ type }) =>
        type !== 'text' && type !== 'softbreak' && type !== 'hardbreak',
    )
  )
    return;

  let remaining = PLAIN_PREVIEW_PREFIX;
  let html = '<p>';
  for (const child of children) {
    if (child.type === 'text') {
      html += escape(child.content.slice(0, remaining));
      remaining -= child.content.length;
    } else {
      html += parser.renderer.renderInline([child], parser.options, {});
      remaining--;
    }
    if (remaining <= 0)
      return {
        html: `${html}</p>\n`,
        code: [],
        singleRow: isSingleLine(source) ? classifyRow(tokens) : undefined,
      };
  }
}

export function renderMarkdownBlocks(source: string) {
  const env: CodeEnvironment = { code: [], lines: sourceLines(source) };
  return renderFull(source, parser.parse(source, env), env);
}

function renderFull(
  source: string,
  tokens: ReturnType<typeof parser.parse>,
  env: CodeEnvironment,
) {
  return {
    singleRow: isSingleLine(source) ? classifyRow(tokens) : undefined,
    html: parser.renderer.render(tokens, parser.options, env),
    code: env.code,
  };
}
export function renderMarkdown(source: string): string {
  return renderMarkdownBlocks(source).html;
}

/**
 * A run of ordinary paragraph text, starting on a new rendered line.
 * Measuring this prefix at the full note width can establish overflow.
 * A shorter result is inconclusive and still needs the complete layout.
 */
function wrapSample(tokens: ReturnType<typeof parser.parse>) {
  // Only an ordinary leading paragraph shares its first-line geometry with
  // the excerpt title. Leading rules, margins, and empty lines need the full view.
  if (tokens[0]?.type !== 'paragraph_open' || tokens[0].map?.[0] !== 0) return;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (tokens[i - 1].type !== 'paragraph_open' || token.type !== 'inline')
      continue;
    let lineStart = true;
    for (const child of token.children ?? []) {
      if (
        lineStart &&
        child.type === 'text' &&
        child.level === 0 &&
        child.content.length >= PREVIEW_PROBE_CHARS / 2
      ) {
        // Stop at a word boundary. Leave directional runs and joining
        // scripts to the unabridged Markdown measurement.
        const end = child.content.lastIndexOf(' ', PREVIEW_PROBE_CHARS);
        if (end >= PREVIEW_PROBE_CHARS / 2) {
          const sample = child.content.slice(0, end);
          if (/^[ -~]+$/.test(sample)) return sample;
        }
      }
      lineStart = child.type === 'softbreak' || child.type === 'hardbreak';
    }
  }
}

/** Parse once and retain full Markdown structure for bounded projections. */
export function prepareMarkdownContext(source: string) {
  const lines = sourceLines(source);
  const parseEnv: CodeEnvironment = { code: [], lines };
  const tokens = parser.parse(source, parseEnv);
  let rows = 0;
  let inTable = false;
  for (const token of tokens) {
    if (token.type === 'table_open') inTable = true;
    if (inTable) {
      if (token.type === 'tr_open') rows++;
      if (token.type === 'table_close') inTable = false;
      if (rows > PREVIEW_ROWS) break;
      continue;
    }
    if (token.type === 'inline' && token.children) {
      let content = false;
      for (const child of token.children) {
        if (child.type === 'softbreak' || child.type === 'hardbreak') {
          if (content) rows++;
          content = false;
        } else if (child.nesting === 0 && child.content.trim()) content = true;
      }
      if (content) rows++;
    } else if (token.type === 'fence' || token.type === 'code_block') {
      const content = token.content.replace(/\n$/, '');
      if (content) rows += content.split('\n').length;
    }
    if (rows > PREVIEW_ROWS) break;
  }
  return {
    long: rows > PREVIEW_ROWS,
    wrapSample: rows > PREVIEW_ROWS ? undefined : wrapSample(tokens),
    full: () => renderFull(source, tokens, { code: [], lines }),
    render: (start: number, end: number) => {
      const env: CodeEnvironment = { code: [], lines, excerpt: true };
      const result: typeof tokens = [];
      const included: boolean[] = [];
      for (const original of tokens) {
        let token = original;
        if (token.nesting === -1) {
          if (included.pop()) result.push(token);
          continue;
        }
        const intersects =
          included.at(-1) !== false &&
          (!token.map || (token.map[0] < end && token.map[1] > start));
        if (token.nesting === 1) {
          included.push(intersects);
          if (intersects) result.push(token);
          continue;
        }
        if (!intersects) continue;
        if (token.type === 'inline' && token.children && token.map) {
          token = Object.assign(
            Object.create(Object.getPrototypeOf(token)),
            token,
          );
          let line = token.map![0];
          const children: NonNullable<typeof token.children> = [];
          const codeSpans: { from: number; content: string }[] = [];
          type InlineSpan = { first: number; last: number; labelLast: number };
          const links: InlineSpan[] = [];
          const images: InlineSpan[] = [];
          const lineStarts = [0];
          // Markdown-it records ordinary line breaks, even inside emphasis and
          // link labels. Only parse source spans when code, images, or link
          // destinations swallow line breaks that the token stream can't show.
          for (
            let i = token.content.indexOf('\n');
            i >= 0;
            i = token.content.indexOf('\n', i + 1)
          )
            lineStarts.push(i + 1);
          const breaks = token.children!.filter(
            (child) => child.type === 'softbreak' || child.type === 'hardbreak',
          ).length;
          const sourceLine = (offset: number) => {
            let low = 0,
              high = lineStarts.length;
            while (low + 1 < high) {
              const middle = (low + high) >>> 1;
              if (lineStarts[middle] <= offset) low = middle;
              else high = middle;
            }
            return token.map![0] + low;
          };
          if (breaks + 1 !== lineStarts.length)
            markdownParser.parse(token.content).iterate({
              enter(node) {
                if (
                  node.name === 'Link' ||
                  node.name === 'Image' ||
                  node.name === 'Autolink'
                ) {
                  const kind = node.name === 'Image' ? 'image' : 'link_open';
                  const parsed = parser.parseInline(
                    token.content.slice(node.from, node.to),
                    parseEnv,
                  );
                  const rendered = parsed[0]?.children?.find(
                    (child) => child.type === kind,
                  );
                  if (!rendered) return;
                  let labelEnd = node.from;
                  for (
                    let marker = node.node.firstChild;
                    marker;
                    marker = marker.nextSibling
                  ) {
                    if (
                      marker.name === 'LinkMark' &&
                      token.content.slice(marker.from, marker.to) === ']'
                    ) {
                      labelEnd = marker.from;
                      break;
                    }
                  }
                  const span = {
                    first: sourceLine(node.from),
                    last: sourceLine(node.to),
                    labelLast: sourceLine(labelEnd),
                  };
                  (node.name === 'Image' ? images : links).push(span);
                  if (node.name === 'Image') return false;
                }
                if (node.name !== 'InlineCode') return;
                const first = node.node.firstChild;
                const last = node.node.lastChild;
                if (first && last && first !== last)
                  codeSpans.push({
                    from: node.from,
                    content: token.content.slice(first.to, last.from),
                  });
                return false;
              },
            });
          let linkIndex = 0;
          let imageIndex = 0;
          const activeLinks: (InlineSpan | undefined)[] = [];
          let codeIndex = 0;
          const open: {
            token: NonNullable<typeof token.children>[number];
            emitted: boolean;
          }[] = [];
          for (const child of token.children!) {
            if (child.nesting === 1) {
              if (child.type === 'link_open') {
                const span = links[linkIndex++];
                activeLinks.push(span);
                if (span) line = span.first;
              }
              open.push({ token: child, emitted: false });
            } else if (child.nesting === -1) {
              if (open.pop()?.emitted) children.push(child);
              if (child.type === 'link_close') {
                const span = activeLinks.pop();
                if (span) line = span.last;
              }
            } else {
              if (child.type === 'image') {
                const span = images[imageIndex++];
                if (span) {
                  if (span.first < end && span.labelLast >= start) {
                    for (const entry of open) {
                      if (!entry.emitted) {
                        children.push(entry.token);
                        entry.emitted = true;
                      }
                    }
                    const content = child.content
                      .split('\n')
                      .slice(
                        Math.max(0, start - span.first),
                        Math.max(0, end - span.first),
                      )
                      .join('\n');
                    children.push(
                      Object.assign(
                        Object.create(Object.getPrototypeOf(child)),
                        child,
                        { content },
                      ),
                    );
                  }
                  line = span.last;
                  continue;
                }
              }
              if (child.type === 'code_inline') {
                const span = codeSpans[codeIndex++];
                if (span) {
                  const first = sourceLine(span.from);
                  const parts = span.content.split('\n');
                  const from = Math.max(0, start - first);
                  const to = Math.min(parts.length, end - first);
                  if (from < to) {
                    for (const entry of open) {
                      if (!entry.emitted) {
                        children.push(entry.token);
                        entry.emitted = true;
                      }
                    }
                    let content = parts.slice(from, to).join(' ');
                    if (/^ .* $/.test(content) && /[^ ]/.test(content))
                      content = content.slice(1, -1);
                    children.push(
                      Object.assign(
                        Object.create(Object.getPrototypeOf(child)),
                        child,
                        { content },
                      ),
                    );
                  }
                  line = first + parts.length - 1;
                  continue;
                }
              }
              const visible = line >= start && line < end;
              if (
                visible &&
                child.type !== 'softbreak' &&
                child.type !== 'hardbreak'
              ) {
                for (const entry of open) {
                  if (!entry.emitted) {
                    children.push(entry.token);
                    entry.emitted = true;
                  }
                }
                children.push(child);
              } else if (
                visible &&
                line + 1 < end &&
                (child.type === 'softbreak' || child.type === 'hardbreak')
              ) {
                children.push(child);
              }
              if (child.type === 'softbreak' || child.type === 'hardbreak')
                line++;
            }
          }
          token.children = children;
        } else if (
          (token.type === 'fence' || token.type === 'code_block') &&
          token.map
        ) {
          token = Object.assign(
            Object.create(Object.getPrototypeOf(token)),
            token,
          );
          const first = token.map![0] + (token.type === 'fence' ? 1 : 0);
          const body = token.content.split('\n');
          if (body.at(-1) === '') body.pop();
          const from = Math.max(0, start - first);
          const to = Math.max(from, Math.min(body.length, end - first));
          if (to <= from) continue;
          token.content = body.slice(from, to).join('\n') + '\n';
          token.map = [
            first + from - (token.type === 'fence' ? 1 : 0),
            first + to,
          ];
        }
        result.push(token);
      }
      return {
        html: parser.renderer.render(result, parser.options, env),
        code: env.code,
      };
    },
  };
}
