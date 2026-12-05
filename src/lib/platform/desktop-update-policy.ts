type Observe<T> = (listener: (value: T) => void) => () => void;

function nextHour(now: number): number {
  const local = new Date(now);
  const elapsed =
    (local.getMinutes() * 60 + local.getSeconds()) * 1000 +
    local.getMilliseconds();
  return now + 3_600_000 - elapsed;
}

export function scheduleDesktopUpdates(
  check: (when: 'startup' | 'hour') => void,
) {
  let due = nextHour(Date.now());
  let timer: ReturnType<typeof setTimeout>;
  let stopped = false;

  function resume() {
    if (stopped) return;
    clearTimeout(timer);
    const now = Date.now();
    const overdue = now >= due;
    due = nextHour(now);
    timer = setTimeout(resume, due - now);
    if (overdue) check('hour');
  }

  resume();
  check('startup');
  return {
    resume,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

export type DesktopUpdateAccess = {
  account: string;
  // Omitted for the legacy alpha grant, null for ineligible billing coverage.
  paidUntil?: number | null;
} | null;

export type AutomaticDesktopUpdate = {
  current(): boolean;
  verify(): Promise<boolean>;
};
export type DesktopUpdateSchedule = ReturnType<typeof scheduleDesktopUpdates>;

export function observeMacAutomaticUpdates(
  observeAccess: Observe<DesktopUpdateAccess>,
  checkAlphaGrant: (account: string) => Promise<boolean>,
  refreshBilling: (account: string) => Promise<void>,
  check: (stillAllowed: AutomaticDesktopUpdate) => void,
): DesktopUpdateSchedule {
  type Scope = {
    account: string;
    billed: boolean;
    paidUntil?: number | null;
    admission: number;
    schedule?: DesktopUpdateSchedule;
    refreshing?: Promise<void>;
    checkAfterRefresh: boolean;
  };
  let active: Scope | undefined;
  let stopped = false;

  const covered = ({ paidUntil }: Scope) =>
    paidUntil != null && paidUntil > Date.now();

  function request(scope: Scope) {
    const admission = scope.admission;
    const ownsAdmission = () =>
      scope === active && admission === scope.admission;
    const current = () =>
      ownsAdmission() &&
      (!scope.billed || (!scope.refreshing && covered(scope)));
    check({
      current,
      async verify() {
        if (!ownsAdmission()) return false;
        if (scope.billed) {
          await scope.refreshing;
          return current();
        }
        const allowed = await checkAlphaGrant(scope.account);
        return allowed && current();
      },
    });
  }

  function refresh(scope: Scope, due: boolean) {
    scope.checkAfterRefresh ||= due;
    if (scope.refreshing) return;
    const previouslyCovered = covered(scope);
    const admission = scope.admission;
    scope.refreshing = Promise.resolve().then(async () => {
      if (scope !== active) return;
      try {
        await refreshBilling(scope.account);
      } catch {
        // A failed refresh cannot authorize an offer using the older receipt.
        scope.paidUntil = null;
        scope.admission++;
      } finally {
        scope.refreshing = undefined;
      }
      const discover =
        scope.checkAfterRefresh ||
        !previouslyCovered ||
        scope.admission !== admission;
      scope.checkAfterRefresh = false;
      if (scope === active && discover && covered(scope)) request(scope);
    });
  }

  const unsubscribe = observeAccess((access) => {
    if (stopped) return;
    const billed = access?.paidUntil !== undefined;
    if (
      active &&
      access?.account === active.account &&
      billed === active.billed
    ) {
      const before = covered(active);
      active.paidUntil = access.paidUntil;
      const after = covered(active);
      if (after !== before) {
        active.admission++;
        if (after && !active.refreshing) request(active);
      }
      return;
    }
    active?.schedule?.stop();
    active = undefined;
    if (!access) return;
    const scope: Scope = {
      account: access.account,
      billed,
      paidUntil: access.paidUntil,
      admission: 0,
      checkAfterRefresh: false,
    };
    active = scope;
    scope.schedule = scheduleDesktopUpdates(() => {
      if (scope.billed) refresh(scope, true);
      else request(scope);
    });
  });

  return {
    resume() {
      active?.schedule?.resume();
      if (active?.billed) refresh(active, false);
    },
    stop() {
      stopped = true;
      active?.schedule?.stop();
      active = undefined;
      unsubscribe();
    },
  };
}
