import type { WorkerReply, WorkerRequest } from './engine';
import { createMoveIndex } from './minisearch-index';

const index = createMoveIndex();

self.addEventListener('message', ({ data }: MessageEvent<WorkerRequest>) => {
  const { id } = data;
  try {
    switch (data.type) {
      case 'replace':
        index.replace(data.docs);
        break;
      case 'update':
        index.update(data.upserts, data.removed);
        break;
      case 'search': {
        self.postMessage({
          id,
          result: index.search(data.query),
        } satisfies WorkerReply);
        return;
      }
    }
    self.postMessage({ id } satisfies WorkerReply);
  } catch (error) {
    self.postMessage({
      id,
      error: error instanceof Error ? error.message : 'The Move search failed.',
    } satisfies WorkerReply);
  }
});
