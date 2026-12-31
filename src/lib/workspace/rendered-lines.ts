import { PREVIEW_PROBE_CHARS, PREVIEW_ROWS } from '../domain/markdown';

/** Count up to the requested number of rendered rows, ignoring spacing and controls. */
export function countRenderedRows(
  content: HTMLElement,
  maxRows = PREVIEW_ROWS + 1,
  viewport?: Pick<DOMRect, 'top' | 'bottom'>,
): number {
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  let count = 0;
  let bottom = -Infinity;
  let lastCodeLine: Element | null = null;
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const parent = node.parentElement;
    if (!parent || parent.closest('button,.sr-only')) continue;
    const codeLine = parent.closest('.code-line');
    if (codeLine) {
      if (codeLine === lastCodeLine) continue;
      lastCodeLine = codeLine;
    } else if (!viewport && !node.textContent?.trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(codeLine ?? node);
    // Long paragraphs can wrap onto thousands of lines. Ask for a small
    // prefix first, then measure the original range if the prefix isn't enough.
    if (!viewport && !codeLine && range.endOffset > PREVIEW_PROBE_CHARS) {
      const prefix = range.cloneRange();
      prefix.setEnd(node, PREVIEW_PROBE_CHARS);
      let rows = count;
      let edge = bottom;
      for (const rect of prefix.getClientRects()) {
        if (!rect.width || !rect.height) continue;
        if (rect.top >= edge - 1 && ++rows >= maxRows) return rows;
        edge = Math.max(edge, rect.bottom);
      }
    }
    const textRects = range.getClientRects();
    // A numbered code row still occupies space when it has no measurable text.
    const rects =
      codeLine &&
      !Array.from(textRects).some((rect) => rect.width && rect.height)
        ? [codeLine.getBoundingClientRect()]
        : textRects;
    for (const rect of rects) {
      if (!rect.width || !rect.height) continue;
      if (
        viewport &&
        (rect.bottom <= viewport.top + 1 || rect.top >= viewport.bottom - 1)
      )
        continue;
      if (rect.top >= bottom - 1) {
        if (++count >= maxRows) return count;
        bottom = rect.bottom;
      } else bottom = Math.max(bottom, rect.bottom);
    }
  }
  return count;
}

/** CodeMirror line boxes account for blank source rows as well as wrapped text. */
export function hasMultipleEditorRows(
  content: HTMLElement,
  viewport: DOMRect,
): boolean {
  let sawRow = false;
  for (const line of content.children) {
    if (!(line instanceof HTMLElement) || !line.classList.contains('cm-line'))
      continue;
    const rect = line.getBoundingClientRect();
    if (rect.top >= viewport.bottom - 1) break;
    if (rect.bottom <= viewport.top + 1) continue;
    if (sawRow || countRenderedRows(line, 2, viewport) > 1) return true;
    sawRow = true;
  }
  return false;
}

function center(rect: DOMRect) {
  return rect.top + rect.height / 2;
}

/** A preview clips the line box, while the gutter follows the glyphs.
 * Numbered code rows have a box even when the text is blank. */
function firstRow(root: Element, mode: 'preview' | 'edit') {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || parent.closest('button,.sr-only')) continue;
    const code = parent.closest('.code-line');
    const offset = node.textContent?.search(/\S/) ?? -1;
    if (offset < 0) {
      if (!code || code.textContent?.trim()) continue;
      const box = code.getBoundingClientRect();
      return { center: center(box), clip: box, height: box.height };
    }
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, offset + 1);
    const glyph = range.getClientRects()[0];
    if (glyph?.height) {
      // WebKit rounds a glyph and the containing text run differently.
      // Preserve the run for clipping and the first glyph for the control.
      if (mode === 'preview') {
        range.selectNodeContents(node);
        // The first text run supplies the clipping geometry. Avoid asking
        // the browser to enumerate every other line of a large paragraph.
        if (range.endOffset > offset + PREVIEW_PROBE_CHARS)
          range.setEnd(node, offset + PREVIEW_PROBE_CHARS);
      }
      return {
        center: center(code?.getBoundingClientRect() ?? glyph),
        clip: mode === 'preview' ? (range.getClientRects()[0] ?? glyph) : glyph,
        height: parseFloat(getComputedStyle(parent).lineHeight),
      };
    }
  }
}

export function firstPreviewLine(container: HTMLElement) {
  const row = firstRow(container, 'preview');
  const height =
    row?.height || parseFloat(getComputedStyle(container).lineHeight) || 20;
  const offset = row
    ? Math.max(
        0,
        row.clip.top -
          container.getBoundingClientRect().top -
          (height - row.clip.height) / 2,
      )
    : 0;
  return { height, offset, center: row?.center };
}

/** Only a visible leading rule takes precedence over the preview row. */
export function savedLineCenter(
  content: HTMLElement,
  preview: ReturnType<typeof firstPreviewLine>,
  collapsed: boolean,
) {
  const first = content.firstElementChild;
  return !collapsed && first?.tagName === 'HR'
    ? center(first.getBoundingClientRect())
    : preview.center;
}

/** A virtualization gap must leave the previous anchor in place. */
export function measureEditLine(
  content: HTMLElement | null | undefined,
  compact: boolean,
) {
  const line = content?.firstElementChild;
  if (!(line instanceof HTMLElement) || !line.classList.contains('cm-line'))
    return;
  const bounds = line.getBoundingClientRect();
  return {
    center: firstRow(line, 'edit')?.center ?? center(bounds),
    // Include wrapped whitespace even when the editor currently clips it.
    singleHeight:
      compact && countRenderedRows(line, 2, bounds) === 1
        ? bounds.height
        : undefined,
  };
}
