import type { arm } from '../../performance/catalog/workspace-checks';

type Action = Parameters<typeof arm>[0]['action'];
declare global {
  interface Window {
    scaleAction?: Action;
    scaleInput?: { timeStamp: number; dispatchDelay: number | null };
  }
}

// Keep the existing capture-listener clock intact. The browser event clock
// is a second origin for the same endpoints. It may exclude earlier input
// work and clock precision depends on the browser.
export function installInputClock() {
  for (const type of ['keydown', 'pointerdown', 'input'])
    window.addEventListener(
      type,
      (event) => {
        const action = window.scaleAction;
        const start = window.startMeasurement;
        if (start && action && !window.scaleInput) {
          const expected =
            action === 'tree'
              ? 'pointerdown'
              : action === 'search'
                ? 'input'
                : 'keydown';
          if (
            event.type === expected &&
            (action !== 'trash' || (event as KeyboardEvent).key === 'Backspace')
          ) {
            const now = performance.now();
            // Some browsers report Unix epoch timestamps. Omit incomparable
            // values and tolerate up to two milliseconds of clock rounding.
            const stamp =
              event.timeStamp > 1e12
                ? event.timeStamp - performance.timeOrigin
                : event.timeStamp;
            window.scaleInput = {
              timeStamp: event.timeStamp,
              dispatchDelay:
                stamp > 0 && stamp <= now + 2 ? Math.max(0, now - stamp) : null,
            };
          }
        }
        start?.(event);
      },
      true,
    );
}
