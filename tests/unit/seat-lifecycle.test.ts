import { expect, it, vi } from 'vitest';
import {
  reconcileSeat,
  type SeatPlan,
  type User,
} from '../../server/seats/lifecycle';

function setup() {
  let record: any = null;
  let decision: SeatPlan['decision'] = 'evaluation';
  let user: User = {
    type: 'eval',
    evalDaysLeft: 9,
    created: '2026-12-01T00:00:00.000Z',
    validUntil: null,
  };
  const change = vi.fn(async (patch) => {
    user = { ...user, ...patch };
  });
  const read = vi.fn(async () => record);
  const work = () =>
    reconcileSeat({
      key: 'a'.repeat(64),
      plan: async () => ({ subject: 'u', decision }),
      provider: async () => ({ read: async () => ({ ...user }), change }),
      store: {
        read,
        write: async (_, value, etag) => {
          if ((record?.etag ?? null) !== etag) return false;
          record = { value, etag: String(Number(etag) + 1) };
          return true;
        },
      },
    });
  return {
    work,
    change,
    read,
    set: (d: SeatPlan['decision']) => (decision = d),
    user: () => user,
  };
}
it('uses evaluation days, preserves a canceled trial, then restores the balance exactly once', async () => {
  const t = setup();
  await t.work();
  expect(t.change).not.toHaveBeenCalled();
  t.set('production');
  await Promise.all([t.work(), t.work()]);
  await t.work();
  expect(t.user().type).toBe('prod');
  expect(t.change).toHaveBeenCalledTimes(1);
  for (const d of ['evaluation', 'hold'] as const) {
    t.set(d);
    await t.work();
    expect(t.user().type).toBe('prod');
  }
  t.set('release');
  await t.work();
  await t.work();
  expect(t.change).toHaveBeenCalledTimes(2);
  expect(t.user()).toMatchObject({
    type: 'eval',
    evalDaysLeft: 9,
    validUntil: null,
  });
});
it('bridges an exhausted evaluation, without granting more days on release', async () => {
  const t = setup();
  t.user().evalDaysLeft = 0;
  await t.work();
  expect(t.user().type).toBe('prod');
  t.set('release');
  await t.work();
  expect(t.user()).toMatchObject({ type: 'eval', evalDaysLeft: 0 });
});
it('leaves independent production users alone', async () => {
  const t = setup();
  t.user().type = 'prod';
  for (const d of ['evaluation', 'production', 'release'] as const) {
    t.set(d);
    await t.work();
  }
  expect(t.change).not.toHaveBeenCalled();
});
it('never claims a production seat on a lost response', async () => {
  const t = setup();
  t.set('production');
  t.change.mockImplementationOnce(async () => {
    t.user().type = 'prod';
    throw Error('timeout');
  });
  await expect(t.work()).rejects.toThrow();
  t.set('release');
  expect(await t.work()).toBe('review');
  expect(t.change).toHaveBeenCalledTimes(1);
});
it('will not reclaim a replaced identity', async () => {
  const t = setup();
  t.set('production');
  await t.work();
  t.user().created = '2026-12-12T00:00:00.000Z';
  t.set('release');
  expect(await t.work()).toBe('review');
  expect(t.change).toHaveBeenCalledTimes(1);
});
it('preserves a fixed evaluation expiry exactly and ignores a later independent change', async () => {
  const t = setup();
  const deadline = '2025-01-01T00:00:00.000Z';
  t.user().validUntil = deadline;
  await t.work();
  expect(t.user()).toMatchObject({ type: 'prod', validUntil: null });
  t.set('release');
  await t.work();
  expect(t.user()).toMatchObject({ type: 'eval', validUntil: deadline });
  t.set('production');
  await t.work();
  t.user().evalDaysLeft = 2;
  t.set('release');
  expect(await t.work()).toBe('review');
  expect(t.user().type).toBe('prod');
});
it('repairs an exhausted evaluation immediately when payment wins during release', async () => {
  const t = setup();
  t.user().evalDaysLeft = 0;
  await t.work();
  t.set('release');
  t.change.mockImplementationOnce(async (patch) => {
    Object.assign(t.user(), patch);
    t.set('production');
  });
  await t.work();
  expect(t.user().type).toBe('prod');
  expect(t.change).toHaveBeenCalledTimes(3);
});
it('fences an ambiguous release instead of assigning a second time', async () => {
  const t = setup();
  t.set('production');
  await t.work();
  t.set('release');
  t.change.mockImplementationOnce(async (patch) => {
    Object.assign(t.user(), patch);
    throw Error('lost release');
  });
  await expect(t.work()).rejects.toThrow();
  t.set('production');
  expect(await t.work()).toBe('review');
  expect(t.change).toHaveBeenCalledTimes(2);
});
it('recovers an interrupted claim before dispatch without repeating a provider write', async () => {
  const t = setup();
  t.set('production');
  t.read.mockResolvedValueOnce(null).mockRejectedValueOnce(Error('claim read'));
  await expect(t.work()).rejects.toThrow('claim read');
  expect(await t.work()).toBe('retry');
  expect(t.change).not.toHaveBeenCalled();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
  try {
    expect(await t.work()).toBe('assigned');
    expect(t.change).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});
it('leaves operator-controlled seats alone even if their earlier balance is zero', async () => {
  const t = setup();
  t.user().evalDaysLeft = 0;
  t.set('production');
  t.read.mockResolvedValue({
    value: { state: 'independent' },
    etag: 'operator',
  });
  expect(await t.work()).toBe('independent');
  t.set('release');
  expect(await t.work()).toBe('independent');
  expect(t.change).not.toHaveBeenCalled();
});
