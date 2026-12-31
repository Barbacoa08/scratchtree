import Dexie from 'dexie';
// Two IndexedDB databases cannot share a transaction. Fence the plain profile
// before the cache can accept the transfer. Its device-only receipt commits in
// the same transaction as all cache changes. Startup resolves an interrupted
// decision with transport disabled before either profile can serve writes.
import { uuid } from '../domain/validation';
import type { ScratchtreeDatabase as DB } from './database';

import {
  activationKey,
  handoffKey,
  readActivation,
  validatedActivation,
  localSource,
  LocalCopyConflict,
  retiredSourceKey,
  setActivation,
  type Activation,
} from './detached';
import { digest } from './intents';

import { localInputs, releaseInput } from './local-capture';

export interface Handoff {
  id: string;
  account: string;
  epoch: string;
}
const invalid = () =>
  Error('Could not verify the interrupted sign-in. Your notes were retained.');
const decisionKey = handoffKey + '-decision';
const key = (h: Handoff) => handoffKey + ':' + h.id;
function parse(value: unknown): Handoff {
  const h = value as Handoff;
  if (
    !h ||
    !uuid(h.id) ||
    typeof h.account !== 'string' ||
    !/^[a-f0-9]{64}$/.test(h.account) ||
    typeof h.epoch !== 'string' ||
    !h.epoch.length ||
    h.epoch.length > 128
  )
    throw invalid();
  return { id: h.id, account: h.account, epoch: h.epoch };
}
function same(a: Handoff, b: Handoff) {
  return a.id === b.id && a.account === b.account && a.epoch === b.epoch;
}
export async function pendingHandoff(plain: DB) {
  const row = await plain.device.get(handoffKey);
  return row ? parse(row.value) : null;
}
export function newHandoff(next: Activation, epoch: string) {
  if (next.mode !== 'attached' || next.cleanupNeeded || next.baseline)
    throw invalid();
  return parse({ id: crypto.randomUUID(), account: next.account, epoch });
}
// A previous build knows the activation key but not the separate handoff
// receipt. A versioned, non-editable activation blocks that cold opener.
// A client that was already running can still write the plain tables, so
// compare the transferred source once more before retiring any input.
interface Joining {
  version: 2 | 3;
  detached?: Activation;
  mode: 'joining';
  id: string;
  source: string;
  previousCleanup: boolean | null;
  inputs: string;
}
export async function fenceLocalTransfer(plain: DB, h: Handoff) {
  const previous = await readActivation(plain);
  if (
    previous.mode === 'attached' ||
    (previous.mode === 'detached' && previous.account !== h.account)
  )
    throw invalid();
  const value: Joining = {
    // A detached rejoin must restore the exact baseline if cache installation
    // is cancelled. Older handoff readers must refuse this decision.
    version: previous.mode === 'detached' ? 3 : 2,
    ...(previous.mode === 'detached' && { detached: previous }),
    mode: 'joining',
    id: h.id,
    previousCleanup: (await plain.device.get(activationKey))
      ? previous.cleanupNeeded
      : null,
    source: await localSource(plain),
    inputs: await Dexie.waitFor(digest(await localInputs(plain))),
  };
  await plain.device.add({ key: handoffKey, value: h });
  await plain.device.put({ key: activationKey, value });
}
export async function stageHandoff(cache: DB, h: Handoff) {
  await cache.device.add({ key: key(h), value: { ...h, state: 'waiting' } });
}
async function state(cache: DB, h: Handoff) {
  const value = (await cache.device.get(key(h)))?.value as Handoff & {
    state: string;
  };
  if (
    !same(parse(value), h) ||
    !['waiting', 'committed', 'cancelled'].includes(value.state)
  )
    throw invalid();
  return value.state;
}
// The plain comparison failed before a transfer could have been admitted.
// An unrelated pending decision must be left entirely alone.
export function discardWaiting(cache: DB, h: Handoff) {
  return cache.transaction('rw', cache.device, async () => {
    if ((await state(cache, h)) === 'waiting')
      await cache.device.delete(key(h));
  });
}
// This must be called inside adoptTransfer's write transaction. Recovery can
// cancel a waiting installer, including one that resumes after a tab stalls.
export async function commitHandoff(
  cache: DB,
  h: Handoff,
  account: string,
  epoch: string,
) {
  if (
    account !== h.account ||
    epoch !== h.epoch ||
    (await state(cache, h)) !== 'waiting'
  )
    throw invalid();
  await cache.device.put({ key: key(h), value: { ...h, state: 'committed' } });
}
export async function committedHandoff(cache: DB, h: Handoff) {
  if (
    (await state(cache, h)) !== 'committed' ||
    (await cache.libraries.get(h.account))?.epoch !== h.epoch
  )
    throw invalid();
}

export async function joiningFence(plain: DB, h: Handoff) {
  const fence = (await plain.device.get(activationKey))?.value as
    Joining | undefined;
  if (
    !fence ||
    (fence.version === 3
      ? validatedActivation(fence.detached).mode !== 'detached' ||
        fence.detached?.account !== h.account ||
        fence.previousCleanup !== fence.detached?.cleanupNeeded
      : fence.version !== 2 || Object.hasOwn(fence, 'detached')) ||
    fence.mode !== 'joining' ||
    fence.id !== h.id ||
    (fence.previousCleanup !== null &&
      typeof fence.previousCleanup !== 'boolean') ||
    typeof fence.source !== 'string' ||
    !/^[a-f0-9]{64}$/.test(fence.source) ||
    typeof fence.inputs !== 'string' ||
    !/^[a-f0-9]{64}$/.test(fence.inputs)
  )
    throw invalid();
  return fence;
}

export async function settleHandoff(
  plain: DB,
  cache: DB,
  h: Handoff,
  check?: () => void,
) {
  const installed = await cache.transaction(
    'rw',
    cache.device,
    cache.libraries,
    async () => {
      check?.();
      if (!(await cache.device.get(key(h)))) return undefined;
      const result = await state(cache, h);
      if (result === 'committed') {
        if ((await cache.libraries.get(h.account))?.epoch !== h.epoch)
          throw invalid();
        return true;
      }
      if (result === 'waiting')
        await cache.device.put({
          key: key(h),
          value: { ...h, state: 'cancelled' },
        });
      return false;
    },
  );
  const outcome = await plain.transaction('rw', plain.tables, async () => {
    check?.();
    const pending = await pendingHandoff(plain);
    if (!pending) {
      const decision = (await plain.device.get(decisionKey))
        ?.value as Handoff & { installed: boolean };
      if (
        !decision ||
        !same(decision, h) ||
        typeof decision.installed !== 'boolean'
      )
        throw invalid();
      return decision.installed;
    }
    if (!same(pending, h) || installed === undefined) throw invalid();
    const fence = await joiningFence(plain, h);
    const changed =
      installed &&
      (fence.source !== (await localSource(plain)) ||
        fence.inputs !==
          (await Dexie.waitFor(digest(await localInputs(plain)))));
    check?.();
    if (changed)
      throw new LocalCopyConflict(
        'Local notes changed during sign-in. Both copies were retained. Reopen Scratchtree to export and review them.',
      );
    await plain.device.put({ key: decisionKey, value: { ...h, installed } });
    await plain.device.delete(handoffKey);
    if (installed) {
      for (const { epoch, request } of await localInputs(plain))
        await releaseInput(plain, epoch, request);
      // A still-running older editor may write again after this commit.
      await plain.device.put({ key: retiredSourceKey, value: fence.source });
      await setActivation(plain, {
        version: 1,
        mode: 'attached',
        account: h.account,
        baseline: null,
        cleanupNeeded: false,
      });
    } else if (fence.detached) await setActivation(plain, fence.detached);
    else if (fence.previousCleanup !== null)
      await setActivation(plain, {
        version: 1,
        mode: 'local',
        account: null,
        baseline: null,
        cleanupNeeded: fence.previousCleanup,
      });
    else await plain.device.delete(activationKey);
    check?.();
    return installed;
  });
  // Receipt deletion is optional after the durable decision. A stale installer
  // also fails if it finds a missing receipt.
  await cache.device.delete(key(h)).catch(() => {});
  return outcome;
}
