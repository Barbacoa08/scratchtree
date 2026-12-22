// Measure source lines without changing the Markdown or its line endings.
function noteSpacing(source: string) {
  let leading = 0;
  let trailing = 0;
  let hasContent = false;
  let hasInternalBlankLine = false;
  for (const line of source.split(/\r\n?|\n/)) {
    if (/^[ \t]*$/.test(line)) {
      if (hasContent) trailing++;
      else leading++;
    } else {
      if (trailing) hasInternalBlankLine = true;
      hasContent = true;
      trailing = 0;
    }
  }
  // In a blank note, all line breaks belong to both edges.
  if (!hasContent) {
    leading--;
    trailing = leading;
  }
  return { leading, trailing, hasInternalBlankLine };
}

export function joinNoteSources(sources: readonly string[]): string {
  if (sources.length < 2) return sources[0] ?? '';
  const parts = [sources[0]];
  let previous = noteSpacing(sources[0]);
  for (let i = 1; i < sources.length; i++) {
    const next = noteSpacing(sources[i]);
    const breaks =
      previous.hasInternalBlankLine || next.hasInternalBlankLine ? 3 : 2;
    let missing = breaks - previous.trailing - next.leading;
    // A following LF completes a bare CR instead of adding another break.
    if (
      parts.at(-1)?.endsWith('\r') &&
      (missing > 0 || sources[i].startsWith('\n'))
    )
      missing++;
    // Keep the actual output tail visible across empty notes.
    if (missing > 0) parts.push('\n'.repeat(missing));
    if (sources[i]) parts.push(sources[i]);
    previous = next;
  }
  return parts.join('');
}
