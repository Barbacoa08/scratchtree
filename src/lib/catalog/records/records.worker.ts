import { nativeCatalog, webCatalog, permittedIssuer } from '../build-policy';
import { CatalogDatabase } from '../database';
import { catalogFailureCategory } from '../cloud-diagnostic-error';
import { check } from '../transfer-validation';
import { prepare, type Preparation } from './prepare';
import { syncCatalog } from '../cloud-sync';
import type { WorkerReply, WorkerRequest, PassRequest } from '../cloud-pass';
import { mergeRecords } from './appends';
import { recordDelta } from '../record-layout';
import { segment, equal } from '../cloud-journal';
import type { CatalogPort, Head } from '../cloud-protocol';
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
    provesTipOnPublish: true,
    recordSnapshots: true,
    head: () => editor('head'),
    verifiedIncoming: (head) => editor('verifiedIncoming', head),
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
let preparing: { name: string; result: ReturnType<typeof prepare> } | undefined;
self.onmessage = ({
  data,
}: MessageEvent<Preparation | WorkerRequest | { port: MessagePort }>) => {
  if ('kind' in data && data.kind === 'prepare') {
    check(!started && !session && !preparing);
    preparing = {
      name: data.name,
      result: prepare(data).catch(() => undefined),
    };
    return;
  }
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
    check((nativeCatalog || webCatalog) && permittedIssuer(request.url));
    send({ kind: 'stage', stage: 'discovery' });
    await station.open();
    const result = await syncCatalog(
      station,
      account,
      transport(port, owner.signal),
      {
        signal: owner.signal,
        checked: request.checked,
        prepared:
          request.batchBase && preparing?.name === request.name
            ? await preparing.result
            : undefined,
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
