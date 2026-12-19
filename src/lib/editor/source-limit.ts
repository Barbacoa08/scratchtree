import { MAX_SOURCE } from '../domain/notes';
import { editorSource, incomingPaste } from './source';
import type { EditorState, Transaction } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

const warningAt = Math.ceil(MAX_SOURCE * 0.95);
const encoder = new TextEncoder();

export function sizeWarning(source: string) {
  // A UTF-16 code unit takes at most three bytes in UTF-8.
  if (source.length * 3 < warningAt) return '';
  const bytes = encoder.encode(source).length;
  return bytes >= MAX_SOURCE
    ? '1 MiB note limit reached'
    : bytes >= warningAt
      ? 'Approaching the 1 MiB note limit'
      : '';
}

export function oversized(source: string) {
  return (
    source.length > MAX_SOURCE ||
    (source.length * 3 > MAX_SOURCE &&
      encoder.encode(source).length > MAX_SOURCE)
  );
}

export function exceedsLimit(before: EditorState, after: EditorState) {
  if (after.doc.length * 3 <= MAX_SOURCE) return false;
  const bytes = encoder.encode(editorSource(after)).length;
  return (
    bytes > MAX_SOURCE && bytes >= encoder.encode(editorSource(before)).length
  );
}

// Check the final proposed document, including generated delimiters and
// restored line endings, before applying any selection or history changes.
export function dispatchWithinLimit(
  transactions: readonly Transaction[],
  view: Pick<EditorView, 'update'>,
  offerExport: (text: string) => void,
) {
  for (const tr of transactions) {
    if (!tr.docChanged || !exceedsLimit(tr.startState, tr.state)) continue;
    const paste = tr.annotation(incomingPaste);
    view.update([]);
    if (paste !== undefined) offerExport(paste);
    return;
  }
  view.update(transactions);
}
