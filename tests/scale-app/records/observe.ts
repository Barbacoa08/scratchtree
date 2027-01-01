import type { Page } from '@playwright/test';

// Only the disposable Chromium fixture observes these messages. Count method
// names without retaining payloads. Simulate a worker error before a delta
// is delivered, so no write can have reached the provider yet.
declare global {
  interface Window {
    recordProbe: { deltas: number; full: number; interrupt: boolean };
  }
}
export async function observe(page: Page) {
  await page.evaluate(() => {
    const probe = (window.recordProbe = {
      deltas: 0,
      full: 0,
      interrupt: false,
    } as Window['recordProbe']);
    let worker: Worker | undefined;
    window.Worker = class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (String(url).includes('records.worker-')) worker = this;
      }
    };
    const send = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (
      this: MessagePort,
      ...args: Parameters<typeof send>
    ) {
      const message = args[0];
      if (message?.method === 'full') probe.full++;
      if (message?.method === 'delta') {
        probe.deltas++;
        if (probe.interrupt && worker) {
          probe.interrupt = false;
          worker.dispatchEvent(new ErrorEvent('error'));
          return;
        }
      }
      return Reflect.apply(send, this, args);
    } as typeof send;
  });
}
