/** Count up to the requested number of rendered rows, ignoring spacing and controls. */
export function countRenderedRows(
  content: HTMLElement,
  maxRows = 6,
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

/** The first text line can follow block margins/padding that a one-line preview omits. */
export function firstPreviewLine(content: HTMLElement): {
  height: number;
  offset: number;
} {
  const fallback = parseFloat(getComputedStyle(content).lineHeight) || 20;
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const parent = node.parentElement;
    if (!parent || parent.closest('button,.sr-only')) continue;
    if (!node.textContent?.trim()) {
      const codeLine = parent.closest('.code-line');
      if (!codeLine || codeLine.textContent?.trim()) continue;
      const row = codeLine.getBoundingClientRect();
      return {
        height: row.height,
        offset: Math.max(0, row.top - content.getBoundingClientRect().top),
      };
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getClientRects()[0];
    if (!rect?.height) continue;
    const height = parseFloat(getComputedStyle(parent).lineHeight) || fallback;
    return {
      height,
      offset: Math.max(
        0,
        rect.top -
          content.getBoundingClientRect().top -
          (height - rect.height) / 2,
      ),
    };
  }
  return { height: fallback, offset: 0 };
}
