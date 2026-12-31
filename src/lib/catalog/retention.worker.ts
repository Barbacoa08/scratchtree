import { CatalogDatabase } from './database';
import { prepareBatchedLocalSweep } from './retention';
import type { RetentionReply, RetentionRequest } from './retention-scheduler';

const worker = globalThis as unknown as {
  onmessage: (event: MessageEvent<RetentionRequest>) => void;
  postMessage(reply: RetentionReply): void;
  close(): void;
};

worker.onmessage = ({ data }) => {
  if (data.kind === 'start') void prepare(data);
};

function waitForPermit() {
  return new Promise<string>((resolve) => {
    worker.onmessage = ({ data }) => {
      if (data.kind === 'allow') resolve(data.id);
    };
  });
}

async function prepare(request: Extract<RetentionRequest, { kind: 'start' }>) {
  const db = new CatalogDatabase(request.name);
  try {
    // The foreground cancels by terminating this dedicated worker. All
    // preparation is read-only, and each permitted batch commits atomically.
    let commit;
    try {
      commit = await prepareBatchedLocalSweep(
        db,
        new AbortController().signal,
        request.expected,
      );
    } catch {
      worker.postMessage({ kind: 'failed' });
      return;
    }
    if (!commit) {
      worker.postMessage({ kind: 'skipped' });
      return;
    }
    let approved = waitForPermit();
    worker.postMessage({ kind: 'ready' });
    for (;;) {
      let batch;
      try {
        batch = await commit(await approved);
      } catch {
        worker.postMessage({ kind: 'failed' });
        return;
      }
      if (batch.more) approved = waitForPermit();
      // A lost reply after commit is ambiguous. Do not report it as a rollback.
      worker.postMessage({ kind: 'committed', ...batch });
      if (!batch.more) return;
    }
  } finally {
    db.close();
    worker.close();
  }
}
