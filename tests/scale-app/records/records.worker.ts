import { CatalogDatabase } from '../../../src/lib/catalog/database';
import { catalogFailureCategory } from '../../../src/lib/catalog/cloud-diagnostic-error';
import { check } from '../../../src/lib/catalog/transfer-validation';
import { syncCatalog } from '../../../src/lib/catalog/cloud-sync';
import type {
  WorkerReply,
  WorkerRequest,
  PassRequest,
} from '../../../src/lib/catalog/cloud-pass';
import { mergeRecords } from './appends';
import { recordDelta } from '../../../src/lib/catalog/record-layout';
import { segment, equal } from '../../../src/lib/catalog/cloud-journal';
import type {
  CatalogPort,
  Head,
} from '../../../src/lib/catalog/cloud-protocol';
import {
  channel,
  serve,
  type Editor,
  type Journal,
  type Pages,
} from './control';

function transport(port: MessagePort, signal: AbortSignal): CatalogPort {
  const editor = channel<Editor>(port, signal);
  let active: Parameters<CatalogPort['publish']>[3];
  let guard: (() => Promise<void>) | undefined;
  let confirmed: { head: Head; bytes: Uint8Array } | undefined;
  serve<Journal>(
    port,
    {
      async guard() {
        check(guard);
        await guard();
      },
      async full() {
        check(active);
        return active.data;
      },
      async delta(pages) {
        try {
          check(active?.prior && proposal);
          const load = channel<Pages>(pages, signal);
          return await recordDelta(
            proposal.library,
            active.prior,
            active.data,
            (prefix) => load('load', prefix),
          );
        } finally {
          pages.close();
        }
      },
    },
    signal,
  );
  let proposal: Parameters<CatalogPort['publish']>[0] | undefined;
  return {
    head: () => editor('head'),
    async prepare() {
      return [];
    },
    async put() {
      throw Error('Records publish in one transaction.');
    },
    async get(head, index) {
      if (confirmed && equal(head, confirmed.head))
        return segment(confirmed.bytes, index, head);
      return editor('get', head, index);
    },
    async publish(p, bytes, beforeInsert, frozen) {
      check(
        !active &&
          frozen &&
          bytes !== undefined &&
          frozen.bytes.length === p.size,
      );
      active = frozen;
      guard = beforeInsert;
      proposal = p;
      confirmed = undefined;
      try {
        const { result, reused } = await editor(
          'publish',
          p,
          bytes,
          !!guard,
          !!frozen.prior,
        );
        if (reused) {
          check(result.status === 'accepted');
          confirmed = { head: result.head, bytes: frozen.bytes };
        }
        return result;
      } finally {
        active = undefined;
        guard = undefined;
        proposal = undefined;
      }
    },
  };
}

const send = (reply: WorkerReply) => self.postMessage(reply);
let permit: ((allow: boolean) => void) | undefined;
let installed: (() => void) | undefined;
let session: { port: MessagePort } | undefined;
let started = false;
self.onmessage = ({
  data,
}: MessageEvent<WorkerRequest | { port: MessagePort }>) => {
  if ('port' in data) {
    check(!session && !started);
    session = data;
    return;
  }
  switch (data.kind) {
    case 'start':
      check(session && !started);
      started = true;
      void run(data.request, session);
      break;
    case 'allow':
    case 'deny':
      check(permit);
      permit(data.kind === 'allow');
      permit = undefined;
      break;
    case 'installed':
      check(installed);
      installed();
      installed = undefined;
      break;
    default:
      throw Error('Unexpected record worker message.');
  }
};

async function run(request: PassRequest, session: { port: MessagePort }) {
  const { port } = session;
  const { account } = request;
  const station = new CatalogDatabase(request.name);
  const owner = new AbortController();
  try {
    check(location.hostname === '127.0.0.1');
    send({ kind: 'stage', stage: 'discovery' });
    await station.open();
    const result = await syncCatalog(
      station,
      account,
      transport(port, owner.signal),
      {
        signal: owner.signal,
        checked: request.checked,
        mergeIncoming: mergeRecords,
        expectedEpoch: request.expectedEpoch,
        consent: request.consent,
        sweepAt: request.sweepAt,
        adopt: async (commit) => {
          const ok = await new Promise<boolean>((resolve) => {
            permit = resolve;
            send({ kind: 'ready' });
          });
          check(ok);
          const manifest = await commit();
          await new Promise<void>((resolve) => {
            installed = resolve;
            send({ kind: 'committed', manifest });
          });
        },
      },
    );
    send({ kind: 'done', result });
  } catch (error) {
    if (
      error instanceof Error &&
      [
        'The saved catalogs contain incompatible changes.',
        'Review competing note changes.',
      ].includes(error.message)
    )
      send({ kind: 'conflict' });
    else send({ kind: 'failed', category: catalogFailureCategory(error) });
  } finally {
    owner.abort();
    station.close();
    port.close();
  }
}
