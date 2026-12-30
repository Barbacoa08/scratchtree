interface VocabularyNode<T> {
  segment: string;
  value?: T;
  children?: Map<number, VocabularyNode<T>>;
}

function pointWidth(text: string, offset: number): number {
  return (text.codePointAt(offset) ?? 0) > 0xffff ? 2 : 1;
}

function sharedPrefix(segment: string, text: string, offset: number): number {
  let shared = 0;
  while (shared < segment.length && offset + shared < text.length) {
    const point = segment.codePointAt(shared)!;
    if (point !== text.codePointAt(offset + shared)) break;
    shared += point > 0xffff ? 2 : 1;
  }
  return shared;
}

/** A radix tree keeps prefix branches incremental without storing every code point. */
export class SidebarSearchVocabulary<T> {
  #root: VocabularyNode<T> = { segment: '' };

  add(text: string, value: T): void {
    let parent = this.#root;
    let offset = 0;
    while (offset < text.length) {
      const key = text.codePointAt(offset)!;
      const children = (parent.children ??= new Map());
      const child = children.get(key);
      if (!child) {
        children.set(key, { segment: text.slice(offset), value });
        return;
      }

      if (text.startsWith(child.segment, offset)) {
        offset += child.segment.length;
        parent = child;
        continue;
      }

      const shared = sharedPrefix(child.segment, text, offset);
      const branch: VocabularyNode<T> = {
        segment: child.segment.slice(0, shared),
        children: new Map(),
      };
      child.segment = child.segment.slice(shared);
      branch.children!.set(child.segment.codePointAt(0)!, child);
      children.set(key, branch);
      offset += shared;
      parent = branch;
    }
    parent.value = value;
  }

  remove(text: string): void {
    const path: Array<[VocabularyNode<T>, number]> = [];
    let node = this.#root;
    let offset = 0;
    while (offset < text.length) {
      const key = text.codePointAt(offset)!;
      const child = node.children?.get(key);
      if (!child || !text.startsWith(child.segment, offset)) return;
      path.push([node, key]);
      node = child;
      offset += child.segment.length;
    }
    if (node.value === undefined) return;
    node.value = undefined;

    // Restore compressed branches after removing the last word at an edge.
    for (let index = path.length - 1; index >= 0; index--) {
      if (node.value !== undefined) return;
      const [parent, key] = path[index];
      if (node.children?.size === 1) {
        const child = node.children.values().next().value!;
        node.segment += child.segment;
        node.value = child.value;
        node.children = child.children;
        return;
      }
      if (node.children?.size) return;
      parent.children!.delete(key);
      node = parent;
    }
  }

  prefix(
    text: string,
  ):
    | { branch: object; visit: (visitor: (value: T) => void) => void }
    | undefined {
    let node = this.#root;
    let offset = 0;
    while (offset < text.length) {
      const child = node.children?.get(text.codePointAt(offset)!);
      if (!child) return;
      node = child;
      if (text.startsWith(node.segment, offset)) {
        offset += node.segment.length;
      } else {
        if (!node.segment.startsWith(text.slice(offset))) return;
        break;
      }
    }

    return { branch: node, visit: (visitor) => this.#visit(node, visitor) };
  }

  #visit(node: VocabularyNode<T>, visitor: (value: T) => void): void {
    const pending = [node];
    const enqueue = (child: VocabularyNode<T>) => pending.push(child);
    while (pending.length) {
      const next = pending.pop()!;
      if (next.value !== undefined) visitor(next.value);
      next.children?.forEach(enqueue);
    }
  }

  *oneEdit(text: string): IterableIterator<T> {
    let node = this.#root;
    let offset = 0;
    // Each level has at most one edge that matches in full. On any other
    // edge the first mismatch must be fixed by the single allowed edit.
    while (offset < text.length) {
      if (
        node.value !== undefined &&
        offset + pointWidth(text, offset) === text.length
      ) {
        yield node.value;
      }
      if (!node.children?.size) return;
      let exact: VocabularyNode<T> | undefined;
      for (const child of node.children.values()) {
        if (text.startsWith(child.segment, offset)) {
          exact = child;
          continue;
        }
        const shared = sharedPrefix(child.segment, text, offset);
        const mismatch = offset + shared;
        if (mismatch === text.length) continue; // Already a prefix hit.
        const nextText = mismatch + pointWidth(text, mismatch);
        const nextSegment = shared + pointWidth(child.segment, shared);
        const substitute = this.#exactSuffix(
          child,
          nextSegment,
          text,
          nextText,
        );
        const remove = this.#exactSuffix(child, shared, text, nextText);
        const insert = this.#exactSuffix(child, nextSegment, text, mismatch);
        if (substitute !== undefined) yield substitute;
        if (remove !== undefined && remove !== substitute) yield remove;
        if (insert !== undefined && insert !== substitute && insert !== remove)
          yield insert;
      }
      if (!exact) return;
      offset += exact.segment.length;
      node = exact;
    }
  }

  #exactSuffix(
    node: VocabularyNode<T>,
    segmentOffset: number,
    text: string,
    textOffset: number,
  ): T | undefined {
    if (segmentOffset < node.segment.length) {
      const rest = node.segment.slice(segmentOffset);
      if (!text.startsWith(rest, textOffset)) return;
      textOffset += rest.length;
    }
    while (textOffset < text.length) {
      const child = node.children?.get(text.codePointAt(textOffset)!);
      if (!child || !text.startsWith(child.segment, textOffset)) return;
      node = child;
      textOffset += node.segment.length;
    }
    return node.value;
  }
}
