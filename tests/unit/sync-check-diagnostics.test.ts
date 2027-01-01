import { expect, test, vi } from 'vitest';
import { attachment, problemKind } from '../../src/lib/diagnostics/model';
import { Diagnostics, day } from '../../src/lib/diagnostics/service';

const key = 'scratchtree.diagnostics.v1.sessions';
function fixture() {
  let now = Date.UTC(2026, 11, 31);
  let elapsed = 0;
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const send = vi.fn(async () => true);
  const create = () => new Diagnostics(store, send, () => now);
  return {
    create,
    send,
    values,
    clock: () => elapsed,
    advance(ms: number) {
      now += ms;
      elapsed += ms;
    },
  };
}

test('an opted-in troubleshooting session preserves coarse timing and failed stage across restart', () => {
  const { create, clock, advance } = fixture();
  const d = create();
  d.start();
  const check = d.beginSyncCheck(clock)!;
  advance(131);
  check.stage('access');
  advance(226);
  check.stage('discovery');
  advance(7230);
  check.finish('failed', 'timeout');
  d.stop();

  const events = create().sessions[0].events;
  expect(events).toHaveLength(1);
  expect(problemKind(events[0])).toBeUndefined();
  expect(d.incidents).toEqual([]);
  expect(JSON.parse(attachment('troubleshooting.json', events).text)).toEqual([
    {
      time: '2026-12-31T00:00:07.587Z',
      result: 'Sync check failed · Finding the shared library · Timed out',
      sync: {
        outcome: 'failed',
        failure: { stage: 'discovery', category: 'timeout' },
        durationMs: 7600,
        phasesMs: { binding: 100, access: 200, discovery: 7200 },
      },
    },
  ]);
});

test('expired and replaced sessions reject late check details and automatic health excludes them', async () => {
  const { create, send, clock, advance, values } = fixture();
  const d = create();
  d.enable('health', true);
  expect(d.beginSyncCheck(clock)).toBeUndefined();
  d.start();
  const previous = d.beginSyncCheck(clock)!;
  d.stop();
  advance(1000);
  d.start();
  previous.finish('failed', 'network');
  const timely = d.beginSyncCheck(clock)!;
  advance(1000);
  timely.finish('pending');
  timely.finish('confirmed');
  const expired = d.beginSyncCheck(clock)!;
  advance(day);
  expired.finish('failed', 'unknown');
  d.stop();
  await d.flush();

  expect(
    JSON.parse(values.get(key)!).map((s: { total: number }) => s.total),
  ).toEqual([0, 1]);
  expect(d.counts).toEqual({});
  expect(send).not.toHaveBeenCalled();
});

test('session reads and attachments only allow known sync fields and bounded phase timings', () => {
  const { create, clock, advance, values } = fixture();
  const d = create();
  d.start();
  const check = d.beginSyncCheck(clock)!;
  advance(1000);
  check.finish('failed', 'timeout');
  d.stop();
  const saved = JSON.parse(values.get(key)!);
  const event = saved[0].events[0];
  const privateValue = 'private-account; /my/path; sample note source';
  event.sync = {
    outcome: 'failed',
    failure: { stage: privateValue, category: 'timeout' },
    phasesMs: {
      binding: 103,
      access: 100,
      discovery: 1000000000,
      [privateValue]: 100,
    },
    durationMs: -100,
    account: privateValue,
  };
  values.set(key, JSON.stringify(saved));
  const events = create().sessions[0].events;
  const report = attachment('troubleshooting.json', events).text;
  expect(report).not.toContain(privateValue);
  expect(JSON.parse(report)[0]).toMatchObject({
    result: 'Sync check failed',
    sync: { outcome: 'failed', phasesMs: { access: 100 } },
  });
  expect(JSON.parse(report)[0].sync).not.toHaveProperty('failure');
  expect(JSON.parse(report)[0].sync).not.toHaveProperty('durationMs');
});
