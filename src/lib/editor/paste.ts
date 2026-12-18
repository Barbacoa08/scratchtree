import { EditorState } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { codeSelection } from './policy';
import { pastedMarkdown } from './pasted-markdown';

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
        if (!markdown) return false;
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
