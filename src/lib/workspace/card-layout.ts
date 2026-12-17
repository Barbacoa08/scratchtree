import { PREVIEW_ROWS, type SingleRowSource } from '../domain/markdown';

type CardPresentation = {
  compact: boolean;
  source: SingleRowSource | undefined;
} & (
  | { mode: 'saved'; rows: number; expanded: boolean; context: boolean }
  | {
      mode: 'edit';
      singleRow: boolean;
      unchanged: boolean;
      entryRows: number;
      overflow: boolean;
    }
);

/** Keep saved-row decorations independent of eligibility for text centering. */
export function cardLayout(card: CardPresentation) {
  const saved = card.mode === 'saved';
  const overflow = saved ? card.rows > PREVIEW_ROWS : card.overflow;
  const singleSavedRow =
    saved && card.compact && (card.rows === 1 || card.source === 'rule');
  // A short label can hide a wrapping URL. Retain its saved footprint until
  // the first change, even when the editor already spans several rows.
  const centerSingleRow =
    card.compact &&
    card.source !== undefined &&
    (saved
      ? singleSavedRow
      : card.singleRow ||
        (card.unchanged &&
          (card.source === 'rule' ||
            (card.source === 'link' && card.entryRows === 1))));
  return {
    overflow,
    singleSavedRow,
    centerSingleRow,
    // Search can keep a hidden full body for measurement without clipping the excerpt.
    multilineMarker:
      saved && !card.context && card.rows > 1 && (!overflow || card.expanded),
    previewCollapsed: saved && overflow && !card.expanded && !card.context,
  };
}
