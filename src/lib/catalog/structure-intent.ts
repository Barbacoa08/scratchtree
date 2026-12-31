import { uuid } from '../domain/validation';
import type { Location } from '../domain/notes';
import type { HistoryEdit } from '../domain/workspace-history';
import type { StructuralProof } from '../platform/workspace';
import type { IntentCommand } from '../sync/intents';
import { LIMITS } from './database';
import { fields, integer } from './transfer-validation';

export type StructuralIntent = Extract<
  IntentCommand,
  {
    kind:
      | 'createChildTree'
      | 'promoteItem'
      | 'deleteItem'
      | 'purgeItem'
      | 'transitionLocation'
      | 'moveItems'
      | 'restoreItem'
      | 'undoDelete'
      | 'applyHistory'
      | 'reorderItem';
  }
>;

function requireValid(value: unknown): asserts value {
  if (!value) throw Error('The captured structural command is invalid.');
}

function keys(value: object, required: string[], optional: string[] = []) {
  return fields(value, [
    ...required,
    ...optional.filter((key) => Object.hasOwn(value, key)),
  ]);
}
function location(value: Location) {
  return (
    fields(value, ['scope', 'itemId']) &&
    (value.scope === 'live' || value.scope === 'trash') &&
    (value.itemId === null || uuid(value.itemId))
  );
}
function list<T>(value: T[], valid: (entry: T) => boolean) {
  if (
    !Array.isArray(value) ||
    value.length > LIMITS.items ||
    Object.keys(value).length !== value.length
  )
    return false;
  for (const entry of value) if (!valid(entry)) return false;
  return true;
}
function ids(value: string[]) {
  return list(value, uuid) && new Set(value).size === value.length;
}
const placementKeys = [
  'parentId',
  'deletedAt',
  'restoreParentId',
  'restoreIndex',
];
function placement(
  x: HistoryEdit['placements']['before'][number]['placement'],
) {
  return (
    (x.parentId === null || uuid(x.parentId)) &&
    (x.deletedAt === null || integer(x.deletedAt)) &&
    (x.restoreParentId === null || uuid(x.restoreParentId)) &&
    (x.restoreIndex === null || integer(x.restoreIndex))
  );
}
const proofSides = ['before', 'after'] as const;
const proofFields = ['id', 'kind', 'position', ...placementKeys];
const canonicalFields = [...proofSides, ...proofFields].sort();
// After structural validation these are the only possible own keys. A single
// sorted property list produces canonical JSON without rebuilding hundreds
// of thousands of objects inside a replacer callback.
export function canonicalProof(value: StructuralProof) {
  return JSON.stringify(value, canonicalFields);
}
function proof(value: StructuralProof) {
  return (
    fields(value, [...proofSides]) &&
    proofSides.every((side) =>
      list(
        value[side],
        (x) =>
          fields(x, proofFields) &&
          uuid(x.id) &&
          (x.kind === 'note' || x.kind === 'tree') &&
          integer(x.position) &&
          placement(x),
      ),
    )
  );
}
function history(edit: HistoryEdit) {
  const sides = ['before', 'after'] as const;
  const validSide = (entries: HistoryEdit['placements']['before']) =>
    list(
      entries,
      (x) =>
        fields(x, ['id', 'placement']) &&
        uuid(x.id) &&
        fields(x.placement, placementKeys) &&
        placement(x.placement),
    ) && new Set(entries.map((x) => x.id)).size === entries.length;
  return (
    keys(
      edit,
      ['ids', 'groups', 'placements', 'subtrees'],
      ['promotedDestination'],
    ) &&
    (edit.promotedDestination === undefined ||
      uuid(edit.promotedDestination)) &&
    ids(edit.ids) &&
    edit.ids.length > 0 &&
    fields(edit.groups, [...sides]) &&
    fields(edit.placements, [...sides]) &&
    (edit.subtrees === null || fields(edit.subtrees, [...sides])) &&
    sides.every(
      (side) =>
        list(
          edit.groups[side],
          (x) =>
            fields(x, ['location', 'ids']) &&
            location(x.location) &&
            ids(x.ids),
        ) &&
        validSide(edit.placements[side]) &&
        edit.ids.every((id, i) => edit.placements[side][i]?.id === id) &&
        (!edit.subtrees || validSide(edit.subtrees[side])),
    )
  );
}

// Only structural fields belong in these receipts. In particular, replaying
// a history placement must never assign caller-supplied note content.
export function checkStructuralIntent(a: StructuralIntent) {
  if ('request' in a) requireValid(fields(a, ['kind', 'request']));
  switch (a.kind) {
    case 'promoteItem':
    case 'restoreItem':
      requireValid(fields(a, ['kind', 'id']) && uuid(a.id));
      return;
    case 'deleteItem': {
      const t = a.attempt;
      requireValid(
        keys(a, ['kind', 'id', 'attempt'], ['leave']) &&
          uuid(a.id) &&
          (a.leave === undefined || location(a.leave)) &&
          t &&
          fields(t, [
            'id',
            'from',
            'before',
            'trash',
            'descendants',
            'deletedAt',
          ]) &&
          uuid(t.id) &&
          location(t.from) &&
          t.from.scope === 'live' &&
          ids(t.before) &&
          ids(t.trash) &&
          integer(t.deletedAt) &&
          list(
            t.descendants,
            (x) =>
              fields(x, ['id', 'parentId', 'deletedAt']) &&
              uuid(x.id) &&
              uuid(x.parentId) &&
              (x.deletedAt === null || integer(x.deletedAt)),
          ),
      );
      return;
    }
    case 'transitionLocation': {
      const r = a.request;
      requireValid(
        keys(
          r,
          ['from', 'to', 'promoteDestination'],
          ['expectedChildId', 'windowFocus'],
        ) &&
          location(r.from) &&
          location(r.to) &&
          typeof r.promoteDestination === 'boolean' &&
          (r.expectedChildId === undefined || uuid(r.expectedChildId)) &&
          (r.windowFocus === undefined ||
            r.windowFocus === 'tail' ||
            uuid(r.windowFocus)),
      );
      return;
    }
    case 'createChildTree': {
      const r = a.request;
      requireValid(
        keys(r, ['id', 'parent'], ['leave']) &&
          uuid(r.id) &&
          location(r.parent) &&
          (r.leave === undefined || location(r.leave)),
      );
      return;
    }
    case 'purgeItem': {
      const r = a.request;
      requireValid(
        fields(r, [
          'id' in r ? 'id' : 'ids',
          'location',
          'expectedSubtreeIds',
        ]) &&
          ('id' in r ? uuid(r.id) : ids(r.ids)) &&
          location(r.location) &&
          r.location.scope === 'trash' &&
          ids(r.expectedSubtreeIds),
      );
      return;
    }
    case 'reorderItem': {
      const r = a.request;
      requireValid(
        keys(r, ['id', 'group', 'toIndex'], ['attempt']) &&
          uuid(r.id) &&
          location(r.group) &&
          integer(r.toIndex) &&
          (r.attempt === undefined ||
            (fields(r.attempt, ['id', 'before']) &&
              uuid(r.attempt.id) &&
              ids(r.attempt.before))),
      );
      return;
    }
    case 'moveItems': {
      const r = a.request;
      requireValid(
        keys(
          r,
          [
            'ids',
            'from',
            'to',
            'beforeFrom',
            'beforeTo',
            'afterFrom',
            'afterTo',
          ],
          ['operationId', 'proof', 'deletedAt', 'liveEpoch'],
        ) &&
          (r.operationId === undefined || uuid(r.operationId)) &&
          (r.deletedAt === undefined || integer(r.deletedAt)) &&
          location(r.from) &&
          location(r.to) &&
          [r.ids, r.beforeFrom, r.beforeTo, r.afterFrom, r.afterTo].every(
            ids,
          ) &&
          (r.liveEpoch === undefined ||
            (uuid(r.liveEpoch) &&
              !!r.proof &&
              r.ids.length === 1 &&
              r.from.scope === 'live' &&
              r.to.scope === 'live' &&
              r.from.itemId !== r.to.itemId &&
              r.deletedAt === undefined &&
              !!r.operationId)) &&
          (r.proof === undefined
            ? r.from.scope === r.to.scope
            : proof(r.proof)),
      );
      return;
    }
    case 'undoDelete':
      requireValid(
        fields(a.request, ['ids', 'proof']) &&
          ids(a.request.ids) &&
          proof(a.request.proof),
      );
      return;
    case 'applyHistory': {
      const r = a.request;
      requireValid(
        fields(r, ['id', 'actionId', 'edit', 'direction', 'deletion']) &&
          uuid(r.id) &&
          uuid(r.actionId) &&
          typeof r.deletion === 'boolean' &&
          (r.direction === 'undo' || r.direction === 'redo') &&
          history(r.edit),
      );
      return;
    }
    default:
      throw Error('Unknown structural command.');
  }
}
