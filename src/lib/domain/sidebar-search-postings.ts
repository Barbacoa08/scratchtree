// One physical line is the common case. Multiple hits stay in ascending order.
export type LineNumbers = number | number[];
interface PostingEntry {
  slot: number;
}

export interface Postings<T> extends Iterable<[T, LineNumbers]> {
  readonly size: number;
  get(entry: T): LineNumbers | undefined;
}

export class SinglePosting<T> implements Postings<T> {
  readonly size = 1;

  constructor(
    readonly entry: T,
    public lines: LineNumbers,
  ) {}

  get(entry: T): LineNumbers | undefined {
    return this.entry === entry ? this.lines : undefined;
  }

  *[Symbol.iterator](): IterableIterator<[T, LineNumbers]> {
    yield [this.entry, this.lines];
  }
}

/** Compact union for terms that cover a substantial fraction of the snapshot. */
export class DensePostings<T extends PostingEntry> implements Postings<T> {
  #size = 0;
  #line: Int32Array;
  #multiple = new Map<number, number[]>();

  constructor(private readonly slots: readonly (T | undefined)[]) {
    this.#line = new Int32Array(slots.length);
  }

  get size(): number {
    return this.#size;
  }

  get allocationBytes(): number {
    return this.#line.byteLength;
  }

  get(entry: T): LineNumbers | undefined {
    const line = this.#line[entry.slot];
    if (line === 0) return;
    return line === -1 ? this.#multiple.get(entry.slot) : line - 1;
  }

  set(entry: T, lines: LineNumbers): void {
    const slot = entry.slot;
    if (this.#line[slot] === 0) this.#size++;
    if (typeof lines === 'number') {
      this.#line[slot] = lines + 1;
    } else {
      this.#line[slot] = -1;
      this.#multiple.set(slot, lines);
    }
  }

  *[Symbol.iterator](): IterableIterator<[T, LineNumbers]> {
    for (let slot = 0; slot < this.#line.length; slot++) {
      const line = this.#line[slot];
      if (line === 0) continue;
      yield [
        this.slots[slot]!,
        line === -1 ? this.#multiple.get(slot)! : line - 1,
      ];
    }
  }

  get multipleLines(): Iterable<number[]> {
    return this.#multiple.values();
  }
}
