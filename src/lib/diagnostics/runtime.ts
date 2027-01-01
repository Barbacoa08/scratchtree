import { Diagnostics } from './service';
import { configured, locationConfigured, send } from './sentry';
import { LibraryCapacityError } from '../sync/backup';
import type { Code } from './model';
import type { SyncState } from '../sync/service-types';

let instance: Diagnostics | undefined;
export function diagnostics() {
  if (!instance) {
    const store = {
      getItem: (k: string) => localStorage.getItem(k),
      setItem: (k: string, v: string) => localStorage.setItem(k, v),
      removeItem: (k: string) => localStorage.removeItem(k),
    };
    instance = new Diagnostics(
      store,
      send,
      Date.now,
      () => navigator.onLine !== false,
    );
    if (!locationConfigured) instance.enable('location', false);
    if (!configured) {
      instance.enable('health', false);
      instance.enable('storage', false);
    }
  }
  return instance;
}
// A parked web page must not resume an old consent snapshot after another tab edited it.
export function detachDiagnostics() {
  instance?.suspend();
  instance = undefined;
}
let soon = false;
export function incident(code: Code, draftFailure = false) {
  if (typeof window === 'undefined') return;
  const d = diagnostics();
  d.record(code, undefined, undefined, draftFailure);
  deliverSoon(d);
}
function deliverSoon(d: Diagnostics) {
  if (!soon && d.urgent.length) {
    soon = true;
    setTimeout(() => {
      soon = false;
      if (instance === d) void d.flush(() => false);
    }, 0);
  }
}
export function syncResult(state: SyncState) {
  const d = diagnostics();
  d.sync.observe(state);
  deliverSoon(d);
}
export function beginSyncCheck() {
  return instance?.beginSyncCheck();
}
export function resetSyncTiming() {
  instance?.sync.reset();
}
export function writeResult(
  code: 'capture' | 'draft' | 'edit',
  start: number,
  submitted?: number,
) {
  const now = performance.now();
  diagnostics().record(
    code,
    now - start,
    submitted === undefined ? undefined : now - submitted,
  );
  if (code !== 'draft') diagnostics().sync.write();
}
export function writeFailure(error: unknown, draft = false) {
  incident(
    error instanceof LibraryCapacityError ||
      (error instanceof DOMException && error.name === 'QuotaExceededError')
      ? 'full'
      : draft
        ? 'draftFailed'
        : 'saveFailed',
    draft,
  );
}
