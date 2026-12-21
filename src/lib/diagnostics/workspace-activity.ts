import type { Action, InputMethod } from './model';
import type { Diagnostics } from './service';
import type { ViewState } from '../workspace/controller';
import type { MouseSelection } from '../workspace/mouse-selection';
import type { Item } from '../domain/notes';

function focusArea(node: EventTarget | null): Action | undefined {
  if (!(node instanceof Element)) return;
  if (node.closest('.color-palette')) return 'palette';
  if (node.closest('dialog,[role="dialog"]')) return 'dialog';
  if (node.closest('[data-session-control]')) return;
  if (node.closest('#workspace-help')) return 'help';
  if (node.closest('.composer')) return 'composer';
  if (node.closest('.markdown-editor')) return 'editor';
  if (node.closest('.sidebar-search')) return 'search';
  if (node.closest('.sidebar')) return 'sidebar';
  if (node.closest('.note-stream')) return 'notes';
  if (node.closest('#workspace-details')) return 'details';
  if (node.closest('#workspace-groups,.groups-rail')) return 'groups';
  if (node.closest('.app-header')) return 'toolbar';
}

// Observe completed state transitions. Neither the input event nor the item
// used for comparison crosses the diagnostics boundary.
export function observeActivity(d: Diagnostics) {
  let method: InputMethod | undefined;
  let operationInput: InputMethod | undefined;
  let area: Action | undefined;
  let session = d.until;
  const unsubscribe = d.subscribe(() => {
    if (session === d.until) return;
    session = d.until;
    method = operationInput = area = undefined;
  });
  function keyboard() {
    if (d.until) method = 'keyboard';
  }
  function pointer() {
    if (d.until) method = 'pointer';
  }
  function focus(e: FocusEvent) {
    if (!d.until) return;
    const next = focusArea(e.target);
    if (next && next !== area) d.activity(next, method);
    area = next;
  }
  window.addEventListener('keydown', keyboard, true);
  window.addEventListener('pointerdown', pointer, true);
  document.addEventListener('focusin', focus, true);
  return {
    destroy() {
      unsubscribe();
      window.removeEventListener('keydown', keyboard, true);
      window.removeEventListener('pointerdown', pointer, true);
      document.removeEventListener('focusin', focus, true);
    },
    selection(before: MouseSelection, after: MouseSelection, items: Item[]) {
      if (!d.until) return;
      if (
        before.primary === after.primary &&
        before.ids.length === after.ids.length &&
        before.ids.every((id, i) => id === after.ids[i])
      )
        return;
      if (!after.primary) d.activity('cleared', method);
      else if (after.ids.length > 1) d.activity('multiple', method);
      else
        d.activity(
          items.find((item) => item.id === after.primary)?.kind === 'tree'
            ? 'tree'
            : 'note',
          method,
        );
    },
    transition(prev: ViewState, next: ViewState) {
      if (!d.until || prev.cacheGeneration !== next.cacheGeneration) return;
      if (prev.operation !== next.operation)
        operationInput = next.operation ? method : undefined;
      const input = operationInput ?? method;
      const from = prev.location.itemId,
        to = next.location.itemId;
      if (from !== to || prev.location.scope !== next.location.scope) {
        const old = prev.snapshot.items.find((x) => x.id === from);
        const dest = prev.snapshot.items.find((x) => x.id === to);
        const back =
          old &&
          old.parentId === to &&
          prev.location.scope === next.location.scope;
        const demoted =
          old?.kind === 'tree' &&
          next.snapshot.items.some((x) => x.id === from && x.kind === 'note');
        if (from && (back || demoted || dest?.parentId !== from))
          d.activity(demoted ? 'demote' : 'leave', input);
        if (to && !back)
          d.activity(dest?.kind === 'note' ? 'promote' : 'enter', input);
        if (!to && !back)
          d.activity(next.location.scope === 'trash' ? 'trash' : 'root', input);
      }
      if (
        prev.snapshot === next.snapshot ||
        !(next.operation === 'color' || next.operation === 'completion')
      )
        return;
      const before = new Map(prev.snapshot.items.map((x) => [x.id, x]));
      for (const item of next.snapshot.items) {
        const old = before.get(item.id);
        if (!old) continue;
        if (next.operation === 'color' && old.color !== item.color) {
          d.activity(item.color ? 'color' : 'resetColor', input);
          break;
        }
        if (next.operation === 'completion' && old.done !== item.done) {
          d.activity(item.done ? 'completed' : 'reopened', input);
          break;
        }
      }
    },
  };
}
