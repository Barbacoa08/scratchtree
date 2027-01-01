export const syncCheckStages = {
  binding: 'Checking the local binding',
  access: 'Checking account access',
  discovery: 'Finding the shared library',
  reconciliation: 'Reconciling notes',
  transfer: 'Transferring notes',
  publication: 'Publishing changes',
  adoption: 'Updating the open workspace',
  confirmation: 'Verifying the saved and shared result',
  retirement: 'Checking for abandoned uploads',
} as const;
export type SyncCheckStage = keyof typeof syncCheckStages;

export const syncCheckFailures = {
  timeout: 'Timed out',
  network: 'Connection failed',
  unavailable: 'Service unavailable',
  denied: 'Access denied',
  'sign-in': 'Sign-in required',
  'invalid-response': 'Invalid service response',
  legacy: 'Earlier sync format',
  conflict: 'Competing changes',
  'local-change': 'Local state changed',
  'local-write': 'Local save did not finish',
  worker: 'Sync worker interrupted',
  unknown: 'Unknown cause',
} as const;
export type SyncCheckFailure = keyof typeof syncCheckFailures;

export const syncCheckOutcomes = {
  confirmed: 'Sync check confirmed',
  pending: 'Sync check finished with changes pending',
  paused: 'Sync check finished with sync paused',
  merge: 'Sync check needs merge review',
  failed: 'Sync check failed',
} as const;
export type SyncCheckOutcome = keyof typeof syncCheckOutcomes;

type PhaseTimes = Partial<Record<SyncCheckStage, number>>;
export interface SyncCheck {
  outcome: SyncCheckOutcome;
  failure?: { stage: SyncCheckStage; category: SyncCheckFailure };
  durationMs?: number;
  phasesMs?: PhaseTimes;
}
export type SyncCheckProgress = (stage: SyncCheckStage) => void;

const resolutionMs = 100;
const maxDurationMs = 5 * 60_000;
const snap = (ms: number) =>
  Math.min(maxDurationMs, Math.round(ms / resolutionMs) * resolutionMs);
const duration = (ms: unknown): ms is number =>
  typeof ms === 'number' &&
  ms >= 0 &&
  ms <= maxDurationMs &&
  ms % resolutionMs === 0;

function knownKey<T extends object>(key: unknown, keys: T): key is keyof T {
  return typeof key === 'string' && Object.hasOwn(keys, key);
}

export function readSyncCheck(value: unknown): SyncCheck | undefined {
  if (!value || typeof value !== 'object') return;
  const check = value as Partial<SyncCheck>;
  if (!knownKey(check.outcome, syncCheckOutcomes)) return;
  const { outcome, failure, durationMs, phasesMs } = check;
  const phases: PhaseTimes = {};
  for (const stage of Object.keys(syncCheckStages) as SyncCheckStage[]) {
    const elapsed = phasesMs?.[stage];
    if (duration(elapsed)) phases[stage] = elapsed;
  }
  return {
    outcome,
    ...(outcome === 'failed' &&
      knownKey(failure?.stage, syncCheckStages) &&
      knownKey(failure?.category, syncCheckFailures) && {
        failure: { stage: failure.stage, category: failure.category },
      }),
    ...(duration(durationMs) && { durationMs }),
    ...(Object.keys(phases).length && { phasesMs: phases }),
  };
}

export function traceSyncCheck(
  clock: () => number,
  record: (row: SyncCheck) => void,
) {
  const started = clock();
  let last = started;
  let current: SyncCheckStage = 'binding';
  let finished = false;
  const phases: PhaseTimes = {};
  function advance(at: number) {
    phases[current] = (phases[current] ?? 0) + Math.max(0, at - last);
    last = at;
  }
  return {
    stage(next: SyncCheckStage) {
      if (finished || current === next || !knownKey(next, syncCheckStages))
        return;
      advance(clock());
      current = next;
    },
    finish(outcome: SyncCheckOutcome, category?: SyncCheckFailure) {
      if (finished) return;
      finished = true;
      const at = clock();
      advance(at);
      for (const stage of Object.keys(phases) as SyncCheckStage[])
        phases[stage] = snap(phases[stage] ?? 0);
      const row = readSyncCheck({
        outcome,
        failure: { stage: current, category },
        durationMs: snap(Math.max(0, at - started)),
        phasesMs: phases,
      });
      if (row) record(row);
    },
  };
}
