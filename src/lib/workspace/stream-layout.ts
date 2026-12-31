export type NoteStreamRow = { id: string };

type Span = { start: number; end: number };
export type NoteStreamSlot<T> =
  { key: string; entry: T } | { key: string; gap: Span & { height: number } };

/** Maps scroll offsets to the complete sibling order. A Fenwick tree tracks
 * measured height and gap corrections without rescanning siblings on scroll. */
export class NoteStreamLayout<T extends NoteStreamRow> {
  readonly indices: ReadonlyMap<string, number>;
  private readonly heights: Float64Array;
  private readonly corrections: Float64Array;
  private readonly highestBit: number;

  constructor(
    readonly entries: readonly T[],
    readonly estimate: number,
    measurements: ReadonlyMap<string, number>,
    previous?: NoteStreamLayout<T>,
  ) {
    const count = entries.length;
    if (
      previous?.estimate === estimate &&
      count === previous.entries.length &&
      entries.every((entry, index) => entry.id === previous.entries[index].id)
    ) {
      // A new snapshot can update card content without changing row identity or order.
      this.indices = previous.indices;
      this.heights = previous.heights;
      this.corrections = previous.corrections;
      this.highestBit = previous.highestBit;
      return;
    }
    const indices = new Map<string, number>();
    this.indices = indices;
    this.heights = new Float64Array(count);
    this.corrections = new Float64Array(count + 1);
    this.highestBit = count > 0 ? 2 ** Math.floor(Math.log2(count)) : 0;
    for (const [index, entry] of entries.entries()) {
      indices.set(entry.id, index);
      const measured =
        previous?.measuredHeight(entry.id) ?? measurements.get(entry.id);
      const node = index + 1;
      if (measured !== undefined) {
        this.heights[index] = measured;
        this.corrections[node] += measured - estimate;
      }
      // Build the Fenwick tree in order, passing each completed node to its parent.
      const parent = node + (node & -node);
      if (parent <= count) this.corrections[parent] += this.corrections[node];
    }
  }

  private measuredHeight(id: string) {
    const index = this.indices.get(id);
    return index === undefined ? undefined : this.heights[index] || undefined;
  }

  measure(index: number, height: number) {
    const delta = height - (this.heights[index] || this.estimate);
    this.heights[index] = height;
    for (let i = index + 1; i < this.corrections.length; i += i & -i)
      this.corrections[i] += delta;
    return delta;
  }

  offset(index: number) {
    let offset = index * this.estimate;
    for (let i = index; i > 0; i -= i & -i) offset += this.corrections[i];
    return offset;
  }

  indexAt(offset: number) {
    let index = 0;
    let remaining = offset;
    for (let bit = this.highestBit; bit > 0; bit >>= 1) {
      const next = index + bit;
      if (next > this.entries.length) continue;
      const height = bit * this.estimate + this.corrections[next];
      if (height > remaining) continue;
      index = next;
      remaining -= height;
    }
    return Math.min(index, this.entries.length - 1);
  }

  slots(start: number, end: number, retained: readonly Span[]) {
    const spans = [
      { start: this.indexAt(start), end: this.indexAt(end) + 1 },
      ...retained,
    ].sort((a, b) => a.start - b.start);
    const slots: NoteStreamSlot<T>[] = [];
    let index = 0;
    const gap = (end: number) => {
      slots.push({
        key: `gap-before:${this.entries[end]?.id ?? 'end'}`,
        gap: {
          start: index,
          end,
          height: this.offset(end) - this.offset(index),
        },
      });
      index = end;
    };
    for (const span of spans) {
      if (index < span.start) gap(span.start);
      while (index < span.end) {
        const entry = this.entries[index++];
        slots.push({ key: entry.id, entry });
      }
    }
    if (index < this.entries.length) gap(this.entries.length);
    return slots;
  }
}
