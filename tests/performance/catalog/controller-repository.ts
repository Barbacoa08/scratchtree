// Small, local, synthetic libraries only. Deliberately materialize every source
// and every draft for the existing controller. This is not a paging benchmark.
import * as rules from '../../../src/lib/domain/items';
import type { WorkspaceSnapshot } from '../../../src/lib/domain/notes';
import type {
  CaptureItem,
  Repository,
} from '../../../src/lib/platform/workspace';
import { encodeCloudBackup } from '../../../src/lib/sync/backup';
import { canonicalJson } from '../../../src/lib/sync/intents';
import type { Command, Receipt } from '../../../src/lib/catalog/database';
import { rebindQueuedCapture } from '../../../src/lib/catalog/queued-capture';
import type { CatalogSession } from '../../../src/lib/catalog/session';

const maxRows = 256;

function unsupported(): never {
  throw Error('Outside the synthetic catalog controller check.');
}

export function backup({
  items,
  drafts,
  undoDeleteIds,
  groups,
}: WorkspaceSnapshot) {
  if (items.length > maxRows || drafts.length > maxRows) unsupported();
  return encodeCloudBackup({
    library: { items, purgedIds: [], ...(groups && { groups }) },
    device: { drafts, undoDeleteIds, recovery: [] },
  });
}

export function repository(
  session: CatalogSession,
  policy: 'prove-chain' | 'original-binding' = 'prove-chain',
): Repository {
  const { db } = session;
  const { epoch } = session.bound;
  const commands = new Map<string, Command>();
  const committed = new Map<string, Receipt>();

  async function loadWorkspace() {
    const m = session.info;
    if (
      m.profile.kind !== 'local' ||
      m.epoch !== epoch ||
      m.items > maxRows ||
      m.drafts > maxRows ||
      m.purges ||
      m.recovery ||
      m.pending ||
      session.interrupted
    )
      unsupported();
    return db.transaction('r', db.tables, async () => {
      const active = await db.manifest.get('active');
      if (canonicalJson(active) !== canonicalJson(m)) unsupported();
      const headers = await db.headers.where('epoch').equals(epoch).toArray();
      const drafts = await db.drafts.where('epoch').equals(epoch).toArray();
      if (
        headers.length !== m.items ||
        drafts.length !== m.drafts ||
        (await db.sources.where('epoch').equals(epoch).count()) !== m.items
      )
        unsupported();
      const snapshot: WorkspaceSnapshot = {
        items: [],
        drafts: drafts.map(({ epoch: _, ...draft }) => draft),
        undoDeleteIds: m.undoDeleteIds,
        ...(m.groups && { groups: m.groups }),
      };
      for (let i = 0; i < headers.length; i += 128) {
        const ids = headers.slice(i, i + 128).map((h) => h.id);
        snapshot.items.push(...(await session.lookup(ids)));
      }
      backup(snapshot);
      return snapshot;
    });
  }

  // Preserve the exact command, including its original revision, for replay.
  async function reserve({ id, location, markdown, draft }: CaptureItem) {
    const request = { id, location, markdown, draft };
    const prior = commands.get(id);
    if (prior) {
      if (
        prior.change.kind !== 'capture' ||
        canonicalJson(prior.change.request) !== canonicalJson(request)
      )
        unsupported();
      return prior;
    }
    const command = session.command({ kind: 'capture', request });
    await session.reserve(command);
    commands.set(id, command);
    return command;
  }
  const protect = async (request: CaptureItem) => {
    await reserve(request);
  };
  return {
    viewEpoch: epoch,
    loadWorkspace,
    reserveCapture: protect,
    protectCapture: protect,
    async captureItem(request) {
      const before = await loadWorkspace();
      rules.captureItem(before, request);
      backup(before);
      let command = await reserve(request);
      if (
        policy === 'prove-chain' &&
        !committed.has(command.id) &&
        command.bound.revision !== session.bound.revision
      ) {
        const previous = [...committed.values()].filter(
          (r) => r.sequence > command.bound.sequence,
        );
        command = await rebindQueuedCapture(session, command, previous);
        commands.set(request.id, command);
      }
      const receipt = await session.commit(command);
      if (!committed.has(command.id)) committed.set(command.id, receipt);
      return loadWorkspace();
    },
    async checkpointDraft(key, markdown, revision) {
      const before = await loadWorkspace();
      const draft = { key, markdown, revision, updatedAt: Date.now() };
      before.drafts = before.drafts.filter((d) => d.key !== key);
      before.drafts.push(draft);
      backup(before);
      await session.checkpoint(draft);
      return loadWorkspace();
    },
    async saveItemSource(id, markdown, draft) {
      const before = await loadWorkspace();
      if (before.items.find((i) => i.id === id)?.markdown === markdown)
        unsupported();
      rules.saveItemSource(before, id, markdown, draft);
      backup(before);
      const { version } = await session.header(id);
      const command = session.command({
        kind: 'edit',
        id,
        version,
        markdown,
        draft,
      });
      await session.reserve(command);
      await session.commit(command);
      return loadWorkspace();
    },
    async transitionLocation(request) {
      const before = await loadWorkspace();
      const next = structuredClone(before);
      rules.transitionLocation(next, request);
      // A real promotion or demotion needs an atomic catalog command.
      if (canonicalJson(next) !== canonicalJson(before)) unsupported();
      return before;
    },
    async deleteItem(id, leave, attempt) {
      const before = await loadWorkspace();
      if (
        leave ||
        !attempt ||
        before.items.find((i) => i.id === id)?.kind !== 'note'
      )
        unsupported();
      rules.deleteItem(before, id, leave, attempt);
      backup(before);
      const command = session.command({
        kind: 'trash',
        id,
        location: attempt.from,
        position: attempt.before.indexOf(id),
      });
      await session.commit({
        ...command,
        id: attempt.id,
        at: attempt.deletedAt,
      });
      return loadWorkspace();
    },
    discardDraft: unsupported,
    changeGroups: unsupported,
    createChildTree: unsupported,
    promoteItem: unsupported,
    purgeItem: unsupported,
    moveItems: unsupported,
    restoreItem: unsupported,
    undoDelete: unsupported,
    applyHistory: unsupported,
    setItemDone: unsupported,
    setItemsDone: unsupported,
    setItemColor: unsupported,
    reorderItem: unsupported,
    exportBackup: unsupported,
    previewRestore: unsupported,
    confirmRestore: unsupported,
  };
}
