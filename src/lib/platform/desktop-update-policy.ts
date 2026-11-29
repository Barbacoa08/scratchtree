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

export function observeAutomaticUpdates(
  observeAccount: Observe<string | null>,
  checkGrant: (account: string) => Promise<boolean>,
  listener: (eligible: boolean) => void,
): () => void {
  let active: string | null = null;
  let generation = 0;
  const stop = observeAccount((account) => {
    if (active === account) return;
    active = account;
    const request = ++generation;
    listener(false);
    if (account)
      void checkGrant(account)
        .then((allowed) => {
          if (request === generation && allowed) listener(true);
        })
        .catch(() => {
          // Local settings failure leaves automatic checks disabled.
        });
  });
  return () => {
    generation++;
    stop();
  };
}
