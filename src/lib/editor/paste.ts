import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { codeSelection } from './policy';
import { pastedMarkdown } from './pasted-markdown';

// Fall back to plain paste when generated delimiters would collide with
// existing ones or blank lines would split existing inline or block markup.
function conflictsWithSource(
  state: EditorState,
  { text, block }: { text: string; block: boolean },
) {
  const {
    doc,
    selection: {
      main: { from, to },
    },
  } = state;
  if (!block) {
    const left = doc.sliceString(Math.max(0, from - 1), from);
    const right = doc.sliceString(to, to + 1);
    if (
      (/[*_~]/.test(left) && text.startsWith(left)) ||
      (/[*_~]/.test(right) && text.endsWith(right))
    )
      return true;
  }
  const tree = ensureSyntaxTree(state, doc.lineAt(to).to, 100);
  if (!tree) return true;
  for (const pos of [from, to]) {
    for (let node = tree.resolve(pos, -1); node.parent; node = node.parent) {
      if (pos <= node.from || pos >= node.to) continue;
      if (block && ['Blockquote', 'ListItem', 'Link'].includes(node.name))
        return true;
      if (
        ['Emphasis', 'StrongEmphasis', 'Strikethrough'].includes(node.name) &&
        (block || text.includes(doc.sliceString(node.from, node.from + 1)))
      )
        return true;
    }
  }
  return false;
}

// Keep block markers at the start of a line and the following source out of
// the final list, quote, or fence. Reuse existing blank lines at either edge.
function separateBlock(state: EditorState, markdown: string) {
  const {
    doc,
    selection: {
      main: { from, to },
    },
  } = state;
  const before = doc.sliceString(Math.max(0, from - 2), from);
  const after = doc.sliceString(to, Math.min(doc.length, to + 2));
  const left =
    !before || before.endsWith('\n\n')
      ? ''
      : before.endsWith('\n')
        ? '\n'
        : '\n\n';
  const right =
    !after || after.startsWith('\n\n')
      ? ''
      : after.startsWith('\n')
        ? '\n'
        : '\n\n';
  return left + markdown + right;
}

export function formattedPaste(enabled: () => boolean) {
  let plain = false;
  return [
    EditorState.transactionExtender.of((tr) =>
      tr.isUserEvent('input.paste')
        ? { annotations: isolateHistory.of('full') }
        : null,
    ),
    EditorView.domEventHandlers({
      keydown(event) {
        plain =
          event.shiftKey &&
          (event.metaKey || event.ctrlKey) &&
          event.key.toLowerCase() === 'v';
      },
      keyup() {
        plain = false;
      },
      blur() {
        plain = false;
      },
      paste(event, view) {
        const bypass = plain;
        plain = false;
        const { state } = view;
        if (
          bypass ||
          !enabled() ||
          state.readOnly ||
          view.composing ||
          state.selection.ranges.length !== 1
        )
          return false;
        const html = event.clipboardData?.getData('text/html');
        if (!html || codeSelection(state, 'paste')) return false;
        const markdown = pastedMarkdown(html);
        if (!markdown || conflictsWithSource(state, markdown)) return false;
        view.dispatch(
          state.replaceSelection(
            markdown.block
              ? separateBlock(state, markdown.text)
              : markdown.text,
          ),
          {
            userEvent: 'input.paste',
            scrollIntoView: true,
          },
        );
        return true;
      },
    }),
  ];
}
