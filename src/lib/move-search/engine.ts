import type { MoveSearchDocument } from './minisearch-index';

type Command =
  | { type: 'replace'; docs: MoveSearchDocument[] }
  | { type: 'update'; upserts: MoveSearchDocument[]; removed: string[] }
  | { type: 'search'; query: string };

export type WorkerRequest = Command & { id: number };

export type WorkerReply =
  { id: number; result?: string[] } | { id: number; error: string };

export function createEngine() {
  const worker = new Worker(
    new URL('./minisearch.worker.ts', import.meta.url),
    {
      type: 'module',
    },
  );
  let nextId = 0;
  let stopped: Error | undefined;
  const pending = new Map<
    number,
    {
      resolve: (result?: string[]) => void;
      reject: (error: Error) => void;
    }
  >();

  function stop(error: Error): void {
    if (stopped) return;
    stopped = error;
    worker.terminate();
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if ('error' in data) request.reject(new Error(data.error));
    else request.resolve(data.result);
  };
  worker.onerror = (event) => {
    event.preventDefault();
    stop(new Error(event.message || 'The Move search worker failed.'));
  };
  worker.onmessageerror = () => {
    stop(new Error('Could not read the Move search response.'));
  };

  function send(command: Command): Promise<string[] | undefined> {
    if (stopped) return Promise.reject(stopped);
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ ...command, id } satisfies WorkerRequest);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  }

  return {
    async replace(docs: MoveSearchDocument[]): Promise<void> {
      await send({ type: 'replace', docs });
    },

    async update(
      upserts: MoveSearchDocument[],
      removed: string[],
    ): Promise<void> {
      await send({ type: 'update', upserts, removed });
    },

    async search(query: string): Promise<string[]> {
      const result = await send({ type: 'search', query });
      if (!result) throw new Error('The Move search returned no result.');
      return result;
    },

    dispose(): void {
      stop(new Error('The Move search worker was disposed.'));
    },
  };
}
