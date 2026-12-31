import { catalogFiles } from '../../src/lib/catalog/browser-files';
import type { Receipt } from '../../src/lib/catalog/database';
import {
  withRetention,
  type RetentionReply,
  type RetentionRequest,
} from '../../src/lib/catalog/retention-scheduler';
import { openCatalogProfile } from '../../src/lib/catalog/workspace';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import { CatalogDatabase, seed } from './catalog-transfer';

export { item } from './items';
export * from './catalog-transfer';
export { LIMITS } from '../../src/lib/catalog/database';
export { WorkspaceController };
export {
  prepareLocalSweep,
  sweepLocalCatalog,
} from '../../src/lib/catalog/retention';

export async function exerciseScheduledRetention(
  scenario:
    | 'edit'
    | 'close'
    | 'account'
    | 'lost'
    | 'busy'
    | 'between'
    | 'survivor'
    | 'move'
    | 'lost-submit',
) {
  const { db, profile, session } = await seed();
  const { epoch } = session.bound;
  const peer = new CatalogDatabase(db.name);
  const child = (
    await peer.headers.where('epoch').equals(epoch).toArray()
  ).find((item) => item.parentId !== null)!;
  const cancel = new AbortController();
  const binding = await openCatalogProfile(
    db,
    profile,
    catalogFiles(db, profile),
    cancel.signal,
  );
  const workspace = withRetention(
    binding.workspace,
    db,
    binding,
    cancel.signal,
  );
  const controller = new WorkspaceController(workspace.repository);
  const NativeWorker = globalThis.Worker;
  let permits = 0;
  let workers = 0;
  let holdReady!: (release: () => void) => void;
  const waiting = new Promise<() => void>((resolve) => {
    holdReady = resolve;
  });
  const failReceiptRead = (receipt: Receipt | undefined) => {
    if (receipt?.command.change.kind !== 'retention') return receipt;
    db.receipts.hook('reading').unsubscribe(failReceiptRead);
    throw Error('Injected outcome read failure');
  };
  globalThis.Worker = class extends NativeWorker {
    readonly maintenance: boolean;

    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      this.maintenance = String(url).includes('retention.worker');
      if (!this.maintenance) return;
      workers++;
      this.addEventListener(
        'message',
        (event: MessageEvent<RetentionReply>) => {
          if (!event.isTrusted) return;
          if (
            event.data.kind === 'ready' &&
            workers === 1 &&
            (scenario === 'move' ||
              scenario === 'edit' ||
              scenario === 'close' ||
              scenario === 'busy' ||
              scenario === 'between')
          ) {
            event.stopImmediatePropagation();
            holdReady(() => {
              this.dispatchEvent(
                new MessageEvent('message', { data: event.data }),
              );
              if (scenario === 'between')
                this.dispatchEvent(new ErrorEvent('error'));
            });
          }
          if (
            event.data.kind === 'committed' &&
            (scenario === 'lost' || scenario === 'lost-submit')
          ) {
            event.stopImmediatePropagation();
            db.receipts.hook('reading', failReceiptRead);
            this.dispatchEvent(new ErrorEvent('error'));
          }
        },
      );
    }

    postMessage(request: RetentionRequest) {
      if (this.maintenance && request.kind === 'allow') {
        permits++;
        if (scenario === 'lost-submit') {
          controller.editSource('Capture while committing');
          void controller.save();
        }
      }
      super.postMessage(request);
    }
  };
  try {
    if (!(await controller.start())) throw Error(controller.state.error);
    if (scenario === 'account')
      await peer.table('manifest').put({ key: 'catalog-account-v1' });
    if (
      scenario === 'edit' &&
      !(await controller.openLocation({
        scope: 'trash',
        itemId: child.parentId,
      }))
    ) {
      throw Error(controller.state.error);
    }
    if (scenario === 'survivor') {
      if (
        !(await controller.openLocation({
          scope: 'trash',
          itemId: child.parentId,
        })) ||
        !(await controller.openTree(null))
      )
        throw Error(controller.state.error);
      if (
        controller.state.buffers['compose:' + child.parentId]?.source !==
        'draft'
      )
        throw Error('Missing original survivor');
    }
    workspace.attachController(controller);
    if (scenario === 'move') {
      const release = await waiting;
      const index = binding.index;
      const original = index.openMove;
      let cancelRead!: () => void;
      index.openMove = () =>
        new Promise((_, reject) => {
          cancelRead = () => reject(Error('Test move cancelled'));
        });
      const read = controller.openIndexedMove([child.id])?.catch(() => {});
      release();
      await workspace.retention;
      cancelRead();
      await read;
      index.openMove = original;
    }
    if (scenario === 'edit') {
      const ready = await waiting;
      controller.editContext(child.id, 'Input during preparation');
      ready();
    } else if (scenario === 'busy' || scenario === 'between') {
      const release = await waiting;
      if (scenario === 'busy') controller.editSource('Keep this live draft');
      release();
    } else if (scenario === 'close') {
      await waiting;
      cancel.abort();
    }
    await workspace.retention;
    if (scenario === 'lost-submit') {
      if (
        !controller.state.catalogRecovery?.includes('Capture while committing')
      )
        throw Error('The interrupted submission must be exportable');
      let edited = false;
      const unsubscribe = controller.subscribe(({ operation }) => {
        if (!edited && operation === 'save') {
          edited = true;
          controller.editSource('Draft during retry');
        }
      });
      try {
        if (!(await controller.flush())) throw Error(controller.state.error);
      } finally {
        unsubscribe();
      }
      if (
        !edited ||
        controller.state.pendingCaptures.length ||
        (await peer.drafts.get([epoch, 'compose']))?.markdown !==
          'Draft during retry' ||
        (await peer.sources.toArray()).filter(
          (s) => s.markdown === 'Capture while committing',
        ).length !== 1
      )
        throw Error(
          'Retry did not protect the exact capture and newer input before returning',
        );
    }
    if (scenario === 'lost') {
      if (!controller.state.catalogRecovery)
        throw Error('Did not retain the interrupted handoff for Retry');
      controller.editSource('Input during recovery');
    }
    if (scenario === 'edit' || scenario === 'lost') {
      if (!(await controller.flush())) throw Error(controller.state.error);
    }
    if (
      scenario === 'survivor' &&
      controller.state.buffers['compose:' + child.parentId]?.source !== 'draft'
    )
      throw Error('Dropped surviving buffer');
    if (
      scenario === 'busy' &&
      (await peer.drafts.get([epoch, 'compose']))?.markdown !==
        'Keep this live draft'
    )
      throw Error('Missing durable draft');
    const receipts = await peer.receipts.where('epoch').equals(epoch).toArray();
    return {
      permits,
      workers,
      retained: (await peer.sources.get([epoch, child.key]))?.markdown,
      recovery: (
        await peer.recovery.where('epoch').equals(epoch).toArray()
      ).map(({ record }) =>
        record.kind === 'library' ? null : record.markdown,
      ),
      sweeps: receipts.filter(
        ({ command }) => command.change.kind === 'retention',
      ).length,
    };
  } finally {
    globalThis.Worker = NativeWorker;
    controller.dispose();
    workspace.close();
    peer.close();
    await db.delete();
  }
}
