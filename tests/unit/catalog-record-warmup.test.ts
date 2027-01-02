import { afterEach, expect, it, vi } from 'vitest';
import type { Preparation } from '../../src/lib/catalog/records/prepare';
import { recordWarmup } from '../../src/lib/catalog/records/warmup';

const request = {
  kind: 'prepare',
  name: 'local',
  epoch: 'current',
} as Preparation;
function setup() {
  vi.useFakeTimers();
  const created: FakeWorker[] = [];
  class FakeWorker {
    terminate = vi.fn();
    postMessage = vi.fn();
    onerror: (() => void) | null = null;
    constructor() {
      created.push(this);
    }
  }
  vi.stubGlobal('Worker', FakeWorker);
  const warm = recordWarmup();
  return { created, warm };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('drops superseded preparation and hands off the current worker only once', () => {
  const { warm, created } = setup();
  warm.schedule(request);
  warm.cancel();
  vi.advanceTimersByTime(100);
  expect(created).toHaveLength(0);
  warm.schedule(request);
  vi.advanceTimersByTime(100);
  expect(created[0].postMessage).toHaveBeenCalledWith(request);
  const delayedError = created[0].onerror!;
  warm.schedule(request);
  expect(created[0].terminate).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(100);
  delayedError();
  expect(warm.take()).toBe(created[1]);
  expect(warm.take()).toBeUndefined();
  vi.runAllTimers();
  warm.cancel();
  expect(created[1].terminate).not.toHaveBeenCalled();
});

it('discards a failed or abandoned worker and leaves normal sync available', () => {
  const { warm, created } = setup();
  warm.schedule(request);
  vi.advanceTimersByTime(100);
  created[0].onerror!();
  expect(warm.take()).toBeUndefined();
  warm.schedule(request);
  vi.runAllTimers();
  for (const worker of created) expect(worker.terminate).toHaveBeenCalledOnce();
  expect(warm.take()).toBeUndefined();
});
