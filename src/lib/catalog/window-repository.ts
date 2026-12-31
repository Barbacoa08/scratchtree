// Synthetic integration only. A workspace window is a presentation, never
// evidence of the complete library, subtree, or sibling sequence.
import type { Draft, Location, WorkspaceSnapshot } from '../domain/notes';
import {
  GroupChangedError,
  type GroupCommand,
  type GroupWriteAttempt,
} from '../domain/groups';
import type {
  CaptureItem,
  DeleteAttempt,
  Repository,
} from '../platform/workspace';
import { canonicalJson } from '../sync/intents';
import {
  exactKey,
  sameCatalogEpoch,
  type Command,
  type Receipt,
} from './database';
import {
  checkMetadataIds,
  groupOutcomeMatches,
  metadataMatches,
  type GroupCatalogChange,
  type MetadataUpdate,
  type NoteMetadataChange,
} from './metadata';
import type { CatalogSession } from './session';
import { CaptureReservations } from './window-writes';
import { catalogStructure } from './structure';
import type { StructuralIntent } from './structure-intent';
import {
  captureDeletion,
  loadAfterStructure,
  structuralCommand,
  removalNeighbor,
} from './structure-window';
import type { CatalogWorkspaceIndex } from './workspace-index';
import type { WorkspaceWindows } from './workspace-windows';

function unsupported(): never {
  throw Error('This operation is outside the synthetic windowed workspace.');
}

function check(ok: unknown): asserts ok {
  if (!ok)
    throw Error('The catalog changed. Check the saved work before retrying.');
}
const sameLocation = (a: Location, b: Location) =>
  a.scope === b.scope && a.itemId === b.itemId;
const sameOrder = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

type MetadataCommand = Command & {
  change: NoteMetadataChange | GroupCatalogChange;
};

function metadataKind({ change }: MetadataCommand) {
  return change.kind === 'groups' ? 'groups' : change.update.kind;
}

function isMetadataCommand(
  command: Receipt['command'],
): command is MetadataCommand {
  return command.change.kind === 'metadata' || command.change.kind === 'groups';
}

export function windowRepository(
  session: CatalogSession,
  views: WorkspaceWindows,
  index: CatalogWorkspaceIndex,
  timings: { reserved: number; committed: number },
): Repository {
  const { db } = session;
  session.useStructureIndex(index);
  const { epoch } = session.bound;
  let revision = session.bound.revision;
  const captures = new CaptureReservations(session, timings);
  const acknowledged = new Map<string, number>();
  const pendingMetadata = new Map<string, MetadataCommand>();
  // Only the latest completion, color, and group attempts can still be
  // retried by the controller. Release older target arrays but remember the
  // operation IDs so a delayed call cannot become a new write.
  const supersededMetadata = new Set<string>();
  let deletion:
    { attempt: DeleteAttempt; command: Command; focus?: string } | undefined;
  let edit: Command | undefined;
  // Structural writes can invalidate the last accepted page. Keep the
  // pending read until it publishes, so Retry never reloads removed rows.
  let pendingView: (() => Promise<WorkspaceSnapshot>) | undefined;
  async function publish(read: () => Promise<WorkspaceSnapshot>) {
    pendingView = read;
    const snapshot = await read();
    if (pendingView === read) pendingView = undefined;
    return snapshot;
  }

  function refresh(focus?: string) {
    return pendingView ? publish(pendingView) : views.refresh(focus);
  }

  function current(expected = revision) {
    const bound = session.bound;
    check(
      !session.interrupted &&
        bound.epoch === epoch &&
        bound.revision === revision &&
        revision === expected,
    );
  }

  async function commit(command: Command, focus?: string, recovered?: Receipt) {
    if (recovered) {
      check(
        !session.interrupted &&
          session.bound.epoch === epoch &&
          recovered.result.revision === session.bound.revision &&
          revision === command.bound.revision,
      );
    } else current();
    const action = command.change;
    const reload =
      action.kind === 'structure'
        ? () => loadAfterStructure(session, views, action.intent, focus)
        : action.kind === 'trash'
          ? () =>
              sameLocation(action.location, views.current())
                ? views.load(action.location, undefined, focus)
                : views.refresh()
          : undefined;
    let receipt: Receipt;
    let lost: { error: unknown } | undefined;
    try {
      receipt = await session.commit(command);
    } catch (error) {
      if (
        (!reload && action.kind !== 'metadata' && action.kind !== 'groups') ||
        command.bound.revision !== revision
      )
        throw error;
      try {
        receipt = await session.recoverCommitted(command);
        check(receipt.result.revision === revision + 1);
      } catch {
        throw error;
      }
      lost = { error };
    }
    if (receipt.result.revision > revision) {
      check(receipt.result.revision === session.bound.revision);
      timings.committed = performance.now();
      revision = receipt.result.revision;
      if (reload) pendingView = reload;
      captures.acknowledge(receipt);
      if (edit?.id === receipt.id) edit = undefined;
      const a = command.change;
      const draft =
        a.kind === 'capture'
          ? a.request.draft
          : a.kind === 'edit'
            ? a.draft
            : undefined;
      if (draft) acknowledged.set(draft.key, draft.revision);
      // Search and Move wait for the index's own ordered update queue.
      // The saved card only needs its committed storage view.
      await index.update(receipt);
    }
    current();
    if (lost) throw lost.error;
    if (reload) return publish(reload);
    return refresh(focus);
  }

  async function metadataWrite(
    operationId: string | undefined,
    prepare: () => Promise<NoteMetadataChange | GroupCatalogChange | undefined>,
    verifyRequest: (change: MetadataCommand['change']) => void,
  ) {
    const started = revision;
    const key = operationId === undefined ? undefined : exactKey(operationId);
    const completed =
      key === undefined ? undefined : await db.receipts.get([epoch, key]);
    const recorded = completed?.command;
    check(!recorded || isMetadataCommand(recorded));
    if (key !== undefined && !recorded) check(!supersededMetadata.has(key));
    const recover =
      completed &&
      completed.result.revision === session.bound.revision &&
      completed.result.revision === started + 1;
    if (!recover) current(started);
    else
      check(
        revision === started && completed.command.bound.revision === started,
      );
    let command =
      recorded ?? (key === undefined ? undefined : pendingMetadata.get(key));
    if (command) {
      check(operationId === command.id);
      verifyRequest(command.change);
      if (completed && completed.result.revision <= session.bound.revision) {
        const change = command.change;
        if (change.kind === 'groups') {
          if (!groupOutcomeMatches(session.info, change))
            throw new GroupChangedError();
        } else {
          const saved = await session.metadata(
            change.targets.map(({ id }) => id),
          );
          check(
            saved.every((header) => metadataMatches(header, change.update)),
          );
        }
      } else if (!completed && command.bound.revision !== started) {
        const bound = session.bound;
        if (
          !sameCatalogEpoch(command.bound, bound) ||
          command.bound.sequence !== bound.sequence ||
          command.bound.revision > bound.revision
        ) {
          if (command.change.kind === 'groups') throw new GroupChangedError();
          check(false);
        }
        // A local checkpoint did not change the saved notes. Keep the
        // original target versions, group proofs, and timestamp. The write
        // transaction verifies those preconditions at the new generation.
        command = { ...command, bound };
      }
    } else {
      const change = await prepare();
      current(started);
      if (!change) return refresh();
      command = { ...session.command(change), change };
      if (operationId !== undefined && key !== undefined) {
        command.id = operationId;
        for (const [id, prior] of pendingMetadata) {
          if (metadataKind(prior) !== metadataKind(command)) continue;
          pendingMetadata.delete(id);
          supersededMetadata.add(id);
        }
        pendingMetadata.set(key, command);
      }
    }
    if (!recover) current(started);
    const saved = await commit(
      command,
      undefined,
      recover ? completed : undefined,
    );
    if (key !== undefined) {
      pendingMetadata.delete(key);
      supersededMetadata.delete(key);
    }
    return saved;
  }

  async function noteMetadata(
    ids: readonly string[],
    update: MetadataUpdate,
    operationId?: string,
  ) {
    const captured = [...ids];
    checkMetadataIds(captured);
    return metadataWrite(
      operationId,
      async () => {
        const headers = await session.metadata(captured);
        if (
          operationId === undefined &&
          headers.every((header) => metadataMatches(header, update))
        )
          return;
        return {
          kind: 'metadata',
          targets: headers.map(({ id, version }) => ({ id, version })),
          update,
        };
      },
      (prior) =>
        check(
          prior.kind === 'metadata' &&
            sameOrder(
              prior.targets.map(({ id }) => id),
              captured,
            ) &&
            canonicalJson(prior.update) === canonicalJson(update),
        ),
    );
  }

  async function changeGroups(
    input: GroupCommand,
    inputAttempt?: GroupWriteAttempt,
  ) {
    const request = structuredClone(input);
    const attempt = inputAttempt && structuredClone(inputAttempt);
    return metadataWrite(
      attempt?.id,
      async () => {
        const history = await session.captureGroupHistory(request);
        if (!history) {
          if (attempt) throw new GroupChangedError();
          return;
        }
        return { kind: 'groups', request, attempt, outcome: history.redo };
      },
      (prior) => {
        if (
          prior.kind !== 'groups' ||
          canonicalJson({ request, attempt }) !==
            canonicalJson({ request: prior.request, attempt: prior.attempt })
        )
          throw new GroupChangedError();
      },
    );
  }

  let neighbor: { id: string; focus?: string } | undefined;
  async function structure(intent: StructuralIntent) {
    current();
    const started = revision;
    const command = await structuralCommand(session, intent);
    current(started);
    if (
      command.change.kind === 'structure' &&
      (intent.kind === 'purgeItem' || intent.kind === 'restoreItem')
    ) {
      if (
        neighbor?.id !== command.id &&
        command.bound.sequence === session.bound.sequence
      ) {
        const focus = await removalNeighbor(
          session,
          views.current(),
          command.change.intent,
        );
        current(started);
        neighbor = { id: command.id, focus };
      }
    }
    return commit(
      command,
      neighbor?.id === command.id ? neighbor.focus : undefined,
    );
  }

  async function protectNewerDraft(draft: Draft) {
    check(edit);
    edit = await session.checkpointAfterEdit(edit, draft);
    revision = session.bound.revision;
    return edit;
  }

  async function protect(request: CaptureItem) {
    current();
    await captures.protect(request);
  }

  return {
    viewEpoch: epoch,
    structuralPolicy: catalogStructure,
    async readStructure(expectedGeneration = revision) {
      current(expectedGeneration);
      const snapshot = await session.readStructure(expectedGeneration);
      current(expectedGeneration);
      return snapshot;
    },
    ...(session.bound.profile.kind === 'local' && {
      async readLiveMove(
        from: Location,
        to: Location,
        expectedGeneration: number,
      ) {
        current(expectedGeneration);
        const snapshot = await session.readLiveMove(
          from,
          to,
          expectedGeneration,
        );
        current(expectedGeneration);
        return snapshot;
      },
    }),
    async readHistoryItem(id, expectedGeneration, includeLocation) {
      current(expectedGeneration);
      const evidence = await session.readHistoryItem(
        id,
        expectedGeneration,
        includeLocation,
      );
      current(expectedGeneration);
      return evidence;
    },
    workspaceIndex: index,
    async captureGroupHistory(command, expectedGeneration) {
      current();
      const started = revision;
      const history = await session.captureGroupHistory(
        command,
        expectedGeneration,
      );
      current(started);
      return history;
    },
    async hydrateWindow(snapshot, ids, edit) {
      current();
      const expected = revision;
      const page = await views.hydrate(snapshot, ids, edit);
      current(expected);
      return {
        snapshot: page.snapshot,
        accept() {
          current(expected);
          page.accept();
        },
      };
    },
    loadWorkspace() {
      current();
      return refresh();
    },
    async readBoundWorkspace(bound, captureId) {
      current();
      check(epoch === bound);
      // An unmounted capture may still exist. Read its exact identity before
      // validating the same revision through the view's manifest check.
      const header =
        captureId === undefined
          ? undefined
          : await db.headers.get([epoch, exactKey(captureId)]);
      current();
      if (!header) return views.evidence();
      check(header.id === captureId && header.epoch === epoch);
      return views.evidence(header.id);
    },
    markCaptureReturned(request, revision) {
      current();
      captures.returnToComposer(request, revision);
    },
    reserveCapture: protect,
    protectCapture: protect,
    async captureItem(input) {
      current();
      const request = structuredClone(input);
      if (!sameLocation(request.location, views.current())) unsupported();
      const command = await captures.command(request);
      current();
      if (command.bound.revision !== revision) {
        const [saved] = await session.lookup([request.id]);
        check(
          saved.kind === 'note' &&
            saved.parentId === request.location.itemId &&
            saved.markdown === request.markdown &&
            saved.color === null &&
            !saved.done &&
            (saved.parentId !== null ||
              (saved.deletedAt === null) ===
                (request.location.scope === 'live')),
        );
      } else {
        // A later checkpoint survives the catalog's scoped acknowledgment.
        // Equal revision numbers must also describe the same input.
        const { key, revision: submitted } = request.draft;
        const stored = await db.drafts.get([epoch, key]);
        current(command.bound.revision);
        check(
          submitted > (acknowledged.get(key) ?? -1) &&
            (stored?.revision !== submitted ||
              stored.markdown === request.markdown),
        );
      }
      return commit(command, request.id);
    },
    async checkpointDraft(key, markdown, draftRevision, waiting) {
      current();
      check(draftRevision > (acknowledged.get(key) ?? -1));
      // The controller tries a fallback checkpoint on failed edits. An
      // identical durable hold already protects that text. Changing the
      // generation here would invalidate the command needed for Retry.
      if (
        edit?.change.kind === 'edit' &&
        edit.change.id === key &&
        edit.change.draft.revision === draftRevision &&
        edit.change.markdown === markdown
      )
        throw Error('This edit is protected. Retry the saved request.');
      const draft = {
        key,
        markdown,
        revision: draftRevision,
        updatedAt: Date.now(),
      };
      if (edit) await protectNewerDraft(draft);
      else {
        if (waiting?.length) await captures.checkpoint(draft, waiting);
        else await session.checkpoint(draft);
        revision = session.bound.revision;
      }
      return refresh();
    },
    saveItemSource: async function saveItemSource(
      id,
      markdown,
      input,
    ): Promise<WorkspaceSnapshot> {
      current();
      const draft = { ...input };
      check(
        draft.key === id &&
          Number.isSafeInteger(draft.revision) &&
          draft.revision >= 0,
      );
      const started = revision;
      const [header, [item], stored] = await Promise.all([
        session.header(id),
        session.lookup([id]),
        db.drafts.get([epoch, id]),
      ]);
      current(started);
      const location = views.current();
      const pinned = views.editing(item);
      if (
        (!pinned && item.parentId !== location.itemId) ||
        (item.parentId === null &&
          (item.deletedAt === null) !== (location.scope === 'live'))
      )
        unsupported();
      const last = acknowledged.get(id) ?? -1;
      check(
        draft.revision >= last &&
          (!stored ||
            stored.revision < draft.revision ||
            (stored.revision === draft.revision &&
              stored.markdown === markdown)),
      );
      if (
        edit?.change.kind === 'edit' &&
        edit.change.id === id &&
        draft.revision > edit.change.draft.revision
      ) {
        // Resolve the original submission first. Its acknowledgment cannot
        // clear the newer draft, even if the next save or page read fails.
        const original = await protectNewerDraft({
          ...draft,
          markdown,
          updatedAt: Date.now(),
        });
        await commit(original, pinned ? undefined : id);
        check(!edit);
        return saveItemSource(id, markdown, draft);
      }
      if (item.markdown === markdown) {
        if (edit) unsupported();
        if (stored) {
          await session.acknowledgeUnchanged(id, markdown, draft.revision);
          revision = session.bound.revision;
        }
        acknowledged.set(id, draft.revision);
        return refresh(pinned ? undefined : id);
      }
      check(draft.revision > last);
      const change = {
        kind: 'edit' as const,
        id,
        markdown,
        draft,
        version: header.version,
      };
      if (edit) check(canonicalJson(edit.change) === canonicalJson(change));
      else {
        const command = session.command(change);
        await session.reserve(command);
        timings.reserved = performance.now();
        edit = command;
      }
      return commit(edit, pinned ? undefined : id);
    },
    async completionTarget(ids, expectedRevision) {
      current();
      const exact = [...ids];
      const started = revision;
      check(session.bound.sequence === expectedRevision);
      checkMetadataIds(exact);
      const headers = await session.metadata(exact);
      current(started);
      return headers.some(({ done }) => !done);
    },
    setItemDone(id, done, operationId) {
      return noteMetadata([id], { kind: 'done', done }, operationId);
    },
    async transitionLocation(input) {
      current();
      const request = structuredClone(input);
      const { from, to, expectedChildId, windowFocus } = request;
      const started = revision;
      if (expectedChildId !== undefined) exactKey(expectedChildId);
      if (!sameLocation(from, views.current())) {
        // A newer draft checkpoint can already have published the view of
        // a committed transition whose reply was lost. Only its exact last
        // receipt may acknowledge a request from an owner we already left.
        check(sameLocation(to, views.current()));
        const prior = await structuralCommand(session, {
          kind: 'transitionLocation',
          request,
        });
        current(started);
        check(prior.bound.sequence + 1 === session.bound.sequence);
        return commit(prior);
      }
      const [prior, destination] = await Promise.all([
        from.itemId !== null && !sameLocation(from, to)
          ? session.header(from.itemId)
          : undefined,
        request.promoteDestination && to.itemId !== null
          ? session.header(to.itemId)
          : undefined,
      ]);
      // After a lost acknowledgment the previous owner may already have
      // demoted. Reconcile that exact receipt before asking for its order.
      const leavingEmpty =
        prior &&
        (prior.kind === 'note' ||
          !(await session.displayOrder(from)).order.length);
      current(started);
      if (leavingEmpty || destination?.kind === 'note')
        return structure({ kind: 'transitionLocation', request });
      const saved = await views.load(to, expectedChildId, windowFocus);
      pendingView = undefined;
      return saved;
    },
    async deleteItem(id, leave, input) {
      current();
      const attempt = input
        ? structuredClone(input)
        : await captureDeletion(session, id);
      const started = revision;
      const retry = deletion?.attempt.id === attempt.id ? deletion : undefined;
      if (retry) {
        // Navigation cannot change an admitted leaf write into a different
        // command. Reuse the exact binding only if its receipt exists.
        const { command, focus } = retry;
        check(
          leave === undefined &&
            command.change.kind === 'trash' &&
            command.change.id === id &&
            canonicalJson(retry.attempt) === canonicalJson(attempt),
        );
        const receipt = await db.receipts.get([epoch, exactKey(command.id)]);
        current(started);
        if (receipt) {
          check(
            receipt.sequence === command.bound.sequence + 1 &&
              receipt.sequence === session.bound.sequence,
          );
          // commit compares every recorded command field before acknowledging.
          return commit(command, focus);
        }
        // Draft checkpoints can advance the generation after a rollback.
        // Recheck every placement precondition before using the new binding.
        check(command.bound.sequence === session.bound.sequence);
      } else if (
        leave ||
        attempt.descendants.length ||
        !sameLocation(attempt.from, views.current())
      )
        return structure({ kind: 'deleteItem', id, leave, attempt });
      check(attempt.from.scope === 'live');
      const position = attempt.before.indexOf(id);
      check(position >= 0);
      const [source, trash, children] = await Promise.all([
        session.read(attempt.from, position, 1),
        db.orders.get([epoch, 'root:trash']),
        db.orders.get([epoch, id]),
      ]);
      current(started);
      const target = source.items[0];
      if (!retry && (target?.id !== id || target.kind === 'tree'))
        return structure({ kind: 'deleteItem', id, leave, attempt });
      check(
        target?.id === id &&
          target.kind === 'note' &&
          target.deletedAt === null &&
          attempt.deletedAt > target.updatedAt &&
          !children?.ids.length &&
          sameOrder(source.order, attempt.before) &&
          sameOrder(trash?.ids ?? [], attempt.trash),
      );
      const command = {
        ...session.command({
          kind: 'trash',
          id,
          location: attempt.from,
          position,
        }),
        id: attempt.id,
        at: attempt.deletedAt,
      };
      const focus = source.order[position + 1] ?? source.order[position - 1];
      deletion = { attempt, command, focus };
      return commit(command, focus);
    },
    async discardDraft(key, expectedRevision) {
      current();
      const removed = await session.discardDraft(key, expectedRevision);
      revision = session.bound.revision;
      if (removed !== null)
        acknowledged.set(key, Math.max(removed, acknowledged.get(key) ?? -1));
      return refresh();
    },
    changeGroups,
    createChildTree: (request) =>
      structure({ kind: 'createChildTree', request }),
    promoteItem: (id) => structure({ kind: 'promoteItem', id }),
    async purgeItem(input) {
      const request = structuredClone(input);
      const workspace = await structure({ kind: 'purgeItem', request });
      return { workspace, removedIds: [...request.expectedSubtreeIds].sort() };
    },
    moveItems: (request) => structure({ kind: 'moveItems', request }),
    restoreItem: (id) => structure({ kind: 'restoreItem', id }),
    undoDelete: (request) => structure({ kind: 'undoDelete', request }),
    applyHistory: (request) => structure({ kind: 'applyHistory', request }),
    setItemsDone(ids, done, operationId) {
      return noteMetadata(ids, { kind: 'done', done }, operationId);
    },
    setItemColor(id, color, operationId) {
      return noteMetadata([id], { kind: 'color', color }, operationId);
    },
    reorderItem: (request) => structure({ kind: 'reorderItem', request }),
    exportBackup: unsupported,
    previewRestore: unsupported,
    confirmRestore: unsupported,
  };
}
