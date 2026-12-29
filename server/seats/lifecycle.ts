import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { StrongStore } from '../billing/service';
export type SeatPlan = {
  subject: string;
  decision: 'evaluation' | 'production' | 'hold' | 'release';
};
type Balance = { evalDaysLeft: number; validUntil: string | null };
export type User = Balance & { type: 'eval' | 'prod'; created: string };
export type SeatProvider = {
  read(): Promise<User>;
  change(
    patch: { type: 'prod'; validUntil: null } | ({ type: 'eval' } & Balance),
  ): Promise<void>;
};
interface Receipt {
  state: 'assigning' | 'managed' | 'releasing';
  attemptedAt: number;
  created: string;
  balance: Balance;
}
type Stable = Receipt | { state: 'released' } | { state: 'independent' };
type Claim = { state: 'checking'; until: number; id: string; previous: Stable };
interface Work {
  key: string;
  plan(): Promise<SeatPlan | null>;
  provider(subject: string): Promise<SeatProvider>;
  store: StrongStore;
}
const balanceOf = ({ evalDaysLeft, validUntil }: Balance) => ({
  evalDaysLeft,
  validUntil,
});
function valid(balance: Balance) {
  return (
    Number.isSafeInteger(balance.evalDaysLeft) &&
    balance.evalDaysLeft >= 0 &&
    (balance.validUntil === null ||
      Number.isFinite(Date.parse(balance.validUntil)))
  );
}
// A dispatched write with no acknowledgement stays fenced. Reading "prod"
// later cannot prove who assigned it. Never adopt a preexisting paid seat.
export async function reconcileSeat(work: Work) {
  // A payment can settle while a release is in flight. Repair once immediately
  // after acknowledgment, then defer further contention to the next sweep.
  const result = await attempt(work);
  return result === 'changed' ? attempt(work) : result;
}
async function attempt({ key, plan, provider, store }: Work) {
  const before = await plan();
  if (!before || before.decision === 'hold') return 'unchanged';
  const path = 'seats/v1/' + key;
  const row = await store.read(path);
  const saved = row?.value as Claim | Stable | undefined;
  if (row && !saved) return 'review';
  if (saved?.state === 'independent') return 'independent';
  if (saved?.state === 'checking') {
    if (!Number.isSafeInteger(saved.until) || !saved.previous) return 'review';
    if (saved.until > Date.now()) return 'retry';
  }
  const prior = saved?.state === 'checking' ? saved.previous : saved;
  if (prior && prior.state !== 'released' && prior.state !== 'managed')
    return 'review';
  const managed = prior?.state === 'managed' ? prior : undefined;
  const release = before.decision === 'release';
  if (release && !managed) return 'unchanged';
  const client = await provider(before.subject);
  const user = await client.read();
  if (!user.created || !valid(user)) return 'review';
  if (managed) {
    if (
      user.type !== 'prod' ||
      user.created !== managed.created ||
      user.validUntil !== null ||
      !managed.balance ||
      !valid(managed.balance) ||
      user.evalDaysLeft !== managed.balance.evalDaysLeft
    )
      return 'review';
    if (!release) return 'unchanged';
  } else {
    if (user.type === 'prod') return 'independent';
    if (user.type !== 'eval') return 'review';
    if (
      before.decision === 'evaluation' &&
      (user.validUntil
        ? Date.parse(user.validUntil) > Date.now()
        : user.evalDaysLeft > 0)
    )
      return 'unchanged';
  }
  const receipt: Receipt = {
    state: release ? 'releasing' : 'assigning',
    attemptedAt: Date.now(),
    created: user.created,
    balance: managed?.balance ?? balanceOf(user),
  };
  // Only the pre-dispatch claim expires. A stale worker cannot dispatch
  // after another invocation replaces the claim because the ETag changes.
  const claim: Claim = {
    state: 'checking',
    until: Date.now() + 60000,
    id: randomUUID(),
    previous: prior ?? { state: 'released' },
  };
  if (!(await store.write(path, claim, row?.etag ?? null))) return 'retry';
  const lock = await store.read(path);
  if (!lock || !isDeepStrictEqual(lock.value, claim)) return 'retry';
  let matches = false;
  try {
    matches =
      isDeepStrictEqual(user, await client.read()) &&
      isDeepStrictEqual(before, await plan());
  } finally {
    if (!matches) await store.write(path, claim.previous, lock.etag);
  }
  if (!matches) return 'changed';
  if (Date.now() >= claim.until) return 'retry';
  if (!(await store.write(path, receipt, lock.etag))) return 'retry';
  const fence = await store.read(path);
  if (!fence || !isDeepStrictEqual(fence.value, receipt)) return 'review';
  await client.change(
    release
      ? { type: 'eval', ...balanceOf(receipt.balance) }
      : { type: 'prod', validUntil: null },
  );
  const after = await client.read();
  if (
    after.created !== receipt.created ||
    after.type !== (release ? 'eval' : 'prod') ||
    after.validUntil !== (release ? receipt.balance.validUntil : null) ||
    after.evalDaysLeft !== receipt.balance.evalDaysLeft
  )
    return 'review';
  if (
    !(await store.write(
      path,
      release ? { state: 'released' } : { ...receipt, state: 'managed' },
      fence.etag,
    ))
  )
    return 'review';
  if (!isDeepStrictEqual(before, await plan())) return 'changed';
  return release ? 'released' : 'assigned';
}
