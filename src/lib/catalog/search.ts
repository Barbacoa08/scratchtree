import type { CatalogDatabase, Receipt, SnapshotHeader } from './database';
import type {
  SearchOperation,
  SearchReply,
  SearchRequest,
  SearchResponse,
  SearchResult,
  SearchScope,
} from './search-protocol';

/** Disposable large-catalog pilot. Only the worker reads or indexes saved source. */
export class CatalogSearch {
  #worker?: Worker;
  #closed = false;
  #ready = false;
  #nextId = 0;
  #pending = new Map<
    number,
    {
      resolve: (result: SearchReply | undefined) => void;
      reject: (error: unknown) => void;
    }
  >();

  constructor(private readonly db: CatalogDatabase) {}

  get ready(): boolean {
    return this.#ready;
  }

  async build(bound: SnapshotHeader): Promise<void> {
    if (this.#closed) throw Error('Search is closed.');
    this.#reset(Error('Search build was superseded.'));
    const worker = new Worker(new URL('./search.worker.ts', import.meta.url), {
      type: 'module',
    });
    this.#worker = worker;
    worker.onmessage = ({ data }: MessageEvent<SearchResponse>) => {
      if (worker !== this.#worker) return;
      const pending = this.#pending.get(data.id);
      if (!pending) return;
      this.#pending.delete(data.id);
      if ('error' in data) pending.reject(Error(data.error));
      else pending.resolve(data.result);
    };
    worker.onerror = (event) => {
      if (worker === this.#worker)
        this.#reset(Error(event.message || 'Search worker failed.'));
    };
    worker.onmessageerror = () => {
      if (worker === this.#worker)
        this.#reset(Error('Search worker response could not be read.'));
    };
    try {
      await this.#request({ kind: 'build', database: this.db.name, bound });
      if (worker !== this.#worker)
        throw Error('Search worker changed during the build.');
      this.#ready = true;
    } catch (error) {
      if (worker === this.#worker) this.#reset(error);
      throw error;
    }
  }

  async update(receipt: Receipt): Promise<void> {
    await this.#request({ kind: 'update', receipt });
  }

  async catchUp(bound: SnapshotHeader): Promise<SnapshotHeader> {
    const result = await this.#request({ kind: 'catch-up', bound });
    if (!result || !('sequence' in result))
      throw Error('Search catch-up returned no revision.');
    return result;
  }

  async query(text: string, scope: SearchScope): Promise<SearchResult> {
    const result = await this.#request({ kind: 'query', text, scope });
    if (!result || !('matches' in result))
      throw Error('Search worker returned no result.');
    return result;
  }

  async moveQuery(
    text: string,
    bound: SnapshotHeader,
    excluded: string[],
    signal: AbortSignal,
  ): Promise<string[]> {
    const result = await this.#request(
      { kind: 'move-query', text, bound, excluded },
      signal,
    );
    if (!Array.isArray(result)) throw Error('Move search returned no result.');
    return result;
  }

  close(): void {
    this.#closed = true;
    this.#reset(Error('Search is closed.'));
  }

  #request(
    operation: SearchOperation,
    signal?: AbortSignal,
  ): Promise<SearchReply | undefined> {
    signal?.throwIfAborted();
    const worker = this.#worker;
    if (!worker) return Promise.reject(Error('Search is unavailable.'));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const abort = () => {
        if (!this.#pending.delete(id)) return;
        cleanup();
        reject(signal?.reason);
        try {
          worker.postMessage({
            kind: 'cancel-move',
            id,
          } satisfies SearchRequest);
        } catch {
          // The local request is already cancelled if the worker has stopped.
        }
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.#pending.set(id, {
        resolve: (result) => {
          cleanup();
          resolve(result);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      try {
        worker.postMessage({ ...operation, id } satisfies SearchRequest);
      } catch (error) {
        this.#pending.delete(id);
        cleanup();
        reject(error);
      }
    });
  }

  #reset(error: unknown): void {
    const worker = this.#worker;
    this.#worker = undefined;
    this.#ready = false;
    worker?.terminate();
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
  }
}
