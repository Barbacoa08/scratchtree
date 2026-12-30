// Local synthetic entry point. The normal app has no route to this database.
import { mount, tick } from 'svelte';
import { composeKey } from '../../../src/lib/domain/hierarchy';
import '../../../src/lib/app.css';
import WorkspaceShell from './WorkspaceShell.svelte';
import type { WorkspaceController } from '../../../src/lib/workspace/controller';
import { controller, db, index, ready, timings } from './workspace-opener';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { profile, params, uuid } from './workload';
import { seed } from './trial';
import {
  archiveWindowRecovery,
  exportWindowRecovery,
  type WindowRecovery,
} from '../../../src/lib/catalog/window-recovery';

let mounted = false;
export const full = {
  timings,
  pressure: () => import('./workspace-pressure'),
  flush: () => controller.flush(),
  ready,
  recovery: () => exportWindowRecovery(db, profile),
  archiveInterrupted: (reviewed: WindowRecovery) =>
    archiveWindowRecovery(db, profile, reviewed),
  fixture: async () =>
    (await import('./workspace-fixture')).workspaceFixture(db),
  seed: (size: number) => seed(db, size),
  reference: async (n: number) => (await import('./reference')).expected(n),
  queries: async () => (await import('./reference')).queries,
  state: () => controller.state,
  subscribe: (fn: Parameters<WorkspaceController['subscribe']>[0]) =>
    controller.subscribe(fn),
  async open() {
    if (mounted) throw Error('Already mounted.');
    mounted = true;
    const opening = ready();
    mount(WorkspaceShell, { target: document.getElementById('app')! });
    const info = await opening;
    await tick();
    return info;
  },
  build: () => index.build(),
  searchTiming: () => index.lastSearch,
  async verifyScopes(ids: string[]) {
    const revision = controller.state.snapshot.window!.revision;
    const live = await index.search('Scale check', 'live', revision);
    const trash = await index.search('Scale check', 'trash', revision);
    if (
      live.total !== 0 ||
      trash.total !== ids.length ||
      trash.matches.length !== ids.length ||
      trash.matches.some(
        ({ item, lineIndex }, i) =>
          item.id !== ids[ids.length - i - 1] || lineIndex !== 0,
      )
    )
      throw Error('The index omitted or duplicated a saved change.');
    return { live: live.total, trash: trash.total, revision };
  },
  async verify(scale: number, ids: string[]) {
    const { Q, W, N } = params(scale);
    const session = await CatalogSession.open(db, profile);
    const info = session.info;
    const widest = await session.read(
      { scope: 'live', itemId: uuid(0) },
      0,
      16,
    );
    if (
      info.pending !== Q + ids.length * 2 ||
      info.items !== N + ids.length ||
      widest.total !== W ||
      (await db.receipts.count()) !== info.pending ||
      (await db.holds.count())
    )
      throw Error('Lost operations');
    const items = await session.lookup(ids);
    if (
      items.length !== ids.length ||
      new Set(ids).size !== ids.length ||
      items.some(
        (v, i) =>
          v.deletedAt === null ||
          v.markdown !== 'Scale check ' + i + ' 雪' ||
          v.restoreParentId !== uuid(0) ||
          v.restoreIndex !== W ||
          v.parentId !== null ||
          v.id !== ids[i],
      )
    )
      throw Error('Wrong capture');
    let original = 0;
    for (let first = 1; first <= Q; first += 512) {
      const last = Math.min(first + 511, Q);
      const receipts = await db.receipts
        .where('[epoch+sequence]')
        .between([info.epoch, first], [info.epoch, last], true, true)
        .toArray();
      for (const receipt of receipts) {
        const change = receipt.command.change;
        const i = 500 + original;
        if (
          receipt.sequence !== original + 1 ||
          change.kind !== 'done' ||
          change.version !== 0 ||
          change.id !== uuid(i) ||
          change.done !== (i % 19 === 0)
        )
          throw Error('The offline queue changed during workspace use.');
        original++;
      }
    }
    if (original !== Q) throw Error('Lost original receipts');
    const writes = await db.receipts
      .where('[epoch+sequence]')
      .between([info.epoch, Q + 1], [info.epoch, info.sequence], true, true)
      .toArray();
    if (writes.length !== ids.length * 2)
      throw Error('Missing new submission receipts.');
    for (const [i, receipt] of writes.entries()) {
      const { change, bound, id, at } = receipt.command;
      const item = items[Math.floor(i / 2)];
      if (
        receipt.epoch !== info.epoch ||
        receipt.id !== id.toLowerCase() ||
        receipt.sequence !== Q + i + 1 ||
        bound.sequence !== Q + i ||
        bound.epoch !== info.epoch ||
        receipt.result.epoch !== info.epoch ||
        receipt.result.revision !== bound.revision + 1
      )
        throw Error(
          'The offline receipt has a different identity or sequence.',
        );
      if (i % 2 === 0) {
        if (
          change.kind !== 'capture' ||
          change.request.id !== item.id ||
          change.request.markdown !== item.markdown ||
          change.request.location.scope !== 'live' ||
          change.request.location.itemId !== uuid(0) ||
          change.request.draft.key !== composeKey(uuid(0)) ||
          at !== item.createdAt
        )
          throw Error('The queued capture differs from saved source.');
      } else if (
        change.kind !== 'trash' ||
        change.id !== item.id ||
        change.location.scope !== 'live' ||
        change.location.itemId !== uuid(0) ||
        change.position !== W ||
        at !== item.deletedAt
      )
        throw Error('The queued deletion differs from saved Trash placement.');
    }
    return {
      items: info.items,
      pending: info.pending,
      width: widest.total,
      original,
      verifiedWrites: writes.length,
      recovered: items.length,
    };
  },
};
Object.assign(window, { full });
