import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { resources } from '../scale-app/integrated/resources';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

function scan(code: number, output: string, beforeClose?: () => void) {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
    });
    queueMicrotask(() => {
      child.stdout.end(output);
      beforeClose?.();
      child.emit('close', code, null);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
}
it('retries a disappearing file once, never counting partial output', async () => {
  const guard = resources('.', false);
  scan(1, '4096 partial');
  scan(0, '32 complete');
  await guard.finish();
  expect(guard.highestKiB).toBe(32);
  expect(spawn).toHaveBeenCalledTimes(2);
});
it('does not restart the deadline when retrying a scan', async () => {
  const timeout = new AbortController();
  const duration = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(timeout.signal);
  scan(1, '1 partial');
  const expired = Error('Original deadline expired');
  scan(0, '32 complete', () => timeout.abort(expired));
  await expect(resources('.', false).finish()).rejects.toBe(expired);
  expect(duration).toHaveBeenCalledTimes(1);
  expect(duration).toHaveBeenCalledWith(5000);
});
it('stops after the second failed scan', async () => {
  scan(1, '1 partial');
  scan(1, '2 partial');
  await expect(resources('.', false).finish()).rejects.toThrow('du exited');
  expect(spawn).toHaveBeenCalledTimes(2);
});
it('applies the original disk limit even after a retry', async () => {
  vi.stubEnv('SCRATCHTREE_INTEGRATED_MAX_MB', '1');
  const guard = resources('.', false);
  scan(1, '1 partial');
  scan(0, '1000 complete');
  await expect(guard.finish()).rejects.toThrow('storage budget');
  expect(guard.storageBudgetExceeded).toBe(true);
});
