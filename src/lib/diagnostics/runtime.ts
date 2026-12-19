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
  if (!soon && d.urgent.length) {
    soon = true;
    setTimeout(() => {
      soon = false;
      if (instance === d) void d.flush(() => false);
    }, 0);
  }
}
let invalid = false;
let confirmedAt: number | null = null;
let confirmation: number | undefined;
let consentAtStart: string | undefined;
let sync: SyncState['state'] = 'local-only';
export function syncResult(state: SyncState) {
  if (state.overflow?.invalid && !invalid) incident('integrity');
  invalid = !!state.overflow?.invalid;
  if (state.state === 'needs-sync' && sync !== state.state)
    incident('syncFailed');
  if (
    state.state === 'up-to-date' &&
    state.lastConfirmed !== null &&
    state.lastConfirmed !== confirmedAt &&
    confirmation !== undefined
  )
    diagnostics().record(
      'confirmed',
      performance.now() - confirmation,
      undefined,
      false,
      consentAtStart === diagnostics().healthGeneration(),
    );
  else if (
    confirmation !== undefined &&
    state.state !== 'syncing' &&
    state.state !== 'up-to-date'
  )
    diagnostics().record(
      'interrupted',
      undefined,
      undefined,
      false,
      consentAtStart === diagnostics().healthGeneration(),
    );
  if (
    state.state !== 'syncing' &&
    !(state.state === 'up-to-date' && state.lastConfirmed === confirmedAt)
  )
    confirmation = undefined;
  confirmedAt = state.lastConfirmed;
  sync = state.state;
}
export function resetSyncTiming() {
  confirmation = undefined;
  invalid = false;
  confirmedAt = null;
  sync = 'local-only';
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
  if (
    code !== 'draft' &&
    confirmation === undefined &&
    (sync === 'syncing' || sync === 'up-to-date')
  ) {
    confirmation = now;
    consentAtStart = diagnostics().healthGeneration();
    diagnostics().record('syncStarted');
  }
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
