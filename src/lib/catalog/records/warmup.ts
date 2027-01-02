import type { Preparation } from './prepare';

export function recordWorker() {
  return new Worker(new URL('./records.worker.ts', import.meta.url), {
    type: 'module',
  });
}

export function recordWarmup() {
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function take() {
    clearTimeout(timer);
    const result = worker;
    worker = undefined;
    if (result) result.onerror = null;
    return result;
  }
  function cancel() {
    take()?.terminate();
  }
  function schedule(request: Preparation) {
    cancel();
    // Skip closely spaced local changes. Never shorten the network debounce.
    timer = setTimeout(() => {
      try {
        const owned = recordWorker();
        worker = owned;
        const discard = () => {
          if (worker === owned) cancel();
        };
        owned.onerror = discard;
        owned.postMessage(request);
        // A delayed account grant should not retain an idle snapshot.
        timer = setTimeout(discard, 5000);
      } catch {
        cancel();
      }
    }, 25);
  }
  return { schedule, take, cancel };
}
