import { CatalogDatabase } from '../../../src/lib/catalog/database';
import { executable } from '../../../src/lib/catalog/structure-receipt';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { stageLibrary, exportLibrary, restoreLibrary } from './transfer';
import { profile, uuid } from './workload';
import { reconnect, type Link } from './reconnect';

const disposable = () =>
  new CatalogDatabase('scratchtree-synthetic-catalog-' + crypto.randomUUID());
function notes() {
  return {
    items: Array.from({ length: 4 }, (_, i) => ({
      id: uuid(i),
      position: i,
      parentId: null,
      kind: 'note' as const,
      markdown: 'Initial ' + i,
      done: false,
      createdAt: 1,
      updatedAt: 1,
      color: null,
      deletedAt: null,
      restoreIndex: null,
      restoreParentId: null,
    })),
    drafts: [
      { key: uuid(1), markdown: 'Pending draft 雪', revision: 1, updatedAt: 9 },
    ],
    groups: [{ id: 'favorites', name: 'Favorites', itemIds: [uuid(2)] }],
    purgedIds: [uuid(55)],
    undoDeleteIds: [],
  };
}
async function fixture() {
  const local = disposable(),
    peer = disposable();
  const a = await stageLibrary(local, profile, notes(), null);
  const b = await stageLibrary(peer, profile, notes(), null);
  const session = await CatalogSession.open(local, profile);
  for (let i = 0; i < 4; i++)
    await session.commit(
      session.command({ kind: 'done', id: uuid(i), version: 0, done: true }),
    );
  const link: Link = {
    localEpoch: a.epoch,
    peerEpoch: b.epoch,
    profile,
    historyAt: Date.now(),
  };
  return { local, peer, link };
}
async function rejected(work: () => Promise<unknown>, pattern: RegExp) {
  try {
    await work();
  } catch (error) {
    if (pattern.test(String(error))) return;
    throw error;
  }
  throw Error('Expected refusal: ' + pattern);
}
async function pending(db: CatalogDatabase) {
  return (await CatalogSession.open(db, profile)).info.pending;
}
async function changeSource(db: CatalogDatabase, id: string) {
  const s = await CatalogSession.open(db, profile);
  await s.commit(
    s.command({
      kind: 'edit',
      id,
      version: (await s.header(id)).version,
      markdown: 'Other device 🌲',
      draft: { key: id, revision: 0 },
    }),
  );
}
async function backup(db: CatalogDatabase) {
  const s = await CatalogSession.open(db, profile);
  const chunks: Uint8Array[] = [];
  for await (const chunk of exportLibrary(db, profile, s.bound))
    chunks.push(chunk);
  return chunks;
}

async function transferChecks(local: CatalogDatabase) {
  local.close();
  await local.open();
  const before = await CatalogSession.open(local, profile);
  const chunks = await backup(local);
  const original = await local.receipts
    .where('[epoch+sequence]')
    .equals([before.info.epoch, 2])
    .first();
  if (!original?.confirmation || before.info.confirmed?.through !== 4)
    throw Error('Missing preserved confirmation.');
  const key: [string, string] = [original.epoch, original.id];
  const rejectBoth = async () => {
    await rejected(
      () => backup(local),
      /receipt|confirmation|journal|pending/i,
    );
    await rejected(
      () => restoreLibrary(local, profile, chunks, before.bound),
      /receipt|confirmation|journal|pending/i,
    );
    if ((await local.manifest.get('active'))?.epoch !== before.bound.epoch)
      throw Error('Replaced an unsafe catalog.');
  };
  const interrupted = exportLibrary(local, profile, before.bound);
  if ((await interrupted.next()).done) throw Error('No stream payload.');
  await local.receipts.delete(key);
  await rejected(() => interrupted.next(), /journal/i);
  await rejectBoth();
  await local.receipts.put({ ...original, sequence: 5 });
  await rejectBoth();
  const { confirmation, ...unconfirmed } = original;
  await local.receipts.put(unconfirmed);
  await rejectBoth();
  await local.receipts.put({
    ...original,
    confirmation: { ...confirmation, done: !confirmation.done },
  });
  await rejectBoth();
  await local.receipts.put({
    ...original,
    confirmation: {
      ...confirmation,
      witness: { ...confirmation.witness, id: crypto.randomUUID() },
    },
  });
  await rejectBoth();
  await local.receipts.put(original);
  await local.manifest.update('active', {
    confirmed: { ...before.info.confirmed, through: 3 },
  });
  await rejectBoth();
  await local.manifest.put(before.info);
  async function* damageAtPublication() {
    yield* chunks;
    await local.receipts.delete(key);
  }
  await rejected(
    () => restoreLibrary(local, profile, damageAtPublication(), before.bound),
    /journal/i,
  );
  if ((await local.manifest.get('active'))?.epoch !== before.bound.epoch)
    throw Error('Replaced a changed catalog.');
  await local.receipts.put(original);
  const replacement = await restoreLibrary(
    local,
    profile,
    chunks,
    before.bound,
  );
  local.close();
  await local.open();
  const restored = await CatalogSession.open(local, profile);
  if (
    replacement.epoch === before.bound.epoch ||
    restored.info.epoch !== replacement.epoch ||
    restored.info.pending ||
    restored.info.sequence ||
    restored.info.confirmed ||
    !(await restored.lookup([0, 1, 2, 3].map(uuid))).every(
      (item, i) => item.done && item.markdown === 'Initial ' + i,
    )
  )
    throw Error('Incorrect restored state.');
  const result = await backup(local);
  if (
    chunks.length !== result.length ||
    chunks.some(
      (chunk, i) =>
        chunk.length !== result[i].length ||
        chunk.some((byte, j) => byte !== result[i][j]),
    )
  )
    throw Error('Changed backup bytes.');
  return 'identical';
}
async function interruptions() {
  const { local, peer, link } = await fixture();
  try {
    await rejected(
      () =>
        reconnect(local, peer, link, {
          batch: 2,
          afterAdmission: async (through) => {
            if (through === 4) throw Error('Reply lost');
          },
        }),
      /Reply lost/,
    );
    local.close();
    peer.close();
    await local.open();
    await peer.open();
    const partial = await pending(local);
    await rejected(() => backup(local), /Outstanding/);
    await local.manifest.update('active', { pending: 0 });
    await rejected(
      () => backup(local),
      /receipt|confirmation|journal|pending/i,
    );
    await local.manifest.update('active', { pending: partial });
    const peerOperations = await peer.receipts.count();
    await changeSource(peer, uuid(3));
    await reconnect(local, peer, link, { batch: 2 });
    await reconnect(local, peer, link);
    const remote = await CatalogSession.open(peer, profile);
    const items = await remote.lookup([0, 1, 2, 3].map(uuid));
    if (!items.every((i) => i.done) || (await peer.receipts.count()) !== 5)
      throw Error('Missed or duplicated operation.');
    return {
      partial,
      afterRetry: await pending(local),
      peerOperations,
      peerEdit: items[3].markdown,
      retainedReceipts: await local.receipts.count(),
      roundTrip: await transferChecks(local),
    };
  } finally {
    await local.delete();
    await peer.delete();
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
interface Scenario {
  name: string;
  reason: RegExp;
  prepare?: (f: Fixture) => Promise<void> | void;
  afterAdmission?: (f: Fixture) => Promise<void>;
  uploaded?: number;
  pending?: number;
  retry?: boolean;
}
function quota(): never {
  throw new DOMException('Synthetic quota', 'QuotaExceededError');
}
const scenarios: Scenario[] = [
  {
    name: 'different account',
    reason: /library changed/i,
    prepare: ({ link }) => {
      link.profile = { kind: 'offline', account: 'synthetic-B' };
    },
  },
  {
    name: 'obsolete local epoch',
    reason: /epoch/i,
    prepare: ({ link }) => {
      link.localEpoch = crypto.randomUUID();
    },
  },
  {
    name: 'obsolete peer epoch',
    reason: /epoch/i,
    prepare: ({ link }) => {
      link.peerEpoch = crypto.randomUUID();
    },
  },
  {
    name: 'unsafe history',
    reason: /history/i,
    prepare: ({ link }) => {
      link.historyAt -= 91 * 86400000;
    },
  },
  {
    name: 'peer quota',
    reason: /quota/i,
    retry: true,
    prepare: ({ peer }) => {
      let inserts = 0;
      peer.receipts.hook('creating', () => {
        if (++inserts === 3) quota();
      });
    },
  },
  {
    name: 'local quota',
    reason: /quota/i,
    uploaded: 4,
    retry: true,
    prepare: ({ local }) => {
      local.manifest.hook('updating', quota);
    },
  },
  {
    name: 'prior edit',
    reason: /newer saved source/i,
    uploaded: 1,
    prepare: ({ peer }) => changeSource(peer, uuid(2)),
  },
  {
    name: 'reused operation ID',
    reason: /witness/i,
    uploaded: 1,
    prepare: async ({ local, peer, link }) => {
      const row = await local.receipts
        .where('[epoch+sequence]')
        .equals([link.localEpoch, 1])
        .first();
      if (!row || !executable(row.command))
        throw Error('Missing local operation.');
      const session = await CatalogSession.open(peer, profile);
      await session.commit({
        ...row.command,
        at: row.command.at + 1,
        bound: session.bound,
      });
    },
  },
  {
    name: 'wrong witness',
    reason: /witness/i,
    uploaded: 4,
    afterAdmission: async ({ peer }) => {
      const first = await peer.receipts.toCollection().first();
      if (!first) throw Error('Missing witness fixture.');
      await peer.receipts.update([first.epoch, first.id], {
        command: { ...first.command, at: first.command.at + 1 },
      });
    },
  },
  {
    name: 'superseded',
    reason: /outcome/i,
    uploaded: 5,
    afterAdmission: async ({ peer }) => {
      const s = await CatalogSession.open(peer, profile);
      await s.commit(
        s.command({
          kind: 'done',
          id: uuid(0),
          version: (await s.header(uuid(0))).version,
          done: false,
        }),
      );
    },
  },
  {
    name: 'new local write',
    reason: /changed/i,
    uploaded: 4,
    pending: 5,
    afterAdmission: ({ local }) => changeSource(local, uuid(0)),
  },
  {
    name: 'peer replaced after admission',
    reason: /epoch/i,
    uploaded: 4,
    afterAdmission: async ({ peer }) => {
      await peer.manifest.update('active', { epoch: crypto.randomUUID() });
    },
  },
];
export async function audit() {
  const results = await interruptions();
  const refused: string[] = [];
  for (const scenario of scenarios) {
    const f = await fixture();
    const { local, peer, link } = f;
    try {
      await scenario.prepare?.(f);
      await rejected(
        () =>
          reconnect(local, peer, link, {
            afterAdmission: async () => {
              await scenario.afterAdmission?.(f);
            },
          }),
        scenario.reason,
      );
      if ((await pending(local)) !== (scenario.pending ?? 4))
        throw Error('Lost pending work: ' + scenario.name);
      if ((await peer.receipts.count()) !== (scenario.uploaded ?? 0))
        throw Error('Unexpected upload: ' + scenario.name);
      if (scenario.retry) {
        local.manifest.hook('updating').unsubscribe(quota);
        await reconnect(local, peer, link);
        if ((await pending(local)) || (await peer.receipts.count()) !== 4)
          throw Error('Quota retry failed.');
      }
      refused.push(scenario.name);
    } finally {
      await local.delete();
      await peer.delete();
    }
  }
  return { ...results, rejected: refused };
}
