import { syntaxTree } from '@codemirror/language';
import {
  Decoration,
  ViewPlugin,
  type EditorView,
  type ViewUpdate,
} from '@codemirror/view';

// Decorate complete visible source lines, including lazy continuations and
// wrapped rows. Leave the Markdown and the editor's selection model alone.
function quoteLines(view: EditorView) {
  const { doc } = view.state;
  const tree = syntaxTree(view.state);
  const lines = new Map<number, string>();
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        if (node.name !== 'Blockquote') return;
        const first = doc.lineAt(node.from).number;
        const last = doc.lineAt(node.to).number;
        const end = Math.min(last, doc.lineAt(to).number);
        for (let n = Math.max(first, doc.lineAt(from).number); n <= end; n++) {
          const classes = ['cm-quote'];
          if (n === first) classes.push('quote-start');
          if (n === last) classes.push('quote-end');
          lines.set(doc.line(n).from, classes.join(' '));
        }
        // Nested markers stay visible within a single outer bar.
        return false;
      },
    });
  }
  return Decoration.set(
    Array.from(lines, ([pos, cls]) =>
      Decoration.line({ class: cls }).range(pos),
    ),
    true,
  );
}
export const quoteBars = ViewPlugin.fromClass(
  class {
    decorations;
    constructor(view: EditorView) {
      this.decorations = quoteLines(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      )
        this.decorations = quoteLines(update.view);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);
