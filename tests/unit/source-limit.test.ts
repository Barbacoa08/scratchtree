import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { expect, it, vi } from 'vitest';
import { MAX_SOURCE } from '../../src/lib/domain/notes';
import { sourceExtensions } from '../../src/lib/editor/source';
import {
  dispatchWithinLimit,
  sizeWarning,
} from '../../src/lib/editor/source-limit';

it('warns at 95% of UTF-8 capacity, including multibyte characters', () => {
  const lastQuietByte = Math.ceil(MAX_SOURCE * 0.95) - 1;
  const quiet =
    'é'.repeat(Math.floor(lastQuietByte / 2)) + 'x'.repeat(lastQuietByte % 2);
  expect(sizeWarning(quiet)).toBe('');
  expect(sizeWarning(quiet + 'x')).toContain('Approaching');
  expect(sizeWarning('😀'.repeat(MAX_SOURCE / 4))).toContain('reached');
});

it('retains CRLF in a rejected paste whose normalized text would exactly fit', () => {
  const doc = 'a'.repeat(MAX_SOURCE - 2);
  const state = EditorState.create({ doc, extensions: sourceExtensions(doc) });
  const text = '\r\nx';
  for (const filter of state.facet(EditorView.clipboardInputFilter))
    filter(text, state);
  const paste = state.update({
    changes: { from: 0, insert: text },
    userEvent: 'input.paste',
  });
  const update = vi.fn(),
    offer = vi.fn();
  dispatchWithinLimit([paste], { update }, offer);
  expect(update).toHaveBeenCalledWith([]);
  expect(offer).toHaveBeenCalledExactlyOnceWith(text);
});

it('allows size-reducing edits in an already oversized buffer', () => {
  const doc = 'a'.repeat(MAX_SOURCE + 2);
  const state = EditorState.create({ doc, extensions: sourceExtensions(doc) });
  const change = state.update({ changes: { from: 0, to: 1 } });
  const update = vi.fn();
  dispatchWithinLimit([change], { update }, vi.fn());
  expect(update).toHaveBeenCalledWith([change]);
});
