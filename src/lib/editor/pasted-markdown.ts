import TurndownService from 'turndown';
import { externalUrl } from '../domain/markdown';
import { MAX_SOURCE } from '../domain/notes';

const converter = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '*',
  br: '',
  preformattedCode: true,
});

// Turndown escapes CommonMark, but Scratchtree also renders strike, autolinks,
// and entity references. Escape literal text only, never generated syntax.
const escapeText = converter.escape.bind(converter);
converter.escape = (text) =>
  escapeText(text).replace(/[~<]|&(?=#?\w+;)/g, '\\$&');
converter.addRule('strike', {
  filter: 's',
  replacement: (content) => '~~' + content + '~~',
});
converter.addRule('preformatted', {
  filter: 'pre',
  replacement: (_content, node) => {
    const code = node.textContent ?? '';
    // Indented closing runs can also end a Markdown fence.
    let size = 3;
    for (const run of code.matchAll(/`{3,}/g))
      size = Math.max(size, run[0].length + 1);
    const fence = '`'.repeat(size);
    const language =
      node.firstElementChild?.className.match(/\blanguage-([\w+-]+)/)?.[1] ??
      '';
    return (
      '\n\n' +
      fence +
      language +
      '\n' +
      code.replace(/\n$/, '') +
      '\n' +
      fence +
      '\n\n'
    );
  },
});

// Convert explicit line boundaries before reading textContent. A plain
// textContent read would silently join adjacent code lines.
function normalizeCode(root: DocumentFragment) {
  for (const br of root.querySelectorAll('pre br')) br.replaceWith('\n');
  for (const line of root.querySelectorAll('pre div,pre p')) {
    if (
      line.previousSibling &&
      !line.previousSibling.textContent?.endsWith('\n')
    )
      line.before('\n');
    if (
      line.nextSibling &&
      !line.textContent?.endsWith('\n') &&
      !line.nextSibling.textContent?.startsWith('\n')
    )
      line.after('\n');
  }
}

function normalizeEmphasis(root: DocumentFragment) {
  // Web editors often use spans and normal-weight wrappers around paragraphs.
  for (const el of root.querySelectorAll<HTMLElement>(
    'span,b,strong,i,em,s,del,strike',
  )) {
    if (el.closest('pre,code')) continue;
    const { fontWeight, fontStyle, textDecorationLine } = el.style;
    const tags = [];
    if (
      fontWeight
        ? fontWeight === 'bold' || Number(fontWeight) >= 600
        : el.matches('b,strong')
    )
      tags.push('strong');
    if (fontStyle ? fontStyle === 'italic' : el.matches('i,em'))
      tags.push('em');
    if (
      textDecorationLine.includes('line-through') ||
      el.matches('s,del,strike')
    )
      tags.push('s');
    let target = el;
    for (const tag of tags) {
      // Repeating a marker inside itself can become a fence or literal stars.
      if (el.parentElement?.closest(tag)) continue;
      const wrap = el.ownerDocument.createElement(tag);
      wrap.append(...target.childNodes);
      target.append(wrap);
      target = wrap;
    }
    el.replaceWith(...el.childNodes);
  }
  // Coalesce adjacent runs to avoid visible ** or **** between them.
  for (const el of root.querySelectorAll('strong,em,s')) {
    // Clipboard fragment comments disappear during conversion.
    while (el.previousSibling?.nodeType === Node.COMMENT_NODE)
      el.previousSibling.remove();
    const prev = el.previousSibling;
    if (prev instanceof Element && prev.tagName === el.tagName) {
      prev.append(...el.childNodes);
      el.remove();
    }
  }
}

const blocks = 'blockquote,ul,ol,li,h1,h2,h3,h4,h5,h6,pre,hr,p ~ p';

/** Return null to keep CodeMirror's exact plain-text paste path. */
export function pastedMarkdown(html: string) {
  if (!html || html.length > MAX_SOURCE) return null;
  try {
    // A template keeps resources, scripts, and custom elements inert. Only
    // pass the detached fragment to Turndown, never a live DOM or HTML string.
    const template = document.createElement('template');
    template.innerHTML = html;
    const root = template.content;
    // Bound synchronous processing of dense markup independently of text size.
    if (
      root.querySelectorAll('*').length > 10000 ||
      root.querySelector('table,form,input,textarea,select')
    )
      return null;
    root
      .querySelectorAll(
        'script,style,template,noscript,iframe,object,embed,svg,math,link,meta,base,title,[hidden]',
      )
      .forEach((node) => node.remove());
    for (const image of root.querySelectorAll('img'))
      image.replaceWith(image.alt);
    for (const a of root.querySelectorAll('a')) {
      const href = externalUrl(a.getAttribute('href') ?? '');
      if (href) a.setAttribute('href', href.replaceAll('&', '&amp;'));
      else a.removeAttribute('href');
      a.removeAttribute('title');
    }
    normalizeCode(root);
    normalizeEmphasis(root);
    const block = !!root.querySelector(blocks);
    if (!block && !root.querySelector('strong,em,s,a[href],code')) return null;
    const text = converter.turndown(root);
    return text && new TextEncoder().encode(text).length <= MAX_SOURCE
      ? { text, block: block || text.includes('\n\n') }
      : null;
  } catch {
    return null;
  }
}
