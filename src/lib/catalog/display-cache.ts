import type { Item } from '../domain/notes';
import type { Change } from './database';

// Only for rendering. Every access is inside the session's verified read
// transaction. Membership and positions always come from the current order.
export class DisplayCache {
  private rows = new Map<string, { item: Item; bytes: number }>();
  private bytes = 0;
  get(id: string) {
    const entry = this.rows.get(id);
    if (!entry) return;
    this.rows.delete(id);
    this.rows.set(id, entry);
    return { ...entry.item };
  }
  add(item: Item, bytes: number) {
    this.drop(item.id);
    this.rows.set(item.id, { item: { ...item }, bytes });
    this.bytes += bytes;
    while (this.rows.size > 512 || this.bytes > 8 * 1024 * 1024)
      this.drop(this.rows.keys().next().value!);
  }
  private drop(id: string | null) {
    if (!id) return;
    const row = this.rows.get(id);
    if (row) this.bytes -= row.bytes;
    this.rows.delete(id);
  }
  invalidate(change: Change) {
    switch (change.kind) {
      case 'groups':
        break;
      case 'metadata':
        for (const target of change.targets) this.drop(target.id);
        break;
      case 'structure':
        this.rows.clear();
        this.bytes = 0;
        break;
      case 'capture':
        this.drop(change.request.id);
        this.drop(change.request.location.itemId);
        break;
      case 'move':
        this.drop(change.destination.itemId);
        this.drop(change.id);
        break;
      case 'done':
      case 'edit':
      case 'trash':
        this.drop(change.id);
        break;
      default: {
        const unknownChange: never = change;
        return unknownChange;
      }
    }
  }
}
