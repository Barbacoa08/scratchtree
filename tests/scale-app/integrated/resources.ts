import { spawn } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import type { SpawnOptions } from 'node:child_process';

export function deadline<T>(label: string, ms: number, work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout>;
  const expiration = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(Error(label + ' exceeded ' + ms + ' ms.')),
      ms,
    );
  });
  return Promise.race([work, expiration]).finally(() => clearTimeout(timer));
}

// Each owned command has its own process group. Kill it and wait for its
// exit before removing files that it might still be writing.
export function command(
  file: string,
  args: string[],
  options: SpawnOptions,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const child = spawn(file, args, { ...options, detached: true });
    let output = '';
    child.stdout?.setEncoding('utf8').on('data', (data) => {
      output += data;
    });
    function stop() {
      if (child.pid === undefined) return;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH')
          child.kill('SIGKILL');
      }
    }
    signal.addEventListener('abort', stop, { once: true });
    let failure: Error | undefined;
    child.once('error', (error) => {
      failure = error;
    });
    child.once('close', (code, killedBy) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code !== 0)
        reject(Error(file + ' exited with ' + (killedBy ?? code) + '.'));
      else resolve(output);
    });
  });
}

function setting(name: string, fallback: number, maximum = Infinity) {
  const input = process.env[name];
  const megabytes = input === undefined ? fallback : Number(input);
  if (
    input?.trim() === '' ||
    !Number.isInteger(megabytes) ||
    megabytes < 1 ||
    megabytes > maximum
  )
    throw Error(
      name + ' requires a whole number of MB between 1 and ' + maximum + '.',
    );
  return megabytes * 1_000_000;
}

export function resources(root: string, full: boolean) {
  // Keep a fixed maximum, including when a developer configures a lower cap.
  const cap = full ? 6000 : 240;
  const budget = setting('SCRATCHTREE_INTEGRATED_MAX_MB', cap, cap);
  const floor = setting(
    'SCRATCHTREE_INTEGRATED_FREE_MB',
    full ? 12000 : 500,
    1_000_000,
  );
  const lifetimeMs = full ? 30 * 60_000 : 4 * 60_000;
  const controller = new AbortController();
  const stop = (reason: Error) => controller.abort(reason);
  let highestKiB = 0;
  let storageBudgetExceeded = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let monitoring = true;

  function sample() {
    return (pending ??= (async () => {
      // Browser compaction can remove a file between directory enumeration
      // and stat. Retry a failed scan once inside the original time budget.
      const scan = AbortSignal.timeout(5000);
      const measure = () => command('du', ['-sk', root], {}, scan);
      const amount = await measure().catch(() => {
        scan.throwIfAborted();
        return measure();
      });
      const used = /^(\d+)\s/.exec(amount)?.[1];
      if (used === undefined)
        throw Error('Could not measure the disposable directory.');
      highestKiB = Math.max(highestKiB, Number(used));
      if (Number(used) * 1024 > budget) {
        storageBudgetExceeded = true;
        throw Error(
          'Disposable directory exceeded its ' +
            budget +
            '-byte storage budget.',
        );
      }
    })().finally(() => {
      pending = undefined;
    }));
  }

  function monitor() {
    if (!monitoring) return;
    void sample()
      .catch(stop)
      .finally(() => {
        if (monitoring && !controller.signal.aborted)
          timer = setTimeout(monitor, 1000);
      });
  }

  return {
    signal: controller.signal,
    stop,
    budget,
    floor,
    lifetimeMs,
    get highestKiB() {
      return highestKiB;
    },
    get storageBudgetExceeded() {
      return storageBudgetExceeded;
    },
    async start() {
      const free = await deadline(
        'Free-space check',
        5000,
        statfs(root, { bigint: true }),
      );
      if (free.bavail * free.bsize < BigInt(floor))
        throw Error(
          'The temporary volume requires at least ' + floor + ' free bytes.',
        );
      await sample();
      timer = setTimeout(monitor, 1000);
    },
    async finish() {
      monitoring = false;
      clearTimeout(timer);
      await pending?.catch(() => {});
      await sample();
    },
  };
}
