import { describe, expect, it } from 'vitest';
import { NoteStreamLayout } from '../../src/lib/workspace/stream-layout';

describe('note stream layout', () => {
  it('maps the complete order to variable-height offsets and exact row boundaries', () => {
    const layout = new NoteStreamLayout(
      ['a', 'b', 'c', 'd'].map((id) => ({ id })),
      40,
      new Map([['b', 80]]),
    );
    expect([0, 1, 2, 3, 4].map((i) => layout.offset(i))).toEqual([
      0, 40, 120, 160, 200,
    ]);
    expect(
      [-50, 0, 39.9, 40, 119.9, 120, 159.9, 160, 200].map((y) =>
        layout.indexAt(y),
      ),
    ).toEqual([0, 0, 0, 1, 1, 2, 2, 3, 3]);
    expect(layout.measure(0, 64.5)).toBe(24.5);
    expect(layout.measure(1, 30)).toBe(-50);
    expect(layout.offset(2)).toBe(94.5);
    expect(layout.indexAt(94.4)).toBe(1);
    expect(layout.indexAt(94.5)).toBe(2);
  });

  it('keeps retained rows at their real ordinal without mounting a gap', () => {
    const entries = Array.from({ length: 25_000 }, (_, index) => ({
      id: `note-${index}`,
    }));
    const layout = new NoteStreamLayout(entries, 40, new Map());
    layout.measure(15_000, 57);
    const slots = layout.slots(40_000, 40_060, [
      { start: 3, end: 4 },
      { start: 1000, end: 1001 },
      { start: 15_000, end: 15_001 },
      { start: 24_999, end: 25_000 },
    ]);
    expect(
      slots.flatMap((slot) => ('entry' in slot ? [slot.entry.id] : [])),
    ).toEqual(['note-3', 'note-1000', 'note-1001', 'note-15000', 'note-24999']);
    expect(slots.flatMap((slot) => ('gap' in slot ? [slot.gap] : []))).toEqual([
      { start: 0, end: 3, height: 120 },
      { start: 4, end: 1000, height: 39_840 },
      { start: 1002, end: 15_000, height: 559_920 },
      { start: 15_001, end: 24_999, height: 399_920 },
    ]);
  });

  it('preserves all measurements across updated snapshots and sibling changes', () => {
    const entries = Array.from({ length: 2500 }, (_, index) => ({
      id: `note-${index}`,
      done: false,
    }));
    const original = new NoteStreamLayout(entries, 40, new Map());
    for (let index = 0; index < entries.length; index++)
      original.measure(index, 80 + (index % 2));
    const updated = entries.map((entry, index) => ({
      ...entry,
      done: index === 0,
    }));
    const recent = new Map(
      updated.slice(-2048).map((item, index) => [item.id, 80 + (index % 2)]),
    );
    const next = new NoteStreamLayout(updated, 40, recent, original);
    expect(next.entries[0].done).toBe(true);
    expect(next.offset(2470)).toBe(original.offset(2470));
    expect(next.indexAt(original.offset(2470))).toBe(2470);
    const reordered = new NoteStreamLayout(
      [{ id: 'new', done: false }, ...updated.slice(1), updated[0]],
      40,
      recent,
      next,
    );
    expect(reordered.offset(2470)).toBe(next.offset(2470) - 40);
    expect(reordered.indexAt(next.offset(2470) - 40)).toBe(2470);
    expect(reordered.offset(2501)).toBe(next.offset(2500) + 40);
  });
});
